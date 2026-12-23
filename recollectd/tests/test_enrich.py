import copy
import io
import json
import time

import numpy as np
import pytest
from PIL import Image

from recollectd.enrich import PROMPT_FILE, InvalidEnrich, displayed_position, enrich, validate
from recollectd.jobs import JobRunner
from recollectd.priors import UsageLimit
from recollectd.uploader import Uploader
from test_jobs import posted
from test_priors import wrap


def fv(value, confidence=0.7, evidence=("seen",)):
    return {"value": value, "confidence": confidence, "evidence": list(evidence)}


FIELDS = {
    "category": fv("posed group"), "caption": fv("Tanya holds a baby on the porch."),
    "description": fv("Two people on a porch."), "date_earliest": fv("1997-01-01"),
    "date_latest": fv("1997-01-31"), "date_precision": fv("month"),
    "place": fv({"name": "the porch", "city": "Thornton", "state": "Arizona", "country": "US"}),
    "setting": fv("outdoor"), "tags": fv(["porch", "baby"]), "color_type": fv("color"),
    "back_text": fv("Tanya 1-97"), "event": fv(None),
}
ANSWER = {"photos": [{"ref": "p1", "fields": FIELDS}, {"ref": "p2", "fields": copy.deepcopy(FIELDS)}]}

CONTEXT = {
    "batches": {"B1": {"title": "Porch", "context": "Tanya's house in Thornton", "priors": None}},
    "people": [{"name": "Tanya", "relation": "daughter", "birth_year": 1980, "death_year": None}],
    "photos": [
        {"id": "PH2", "batch_id": "B1", "seq": 4, "rotation": 0, "copies_v": 1, "back": None, "note": None,
         "known": {}, "named_faces": []},
        {"id": "PH1", "batch_id": "B1", "seq": 3, "rotation": 90, "copies_v": 1,
         "back": {"id": "BK1", "rotation": 0, "copies_v": 1}, "note": "at the old house",
         "known": {"caption": {"value": "Tanya with Sal", "source": "user", "locked": True},
                   "date_latest": {"value": "1997-12-31", "source": "batch_context", "locked": True}},
         "named_faces": [{"name": "Tanya", "x": 0.05, "y": 0.1, "w": 0.1, "h": 0.1}]},
    ],
    "neighbours": [{"id": "PH0", "seq": 2, "caption": "A birthday cake", "date_earliest": None,
                    "date_latest": None, "place": None, "event": None}],
}
PAYLOAD = {"photo_ids": ["PH1", "PH2"], "batch_id": "B1"}


@pytest.fixture
def served(fake):
    buf = io.BytesIO()
    Image.new("RGB", (300, 200), "gray").save(buf, "PNG")
    fake.web = buf.getvalue()
    fake.enrich_context = copy.deepcopy(CONTEXT)
    return fake


def run(cfg, tmp_path):
    return enrich(PAYLOAD, Uploader(cfg), tmp_path / "data")


@pytest.mark.parametrize("rotation,expected", [
    (0, ("left", "top")), (90, ("right", "top")), (180, ("right", "bottom")), (270, ("left", "bottom"))])
def test_position_in_displayed_orientation(rotation, expected):
    box = (0.05, 0.1, 0.1, 0.1)  # near the stored image's top-left corner
    pos = displayed_position(*box, rotation)
    assert (pos["across"], pos["down"]) == expected
    # Same answer as the image Claude sees (rotated the way enrich prepares it)
    arr = np.zeros((200, 300), np.uint8)
    arr[20:40, 15:45] = 255
    shown = np.asarray(Image.fromarray(arr).rotate(-rotation, expand=True))
    ys, xs = np.nonzero(shown)
    h, w = shown.shape
    third = lambda v: min(int(v * 3), 2)
    assert ("left", "middle", "right")[third(xs.mean() / w)] == expected[0]
    assert ("top", "middle", "bottom")[third(ys.mean() / h)] == expected[1]


