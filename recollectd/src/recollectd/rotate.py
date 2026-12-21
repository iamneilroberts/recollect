"""Auto-rotation: YuNet face detection at 0/90/180/270; the orientation with the most face score wins."""
import hashlib
import logging
from pathlib import Path

import numpy as np
from PIL import Image

log = logging.getLogger("recollectd")

MODEL = Path(__file__).resolve().parents[2] / "models" / "face_detection_yunet_2023mar.onnx"
MODEL_SHA256 = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"
MAX_SIDE = 640
MIN_SCORE = 0.7
MIN_SUM = 0.9
MIN_RATIO = 1.5

_detector = None


def _load():
    global _detector
    if _detector is None:
        import cv2
        data = MODEL.read_bytes()
        if hashlib.sha256(data).hexdigest() != MODEL_SHA256:
            raise ValueError(f"{MODEL.name}: sha256 mismatch")
        _detector = cv2.FaceDetectorYN.create(str(MODEL), "", (320, 320), MIN_SCORE)
    return _detector


def face_sums(im: Image.Image) -> dict[int, tuple[float, int]]:
    """rotation (clockwise degrees) -> (sum of face scores >= MIN_SCORE, face count)."""
    det = _load()
    rgb = im.convert("RGB")
    rgb.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    out = {}
    for r in (0, 90, 180, 270):
        rot = rgb.rotate(-r, expand=True)  # PIL rotates counterclockwise
        bgr = np.ascontiguousarray(np.asarray(rot)[:, :, ::-1])
        det.setInputSize((bgr.shape[1], bgr.shape[0]))
        _, faces = det.detect(bgr)
        scores = [] if faces is None else [float(f[-1]) for f in faces if f[-1] >= MIN_SCORE]
        out[r] = (sum(scores), len(scores))
    return out


def pick(sums: dict[int, tuple[float, int]]) -> int:
    ranked = sorted(sums.items(), key=lambda kv: kv[1][0], reverse=True)
    (best, (s1, _)), (_, (s2, _)) = ranked[0], ranked[1]
    return best if s1 >= MIN_SUM and s1 >= MIN_RATIO * s2 else 0


def detect_rotation(im: Image.Image) -> int:
    """Clockwise degrees that make the photo upright; 0 on any failure or when unsure."""
    try:
        return pick(face_sums(im))
    except Exception as e:
        log.warning("rotation detection failed (%s); using 0", e)
        return 0
