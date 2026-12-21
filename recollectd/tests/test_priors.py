import copy
import json

import pytest

from recollectd.priors import InvalidPriors, parse_priors, validate

GOOD = {
    "people": [{"name": "me", "relation": "self"}, {"name": "my siblings", "relation": "siblings of me"}],
    "place": {"name": "the house we lived in", "city": "Thornton", "state": "Arizona", "country": "US"},
    "date_earliest": "1972-01-01", "date_latest": "1975-12-31", "event": None,
    "evidence": {"people": "me and my siblings", "place": "in Thornton, Arizona", "dates": "1972 to 1975", "event": None},
}


def wrap(o):
    return json.dumps({"type": "result", "is_error": False, "structured_output": o, "result": json.dumps(o)})


def test_good_passes():
    assert validate(copy.deepcopy(GOOD)) == GOOD


@pytest.mark.parametrize("mutate", [
    lambda p: p.update(extra=1),
    lambda p: p["people"][0].update(age=3),
    lambda p: p.update(date_earliest="1972-1-1"),
    lambda p: p.update(date_earliest="1972-13-01"),
    lambda p: p.update(date_earliest="1976-01-01"),
    lambda p: p.update(people=[{"name": "x", "relation": None}] * 31),
    lambda p: p.update(event="x" * 201),
    lambda p: p.pop("evidence"),
])
def test_bad_refused(mutate):
    p = copy.deepcopy(GOOD)
    mutate(p)
    with pytest.raises(InvalidPriors):
        validate(p)


def test_parse_passes_flags_context_and_creator(fake_claude):
    fake_claude.set(wrap(GOOD))
    assert parse_priors("me and my siblings", "neil") == GOOD
    a = fake_claude.argv()
    for flag in ("-p", "--model sonnet", "--output-format json", "--no-session-persistence",
                 "--strict-mcp-config", "--permission-mode dontAsk", "--setting-sources", "--json-schema"):
        assert flag in a
    assert "Creator: neil" in fake_claude.stdin() and "me and my siblings" in fake_claude.stdin()


def test_one_repair_turn(fake_claude):
    bad = dict(GOOD, date_earliest="1976-01-01")
    fake_claude.set(wrap(bad), wrap(GOOD))
    assert parse_priors("c", "neil") == GOOD
    assert fake_claude.calls() == 2 and "rejected" in fake_claude.stdin()
