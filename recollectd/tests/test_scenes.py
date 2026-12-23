import dataclasses
import io
import json

import cv2
import numpy as np
import pytest
from PIL import Image

from recollectd import scenes
from recollectd.jobs import JobRunner


def texture(seed, size=480):
    """Random shapes on noise: plenty of corners for ORB."""
    rng = np.random.default_rng(seed)
    im = rng.integers(60, 190, (size, size, 3), dtype=np.uint8)
    for _ in range(120):
        c = tuple(int(x) for x in rng.integers(0, 255, 3))
        x, y = (int(v) for v in rng.integers(0, size, 2))
        if rng.random() < 0.5:
            cv2.rectangle(im, (x, y), (x + int(rng.integers(8, 60)), y + int(rng.integers(8, 60))), c, -1)
        else:
            cv2.circle(im, (x, y), int(rng.integers(5, 30)), c, -1)
    return Image.fromarray(im)


def shifted(im, dx=12, dy=8):
    return im.crop((dx, dy, im.width - 20 + dx, im.height - 20 + dy))


def fp(im, batch):
    return (batch, *scenes.fingerprint(im))


def webp(im):
    b = io.BytesIO()
    im.save(b, "PNG")
    return b.getvalue()


def test_same_scene_in_two_batches_pairs_and_stranger_does_not():
    a = texture(1)
    fps = {"A": fp(a, "b1"), "B": fp(shifted(a), "b2"), "C": fp(texture(2), "b2")}
    pairs = scenes.pair_photos(fps)
    assert [(p["a"], p["b"]) for p in pairs] == [("A", "B")]
    assert 0.25 <= pairs[0]["score"] <= 1.0


def test_same_batch_never_pairs():
    a = texture(1)
    assert scenes.pair_photos({"A": fp(a, "b1"), "B": fp(shifted(a), "b1")}) == []


@pytest.fixture
def cfg(cfg, tmp_path):
    (tmp_path / "data").mkdir()
    return dataclasses.replace(cfg, data=tmp_path / "data")


def scene_job_setup(fake, ids_batches, copies_v=1):
    base = texture(1)
    fake.scene_photos = {"photos": [{"id": i, "batch_id": b, "rotation": 0, "copies_v": copies_v}
                                    for i, b in ids_batches]}
    for n, (i, _) in enumerate(ids_batches):
        fake.webs[i] = webp(base if n == 0 else shifted(base, 10 + n))


def test_job_posts_only_ids_and_scores(cfg, fake):
    scene_job_setup(fake, [("P1", "b1"), ("P2", "b2")])
    fake.jobs.append({"id": "J1", "kind": "scenes", "claim_token": "t", "payload": {}})
    JobRunner(cfg).poll_once()
    body = json.loads(next(r[3] for r in fake.requests if r[1] == "/agent/jobs/J1/result"))
    pairs = body["result"]["pairs"]
    assert len(pairs) == 1 and set(pairs[0]) == {"a", "b", "score"} and (pairs[0]["a"], pairs[0]["b"]) == ("P1", "P2")


def test_max_new_caps_fingerprints_per_job(cfg, fake, monkeypatch):
    monkeypatch.setattr(scenes, "MAX_NEW", 1)
    scene_job_setup(fake, [("P1", "b1"), ("P2", "b2")])
    r = JobRunner(cfg)
    assert r.scenes_job() == {"pairs": []}  # P2 not fingerprinted yet
    assert r.scene_store.get("P1") is not None and r.scene_store.get("P2") is None
    assert len(r.scenes_job()["pairs"]) == 1


def test_recomputed_when_copies_v_changes(cfg, fake):
    scene_job_setup(fake, [("P1", "b1")])
    r = JobRunner(cfg)
    r.scenes_job()
    n = len([q for q in fake.requests if q[1] == "/agent/photos/P1/web"])
    assert r.scenes_job() == {"unchanged": True}  # nothing new: no pairing, the Worker keeps its pairs
    assert len([q for q in fake.requests if q[1] == "/agent/photos/P1/web"]) == n  # unchanged: reused
    scene_job_setup(fake, [("P1", "b1")], copies_v=2)
    r.scenes_job()
    assert len([q for q in fake.requests if q[1] == "/agent/photos/P1/web"]) == n + 1


def test_undecodable_photo_is_skipped(cfg, fake):
    scene_job_setup(fake, [("P1", "b1"), ("P2", "b2")])
    fake.webs["P2"] = b"not an image"
    assert JobRunner(cfg).scenes_job() == {"pairs": []}
