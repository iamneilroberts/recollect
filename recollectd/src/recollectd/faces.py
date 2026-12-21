"""Face detection + embeddings (InsightFace buffalo_l, CPU) and the local embedding store.
Embeddings never leave the homelab: only boxes and scores go in job results."""
import logging
import os
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from recollectd.rotate import pick

log = logging.getLogger("recollectd")

MODEL_NAME = "buffalo_l"
MIN_DET = 0.5  # insightface's own default det_thresh; rotation choice uses rotate.MIN_SCORE (0.7)
ROT_MIN_SCORE = 0.7

_app = None
_lock = threading.Lock()


def model_present(data: Path) -> bool:
    return (Path(data) / "models" / "models" / MODEL_NAME / "w600k_r50.onnx").exists()


def _load(data: Path):
    global _app
    with _lock:
        if _app is None:
            from insightface.app import FaceAnalysis
            app = FaceAnalysis(name=MODEL_NAME, root=str(Path(data) / "models"),
                               providers=["CPUExecutionProvider"])
            app.prepare(ctx_id=-1, det_size=(640, 640))
            _app = app
        return _app


@dataclass
class Face:
    x: float
    y: float
    w: float
    h: float
    det_score: float
    age: float | None
    embedding: np.ndarray  # float32[512], L2-normalised


def analyze(img_bgr: np.ndarray, data: Path) -> list[Face]:
    """Real detector: faces with boxes in 0..1 of the image passed in. The model session is
    shared, so calls are serialised."""
    app = _load(data)
    h, w = img_bgr.shape[:2]
    with _lock:
        raw = app.get(img_bgr)
    out = []
    for f in raw:
        x0, y0, x1, y1 = (float(v) for v in f.bbox)
        out.append(Face(x0 / w, y0 / h, (x1 - x0) / w, (y1 - y0) / h, float(f.det_score),
                        None if getattr(f, "age", None) is None else float(f.age),
                        np.asarray(f.normed_embedding, dtype=np.float32)))
    return out


def rotate_cw(img: np.ndarray, rotation: int) -> np.ndarray:
    return np.ascontiguousarray(np.rot90(img, k=-(rotation // 90) % 4))


def box_to_stored(x: float, y: float, w: float, h: float, rotation: int) -> tuple[float, float, float, float]:
    """A box in 0..1 of the image rotated `rotation` degrees clockwise -> box in 0..1 of the
    stored (unrotated) image."""
    x1, y1 = x + w, y + h
    if rotation == 0:
        return x, y, w, h
    if rotation == 90:    # stored (sx,sy) shows at (1-sy, sx)
        return y, 1 - x1, h, w
    if rotation == 180:
        return 1 - x1, 1 - y1, w, h
    if rotation == 270:   # stored (sx,sy) shows at (sy, 1-sx)
        return 1 - y1, x, h, w
    raise ValueError(f"rotation {rotation}")


def detect_faces(img_bgr: np.ndarray, rotation: int, rotation_source: str | None,
                 analyzer=None) -> tuple[int | None, list[Face]]:
    """Returns (rotation_used or None when it was given, faces with stored-image coordinates).
    rotation_source set: detect once in `rotation`. None: try all four and pick like M1."""
    analyzer = analyzer or (lambda im: analyze(im, Path(os.environ.get("RECOLLECT_DATA", "/media/storage/recollect"))))
    if rotation_source:
        used, results, reported = rotation, {rotation: analyzer(rotate_cw(img_bgr, rotation))}, None
    else:
        results = {r: analyzer(rotate_cw(img_bgr, r)) for r in (0, 90, 180, 270)}
        sums = {}
        for r, fs in results.items():
            sc = [f.det_score for f in fs if f.det_score >= ROT_MIN_SCORE]
            sums[r] = (sum(sc), len(sc))
        used = reported = pick(sums)
    out = []
    for f in results[used]:
        x, y, w, h = box_to_stored(f.x, f.y, f.w, f.h, used)
        out.append(Face(x, y, w, h, f.det_score, f.age, f.embedding))
    return reported, out


_ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def new_ulid(now_ms: int | None = None) -> str:
    t = int(time.time() * 1000) if now_ms is None else now_ms
    n = (t << 80) | int.from_bytes(os.urandom(10), "big")
    return "".join(_ALPHA[(n >> (5 * i)) & 31] for i in range(25, -1, -1))


class FaceStore:
    """faces.sqlite: face_id -> embedding. Rows are only ever added; matching loads by id."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._db() as db:
            db.execute("CREATE TABLE IF NOT EXISTS faces (face_id TEXT PRIMARY KEY, photo_id TEXT NOT NULL,"
                       " model TEXT NOT NULL, embedding BLOB NOT NULL, created_at INTEGER NOT NULL)")

    def _db(self):
        return sqlite3.connect(self.path, timeout=30)

    def put(self, face_id: str, photo_id: str, emb: np.ndarray, model: str = MODEL_NAME) -> None:
        with self._db() as db:
            db.execute("INSERT OR REPLACE INTO faces VALUES (?,?,?,?,?)",
                       (face_id, photo_id, model, np.asarray(emb, dtype=np.float32).tobytes(), int(time.time() * 1000)))

    def get_many(self, ids) -> dict[str, np.ndarray]:
        ids = list(ids)
        out = {}
        with self._db() as db:
            for i in range(0, len(ids), 500):
                chunk = ids[i:i + 500]
                q = "SELECT face_id, embedding FROM faces WHERE face_id IN (%s)" % ",".join("?" * len(chunk))
                for fid, blob in db.execute(q, chunk):
                    out[fid] = np.frombuffer(blob, dtype=np.float32)
        return out
