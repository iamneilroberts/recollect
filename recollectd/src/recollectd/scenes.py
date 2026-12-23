"""Cross-batch scene similarity (issue #12): which photos from different batches show the same scene.
No faces, no model: a global Lab colour vector prefilters, ORB keypoints + RANSAC homography verify.
Fingerprints stay on the homelab; only photo ids and scores are posted."""
import io
import sqlite3
import time
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

# All unmeasured: tune on real scans.
K = 8                # candidates per photo (other batches, best global cosine)
PREFILTER = 0.5      # minimum global cosine to be a candidate
MIN_INLIERS = 25     # RANSAC inliers to accept a pair
SCORE_AT = 100       # inliers that score 1.0
MAX_PAIRS = 2000
MAX_NEW = 300        # new fingerprints per job
ORB_N = 500
ORB_SIDE = 640
GLOBAL_SIDE = 32
RATIO = 0.75
BLOCK = 256          # rows of the similarity matrix at a time

SCHEMA = """CREATE TABLE IF NOT EXISTS scenes (
  photo_id TEXT PRIMARY KEY, copies_v INTEGER, rotation INTEGER,
  gvec BLOB NOT NULL, desc BLOB NOT NULL, kp BLOB NOT NULL, created_at REAL NOT NULL)"""


def fingerprint(im: Image.Image, rotation: int = 0) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """(global vector float32, ORB descriptors n x 32 uint8, keypoint xy n x 2 float32)."""
    im = im.convert("RGB")
    if rotation:
        im = im.rotate(-rotation, expand=True)  # rotation is clockwise
    rgb = np.asarray(im)
    lab = cv2.cvtColor(cv2.resize(rgb, (GLOBAL_SIDE, GLOBAL_SIDE), interpolation=cv2.INTER_AREA), cv2.COLOR_RGB2LAB)
    g = lab.astype(np.float32).ravel()
    g -= g.mean()
    g /= (np.linalg.norm(g) or 1.0)
    grey = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    s = ORB_SIDE / max(grey.shape)
    if s < 1:
        grey = cv2.resize(grey, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    kps, desc = cv2.ORB_create(ORB_N).detectAndCompute(grey, None)
    if desc is None:
        return g, np.zeros((0, 32), np.uint8), np.zeros((0, 2), np.float32)
    return g, desc, np.array([k.pt for k in kps], np.float32)


def inliers(da, ka, db, kb) -> int:
    """RANSAC homography inliers between two photos' ORB matches (0 if too few matches)."""
    if len(da) < 8 or len(db) < 8:
        return 0
    pairs = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(da, db, k=2)
    good = [m[0] for m in pairs if len(m) == 2 and m[0].distance < RATIO * m[1].distance]
    if len(good) < 8:
        return 0
    src = ka[[m.queryIdx for m in good]].reshape(-1, 1, 2)
    dst = kb[[m.trainIdx for m in good]].reshape(-1, 1, 2)
    _, mask = cv2.findHomography(src, dst, cv2.RANSAC, 5.0)
    return 0 if mask is None else int(mask.sum())


def pair_photos(fps: dict[str, tuple]) -> list[dict]:
    """fps: photo_id -> (batch_id, gvec, desc, kp). Cross-batch pairs [{a, b, score}], a < b, best first."""
    ids = list(fps)
    if len(ids) < 2:
        return []
    g = np.stack([fps[i][1] for i in ids])
    batch = np.array([fps[i][0] for i in ids], dtype=object)
    cands = set()
    for start in range(0, len(ids), BLOCK):  # similarity in blocks of rows: memory stays O(BLOCK * n)
        sims = g[start:start + BLOCK] @ g.T
        for k, srow in enumerate(sims):
            i = start + k
            row = np.where(batch != batch[i], srow, -1.0)
            for j in np.argsort(-row)[:K]:
                if row[j] >= PREFILTER:
                    cands.add((min(i, j), max(i, j)))
    out = {}
    for i, j in cands:
        n = inliers(fps[ids[i]][2], fps[ids[i]][3], fps[ids[j]][2], fps[ids[j]][3])
        if n >= MIN_INLIERS:
            a, b = sorted((ids[i], ids[j]))
            out[(a, b)] = min(1.0, n / SCORE_AT)
    best = sorted(out.items(), key=lambda kv: (-kv[1], kv[0]))[:MAX_PAIRS]
    return [{"a": a, "b": b, "score": s} for (a, b), s in best]


class SceneStore:
    def __init__(self, path: Path):
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.db.execute(SCHEMA)
        self.db.commit()

    def current(self, photo_id: str, copies_v, rotation) -> bool:
        r = self.db.execute("SELECT copies_v, rotation FROM scenes WHERE photo_id=?", (photo_id,)).fetchone()
        return r == (copies_v, rotation)

    def put(self, photo_id: str, copies_v, rotation, g, desc, kp) -> None:
        self.db.execute("INSERT OR REPLACE INTO scenes VALUES (?,?,?,?,?,?,?)",
                        (photo_id, copies_v, rotation, g.astype(np.float32).tobytes(),
                         desc.astype(np.uint8).tobytes(), kp.astype(np.float32).tobytes(), time.time()))
        self.db.commit()

    def get(self, photo_id: str):
        r = self.db.execute("SELECT gvec, desc, kp FROM scenes WHERE photo_id=?", (photo_id,)).fetchone()
        if not r:
            return None
        return (np.frombuffer(r[0], np.float32), np.frombuffer(r[1], np.uint8).reshape(-1, 32),
                np.frombuffer(r[2], np.float32).reshape(-1, 2))


def decode(raw: bytes) -> Image.Image:
    im = Image.open(io.BytesIO(raw))
    im.load()
    return im
