import copy
import json

import pytest

from recollectd.jobs import JobRunner
from recollectd.remember import PROMPT_FILE, SCHEMA, InvalidNote, validate
from test_jobs import posted
from test_priors import wrap

PL, EV, PE, BA = "P" * 26, "E" * 26, "K" * 26, "B" * 26
CTX = {
    "note": {"id": "N1", "target_type": "batch", "target_id": BA, "text": "The Miller boy, Danny, lived next door to the Thornton house at 1200 Brightwater Rd.", "created_by": "neil"},
    "target": {"id": BA, "title": "Box 1", "context": "Thornton 1972-75", "priors": None},
    "people": [{"id": PE, "display_name": "Kat", "full_name": None, "nicknames": None, "relation_to_me": "son", "birth_year": None, "death_year": None}],
    "places": [{"id": PL, "name": "the Thornton house", "aliases": [], "address": None, "city": "Thornton", "state": "Arizona", "country": "US"}],
    "events": [{"id": EV, "name": "Christmas 1973", "aliases": [], "date_earliest": None, "date_latest": None, "place_id": None}],
}
GOOD = {"proposals": [
    {"kind": "update", "target_type": "place", "target_id": PL, "field": "address", "value": "1200 Brightwater Rd.", "evidence": "at 1200 Brightwater Rd."},
    {"kind": "new_person", "display_name": "Danny Miller", "relation_to_me": "neighbor", "evidence": "The Miller boy, Danny"},
    {"kind": "new_place", "name": "the Miller house", "city": "Thornton", "evidence": "next door"},
    {"kind": "new_event", "name": "Reunion", "date_earliest": "1973-06-01", "date_latest": "1973-08-31", "place_id": "new:2", "evidence": None},
    {"kind": "link", "event_id": EV, "place_id": PL, "evidence": "Christmas at the house"},
    {"kind": "update", "target_type": "batch", "target_id": BA, "field": "place", "value": "new:2", "evidence": None},
    {"kind": "update", "target_type": "person", "target_id": PE, "field": "birth_year", "value": 1990, "evidence": "born 1990"},
]}
PAYLOAD = {"note_id": "N1"}


def test_good_passes():
    assert validate(copy.deepcopy(GOOD), CTX) == GOOD["proposals"]
    assert validate({"proposals": []}, CTX) == []


@pytest.mark.parametrize("mutate", [
    lambda o: o.update(extra=1),
    lambda o: o["proposals"].append({"kind": "rename"}),
    lambda o: o["proposals"][0].update(target_id="X" * 26),                # not in the context
    lambda o: o["proposals"][0].update(field="lat"),
    lambda o: o["proposals"][0].update(value="x" * 301),
    lambda o: o["proposals"][0].update(evidence="x" * 301),
    lambda o: o["proposals"][0].update(extra=1),
    lambda o: o["proposals"][1].update(display_name=" "),
    lambda o: o["proposals"][1].update(birth_year=1990, death_year=1980),
    lambda o: o["proposals"][1].update(age=7),
    lambda o: o["proposals"][2].update(name=None, city=None),
    lambda o: o["proposals"][3].update(date_earliest="1973-09-01"),
    lambda o: o["proposals"][3].update(date_latest="1973-02-30"),
    lambda o: o["proposals"][3].update(place_id="new:1"),                 # a new_person, not a new_place
    lambda o: o["proposals"][3].update(place_id="new:5"),                 # not earlier in the list
    lambda o: o["proposals"][4].update(event_id="new:2"),
    lambda o: o["proposals"][5].update(target_id="C" * 26),               # only the note's own batch
    lambda o: o["proposals"][6].update(value=1700),
    lambda o: o["proposals"][6].update(value=True),
    lambda o: o["proposals"].__setitem__(0, dict(o["proposals"][0], field="name", value=" ")),
    lambda o: o.update(proposals=[o["proposals"][2]] * 31),
])
def test_bad_refused(mutate):
    o = copy.deepcopy(GOOD)
    mutate(o)
    with pytest.raises(InvalidNote):
        validate(o, CTX)


def test_job_reads_context_calls_claude_text_only_and_posts(cfg, fake, fake_claude):
    fake.note_context = CTX
    fake_claude.set(wrap(GOOD))
    fake.jobs.append({"id": "J", "kind": "parse_note", "claim_token": "t", "payload": PAYLOAD})
    JobRunner(cfg).poll_once()
    assert posted(fake, "/agent/jobs/J/result") == [{"claim_token": "t", "result": GOOD}]
    assert any(r[1] == "/agent/notes/N1/context" for r in fake.requests)
    argv = fake_claude.argv()
    assert "--tools  --output-format" in argv and json.dumps(SCHEMA) in argv  # no tools, the schema
    assert "1200 Brightwater Rd." in fake_claude.stdin() and '"id": "' + PL in fake_claude.stdin()


def test_invalid_answer_gets_one_repair_turn_then_fails_with_retry(cfg, fake, fake_claude):
    fake.note_context = CTX
    bad = {"proposals": [dict(GOOD["proposals"][0], target_id="X" * 26)]}
    fake_claude.set(wrap(bad), wrap(GOOD))
    fake.jobs.append({"id": "J", "kind": "parse_note", "claim_token": "t", "payload": PAYLOAD})
    JobRunner(cfg).poll_once()
    assert posted(fake, "/agent/jobs/J/result")[0]["result"] == GOOD
    assert "It was rejected" in fake_claude.stdin()
    fake_claude.set(wrap(bad), wrap(bad))
    fake.jobs.append({"id": "J2", "kind": "parse_note", "claim_token": "t", "payload": PAYLOAD})
    JobRunner(cfg).poll_once()
    [f] = posted(fake, "/agent/jobs/J2/fail")
    assert f["retry"] is True and not posted(fake, "/agent/jobs/J2/result")


def test_prompt_states_the_rules():
    p = PROMPT_FILE.read_text()
    for rule in ("Never identify anyone from a photo or a face", "Prefer existing records", "Dates are ranges",
                 "Propose only what the note says or clearly implies"):
        assert rule in p
