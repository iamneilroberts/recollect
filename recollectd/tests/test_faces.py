import io
import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from recollectd import faces
from recollectd.faces import Face, FaceStore, box_to_stored, detect_faces, new_ulid, rotate_cw
from recollectd.jobs import JobRunner

DATA = Path("/media/storage/recollect")
ORIG = Path.home() / "recollect-calibration" / "enhance-trial" / "orig"


@pytest.mark.parametrize("rot", [0, 90, 180, 270])
def test_box_maps_back_to_stored_coords(rot):
    stored = np.zeros((100, 200, 3), np.uint8)          # h=100, w=200
    stored[20:40, 120:180] = 255                         # box x .6-.9, y .2-.4
    shown = rotate_cw(stored, rot)
    ys, xs = np.nonzero(shown[:, :, 0])
    H, W = shown.shape[:2]
    x, y, w, h = xs.min() / W, ys.min() / H, (xs.max() + 1 - xs.min()) / W, (ys.max() + 1 - ys.min()) / H
    got = box_to_stored(x, y, w, h, rot)
    assert got == pytest.approx((0.6, 0.2, 0.3, 0.2), abs=1e-9)


def test_rotate_cw_is_clockwise():
    a = np.arange(6, dtype=np.uint8).reshape(2, 3, 1).repeat(3, 2)  # [[0,1,2],[3,4,5]]
    assert rotate_cw(a, 90)[:, :, 0].tolist() == [[3, 0], [4, 1], [5, 2]]


def emb(i):
    v = np.zeros(512, np.float32); v[i] = 1
    return v


def test_detect_given_rotation_detects_once_and_maps_box():
    calls = []

    def an(img):
        calls.append(img.shape)
        return [Face(0.1, 0.2, 0.3, 0.4, 0.9, 30.0, emb(0))]

    img = np.zeros((100, 200, 3), np.uint8)
    used, fs = detect_faces(img, 90, "user", an)
    assert used is None and len(calls) == 1 and calls[0][:2] == (200, 100)
    assert (fs[0].x, fs[0].y, fs[0].w, fs[0].h) == pytest.approx((0.2, 0.6, 0.4, 0.3))


def test_detect_null_source_uses_chosen_rotation_and_reports_it():
    img = np.zeros((100, 200, 3), np.uint8)
    seen = []

    def an(im):
        seen.append(im.shape)
        return [Face(0.1, 0.1, 0.2, 0.2, 0.95, None, emb(0))]

    used, fs = detect_faces(img, 0, None, an, choose=lambda im: 90)
    assert used == 90 and seen == [(200, 100, 3)] and len(fs) == 1   # detected once, in the rotated image
    assert fs[0].x == pytest.approx(0.1) and fs[0].y == pytest.approx(0.7)


def test_tiny_low_score_faces_are_dropped():
    img = np.zeros((1000, 1000, 3), np.uint8)
    found = [Face(0.1, 0.1, 0.012, 0.012, 0.65, None, emb(0)),   # bookshelf clutter: dropped
             Face(0.3, 0.3, 0.012, 0.012, 0.85, None, emb(1)),   # tiny but confident: kept
             Face(0.5, 0.5, 0.05, 0.05, 0.58, None, emb(2))]     # dim but face-sized: kept
    _, fs = detect_faces(img, 0, "user", lambda im: found)
    assert [f.det_score for f in fs] == [0.85, 0.58]


def test_store_roundtrip_and_ulid(tmp_path):
    st = FaceStore(tmp_path / "d" / "faces.sqlite")
    st.put("A", "p1", emb(3)); st.put("B", "p1", emb(4))
    got = st.get_many(["A", "B", "C"])
    assert set(got) == {"A", "B"} and got["A"][3] == 1 and got["A"].dtype == np.float32 and got["A"].shape == (512,)
    u = new_ulid()
    assert len(u) == 26 and u != new_ulid() and new_ulid(1) < new_ulid(2)


def webp(size=(200, 100)):
    b = io.BytesIO(); Image.new("RGB", size, "gray").save(b, "WEBP"); return b.getvalue()