def test_input_has_names_known_values_and_rules(cfg, served, fake_claude, tmp_path):
    fake_claude.set(wrap(ANSWER))
    run(cfg, tmp_path)
    stdin = fake_claude.stdin()
    body = json.loads(stdin[stdin.index("{"):stdin.rindex("}") + 1])
    p1 = body["photos"][0]
    assert p1["ref"] == "p1" and p1["image"] == "p1.jpg" and p1["back_image"] == "p1-back.jpg"
    assert p1["named_faces"] == [{"name": "Tanya", "across": "right", "down": "top"}]
    assert "x" not in p1["named_faces"][0]
    assert p1["known"]["caption"] == {"value": "Tanya with Sal", "source": "user", "locked": True}
    assert p1["note"] == "at the old house" and body["photos"][1]["back_image"] is None
    assert body["people"][0]["birth_year"] == 1980 and body["batches"]["B1"]["context"]
    assert body["neighbours"] == [{"seq": 2, "caption": "A birthday cake", "date_earliest": None,
                                   "date_latest": None, "place": None, "event": None}]
    system = PROMPT_FILE.read_text()
    assert "Never identify a person from their face" in system
    assert all(line.lstrip("- ").startswith("Never") for line in system.splitlines() if "identif" in line)
    argv = fake_claude.argv()
    assert "--tools Read" in argv and "--model sonnet" in argv and "--json-schema" in argv


def _bad(mut):
    a = copy.deepcopy(ANSWER)
    mut(a["photos"][0]["fields"], a)
    return a


@pytest.mark.parametrize("answer", [
    _bad(lambda f, a: f.update(mood=fv("happy"))),                               # unknown field
    _bad(lambda f, a: f["caption"].update(extra=1)),                            # unknown key
    _bad(lambda f, a: f.update(date_earliest=fv("1997-1-1"))),                  # bad format
    _bad(lambda f, a: f.update(date_earliest=fv("1997-02-30"))),                # not a real date
    _bad(lambda f, a: f.update(date_earliest=fv("1998-01-01"))),                # earliest > latest
    _bad(lambda f, a: f.update(date_latest=fv(None))),                          # only one date
    _bad(lambda f, a: f.update(category=fv("selfie"))),                         # enum
    _bad(lambda f, a: f.update(caption=fv("x" * 301))),                         # length
    _bad(lambda f, a: f.update(tags=fv(["t"] * 21))),                           # list length
    _bad(lambda f, a: f["caption"].update(evidence=["e"] * 6)),                 # evidence count
    _bad(lambda f, a: f["caption"].update(confidence=1.5)),                     # confidence range
    _bad(lambda f, a: f.update(place=fv({"name": None, "city": None, "state": None, "country": None}))),
    _bad(lambda f, a: a["photos"][1].update(ref="p9")),                         # unknown ref
    _bad(lambda f, a: a["photos"].pop()),                                       # missing ref
])
def test_invalid_answers_refused(answer):
    with pytest.raises(InvalidEnrich):
        validate(answer, ["p1", "p2"])


def test_lengths_count_utf16_units_like_the_worker():
    ok = copy.deepcopy(ANSWER)
    ok["photos"][0]["fields"]["caption"] = fv("x" * 298 + "\U0001F600")  # 300 UTF-16 units, 299 code points
    validate(ok, ["p1", "p2"])
    with pytest.raises(InvalidEnrich):
        validate(_bad(lambda f, a: f.update(caption=fv("x" * 299 + "\U0001F600"))), ["p1", "p2"])


def test_repair_turn(cfg, served, fake_claude, tmp_path):
    bad = _bad(lambda f, a: f.update(category=fv("selfie")))
    fake_claude.set(wrap(bad), wrap(ANSWER))
    assert len(run(cfg, tmp_path)["photos"]) == 2
    assert fake_claude.calls() == 2 and "It was rejected: p1.category.value" in fake_claude.stdin()


