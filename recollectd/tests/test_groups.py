import json

import numpy as np

from recollectd.faces import FaceStore
from recollectd.groups import group_faces
from recollectd.jobs import JobRunner


def unit(*v):
    a = np.array(v, dtype=np.float32)
    return a / np.linalg.norm(a)


def f(fid, photo=None):
    return {"face_id": fid, "photo_id": photo or "ph-" + fid}


def test_lookalikes_group_largest_first_and_strangers_stay_out():
    emb = {"a1": unit(1, 0.05, 0), "a2": unit(1, -0.05, 0), "a3": unit(1, 0, 0.05),
           "b1": unit(0, 1, 0.05), "b2": unit(0, 1, -0.05), "c": unit(0, 0, 1)}
    groups = group_faces([f(k) for k in emb], emb, 0.40)
    assert groups == [["a1", "a2", "a3"], ["b1", "b2"]]


def test_two_faces_in_one_photo_are_never_grouped():
    emb = {"x": unit(1, 0), "y": unit(1, 0.02), "z": unit(1, -0.02)}
    groups = group_faces([f("x", "P1"), f("y", "P1"), f("z", "P2")], emb, 0.40)
    assert groups == [["x", "z"]] or groups == [["y", "z"]]


def test_a_chain_of_middling_pairs_does_not_join_its_ends():
    # neighbours are 0.71 alike, the ends only 0.0: average linkage keeps the ends apart where single linkage would chain them
    emb = {"p": unit(1, 0), "q": unit(1, 1), "r": unit(0, 1)}
    groups = group_faces([f(k) for k in emb], emb, 0.40)
    assert len(groups) == 1 and len(groups[0]) == 2


def test_faces_without_an_embedding_are_skipped():
    emb = {"a": unit(1, 0), "b": unit(1, 0.01)}
    assert group_faces([f("a"), f("b"), f("gone")], emb, 0.40) == [["a", "b"]]
    assert group_faces([f("a")], emb, 0.40) == []


def test_group_job_posts_ids_only(cfg, fake, tmp_path):
    st = FaceStore(tmp_path / "f.sqlite")
    st.put("A", "p1", unit(1, 0)); st.put("B", "p2", unit(1, 0.01)); st.put("C", "p3", unit(0, 1))
    fake.unknown = {"faces": [f("A", "p1"), f("B", "p2"), f("C", "p3")]}
    fake.jobs.append({"id": "G", "kind": "group", "claim_token": "t", "payload": {}})
    JobRunner(cfg, store=st).poll_once()
    [req] = [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/G/result"]
    assert req == {"claim_token": "t", "result": {"groups": [["A", "B"]]}}