def test_faces_job_end_to_end_with_fake_detector(cfg, fake, tmp_path):
    fake.photo_meta["PH"] = {"id": "PH", "rotation": 0, "rotation_source": "user", "copies_v": 1,
                             "year_lo": 1992, "year_hi": 1992, "date_locked": False}
    fake.web = webp()
    st = FaceStore(tmp_path / "f.sqlite")
    st.put("KAT1", "other", unit_e(0))
    fake.labels = {"people": [{"id": "KAT", "birth_year": 1990, "death_year": None}],
                   "confirmed": [{"face_id": "KAT1", "person_id": "KAT", "year_lo": 1991, "year_hi": 1991}],
                   "rejected": [], "open": []}
    fake.jobs.append({"id": "J", "kind": "faces", "claim_token": "t", "payload": {"photo_id": "PH"}})
    an = lambda im: [Face(0.1, 0.2, 0.3, 0.4, 0.88, 40.0, unit_e(0)), Face(0.6, 0.1, 0.2, 0.2, 0.8, None, unit_e(5))]
    assert JobRunner(cfg, analyzer=an, store=st).poll_once() is True
    [req] = [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/J/result"]
    res = req["result"]
    assert req["claim_token"] == "t" and res["rotation"] is None and len(res["faces"]) == 2
    a, b = res["faces"]
    assert a["person_id"] == "KAT" and a["match_basis"]["sample_face_id"] == "KAT1" and a["match_basis"]["age_then"] == 1  # age in the 1991 sample
    assert b["person_id"] is None and b["match_basis"] is None
    assert "embedding" not in json.dumps(res)
    assert set(st.get_many([a["id"], b["id"]])) == {a["id"], b["id"]}


def unit_e(i):
    return emb(i)


def test_match_job_posts_updates(cfg, fake, tmp_path):
    st = FaceStore(tmp_path / "f.sqlite")
    st.put("S", "x", emb(0)); st.put("O", "y", emb(0))
    fake.labels = {"people": [{"id": "P", "birth_year": None, "death_year": None}],
                   "confirmed": [{"face_id": "S", "person_id": "P", "year_lo": 1990, "year_hi": 1990}],
                   "rejected": [], "open": [{"face_id": "O", "year_lo": 1990, "year_hi": 1990, "date_locked": False}]}
    fake.jobs.append({"id": "M", "kind": "match", "claim_token": "t", "payload": {}})
    JobRunner(cfg, store=st).poll_once()
    [req] = [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/M/result"]
    [u] = req["result"]["updates"]
    assert u["face_id"] == "O" and u["person_id"] == "P" and u["match_score"] == pytest.approx(1.0)


def test_match_job_asks_for_labels_in_focus_order(cfg, fake, tmp_path):
    st = FaceStore(tmp_path / "f.sqlite")
    for fid in ("S", "A", "B"):
        st.put(fid, "x", emb(0))
    o = lambda fid, tier: {"face_id": fid, "year_lo": None, "year_hi": None, "date_locked": False, "tier": tier}  # noqa: E731
    fake.labels = {"people": [{"id": "P", "birth_year": None, "death_year": None}],
                   "confirmed": [{"face_id": "S", "person_id": "P", "year_lo": None, "year_hi": None}],
                   "rejected": [], "open": [o("B", 0), o("A", 2)]}
    fake.jobs.append({"id": "M", "kind": "match", "claim_token": "t", "payload": {"focus": ["PH1", "PH2"]}})
    JobRunner(cfg, store=st).poll_once()
    assert [r[1] for r in fake.requests if r[1].startswith("/agent/faces/labels")] == ["/agent/faces/labels?focus=PH1,PH2"]
    [req] = [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/M/result"]
    assert [u["face_id"] for u in req["result"]["updates"]] == ["B", "A"]  # the Worker's order is kept


def test_paused_runner_still_claims_local_kinds(cfg, fake, tmp_path):
    fake.labels = {"people": [], "confirmed": [], "rejected": [], "open": []}
    fake.jobs.append({"id": "M", "kind": "match", "claim_token": "t", "payload": {}})
    r = JobRunner(cfg, store=FaceStore(tmp_path / "f.sqlite"))
    r.paused_until = r.clock() + 1000
    assert r.poll_once() is True
    assert json.loads(fake.requests[0][3]) == {"kinds": ["faces", "match", "group", "ingest_upload", "scenes", "restore", "view_copy", "recopy", "edit"]}


@pytest.mark.skipif(not faces.model_present(DATA) or not list(ORIG.glob("05-*.png")), reason="needs buffalo_l + calibration scan")
def test_real_model_smoke(capsys):
    import time
    img = np.asarray(Image.open(next(ORIG.glob("05-*.png"))).convert("RGB"))[:, :, ::-1]
    im = Image.fromarray(np.ascontiguousarray(img[:, :, ::-1])); im.thumbnail((2048, 2048))
    bgr = np.ascontiguousarray(np.asarray(im)[:, :, ::-1])
    t = time.time()
    used, fs = detect_faces(bgr, 0, "user", lambda x: faces.analyze(x, DATA))
    dt = time.time() - t
    with capsys.disabled():
        print(f"\nreal model: {len(fs)} faces, {dt:.2f}s (one orientation); sizes {bgr.shape}")
    assert len(fs) == 1 and fs[0].embedding.shape == (512,) and abs(np.linalg.norm(fs[0].embedding) - 1) < 1e-3