def test_result_maps_refs_to_ids_and_drops_locked(cfg, served, fake_claude, tmp_path):
    fake_claude.set(wrap(ANSWER))
    out = run(cfg, tmp_path)
    assert out["model"] == "sonnet" and [p["id"] for p in out["photos"]] == ["PH1", "PH2"]
    f1, f2 = out["photos"][0]["fields"], out["photos"][1]["fields"]
    assert "caption" not in f1  # locked
    assert "date_earliest" not in f1 and "date_latest" not in f1  # a locked date drops the pair
    assert f1["back_text"]["value"] == "Tanya 1-97"
    assert "back_text" not in f2  # PH2 has no back
    assert "event" not in f1  # null value = no opinion, not sent
    assert f2["caption"] == FIELDS["caption"] and f2["date_earliest"]["value"] == "1997-01-01"


def test_photos_left_out_of_the_context_are_skipped(cfg, served, fake_claude, tmp_path):
    served.enrich_context["photos"] = [p for p in served.enrich_context["photos"] if p["id"] == "PH2"]
    fake_claude.set(wrap({"photos": [{"ref": "p1", "fields": FIELDS}]}))
    out = run(cfg, tmp_path)
    assert [p["id"] for p in out["photos"]] == ["PH2"] and '"p2"' not in fake_claude.stdin()
    served.enrich_context["photos"] = []
    assert run(cfg, tmp_path)["photos"] == [] and fake_claude.calls() == 1


def test_temp_folder_removed_on_success_and_error(cfg, served, fake_claude, tmp_path):
    tmp = tmp_path / "data" / "enrich-tmp"
    fake_claude.set(wrap(ANSWER))
    run(cfg, tmp_path)
    assert sorted(fake_claude.cwd_files()) == ["p1-back.jpg", "p1.jpg", "p2.jpg"]
    assert list(tmp.iterdir()) == []
    bad = _bad(lambda f, a: f.update(category=fv("selfie")))
    fake_claude.set(wrap(bad), wrap(bad))
    with pytest.raises(InvalidEnrich):
        run(cfg, tmp_path)
    assert list(tmp.iterdir()) == []


def test_usage_limit_text_raises(cfg, served, fake_claude, tmp_path):
    fake_claude.set(json.dumps({"type": "result", "is_error": True, "result": "You've hit your limit"}))
    with pytest.raises(UsageLimit):
        run(cfg, tmp_path)
    assert list((tmp_path / "data" / "enrich-tmp").iterdir()) == []


JOB = {"id": "E1", "kind": "enrich", "claim_token": "tokE", "payload": PAYLOAD}


def test_runner_claims_enrich_and_posts_result(cfg, fake):
    seen = []
    fake.jobs.append(JOB)
    r = JobRunner(cfg, enricher=lambda p: seen.append(p) or {"model": "sonnet", "photos": []})
    assert r.poll_once() is True
    assert "enrich" in json.loads(fake.requests[0][3])["kinds"] and seen == [PAYLOAD]
    assert posted(fake, "/agent/jobs/E1/result") == [{"claim_token": "tokE",
                                                       "result": {"model": "sonnet", "photos": []}}]


def test_runner_usage_limit_pauses_enrich(cfg, fake):
    reset = int((time.time() + 3600) * 1000)

    def limited(p):
        raise UsageLimit(reset)

    fake.jobs.append(JOB)
    r = JobRunner(cfg, enricher=limited)
    r.poll_once()
    assert posted(fake, "/agent/jobs/E1/fail")[0]["retry"] is True
    assert abs(r.paused_until - reset / 1000) < 1
    fake.jobs.append(JOB)
    assert r.poll_once() is False  # paused: enrich is not requested, so the queued job stays put
    assert "enrich" not in json.loads(fake.requests[-1][3])["kinds"]
