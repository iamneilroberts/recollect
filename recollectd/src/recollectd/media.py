"""What a file is (#5, #6), set per batch: a print scan, a photo that is already digital, a colour or black-and-white
negative, a slide, or a document. Each kind makes its web copy and thumbnail its own way. The original is never
changed."""
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image

class ToolMissing(Exception):
    """A program the homelab needs is not installed. Not the file's fault: it is kept and tried again."""


MEDIA = ("print", "digital", "negative", "negative_bw", "slide", "document")
LUM = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
LEVELS_PCT = (0.5, 99.5)
SLIDE_DIFF = 0.12    # a pixel differs from the mount by at least this much brightness
SLIDE_FILL = 0.30    # a row or column is picture when at least this share of it differs from the mount
SLIDE_INSET = 0.015  # shave the window edge so no mount shows
SLIDE_MIN = 0.30     # a found window smaller than this share of a side is not trusted


def _inner(a: np.ndarray) -> np.ndarray:
    h, w = a.shape[:2]
    return a[int(h * .05):max(int(h * .95), 1), int(w * .05):max(int(w * .95), 1)]


def invert_negative(im: Image.Image, color: bool = True) -> tuple[Image.Image, dict]:
    """A negative made positive. Colour: each channel is divided by the film base (the orange mask, the brightest part
    of a negative), inverted, then stretched on its own, which removes the rest of the cast."""
    a = np.asarray(im.convert("RGB")).astype(np.float32) / 255
    params: dict = {"negative": "color" if color else "bw"}
    if color:
        base = np.percentile(_inner(a).reshape(-1, 3), LEVELS_PCT[1], axis=0)
        a = np.clip(a / np.maximum(base, 1e-3), 0, 1)
        params["base"] = base.round(3).tolist()
    else:
        a = np.repeat((a @ LUM)[..., None], 3, 2)
    a = 1 - a
    inner = _inner(a).reshape(-1, 3)
    lo, hi = np.percentile(inner, LEVELS_PCT[0], axis=0), np.percentile(inner, LEVELS_PCT[1], axis=0)
    a = np.clip((a - lo) / np.maximum(hi - lo, 1e-3), 0, 1)
    return Image.fromarray((a * 255 + .5).astype(np.uint8)), params


def slide_box(im: Image.Image) -> tuple[int, int, int, int] | None:
    """The picture window inside a slide mount, or None. The mount's brightness is read from the outer ring."""
    a = np.asarray(im.convert("RGB")).astype(np.float32).mean(axis=2) / 255
    h, w = a.shape
    r = max(2, int(min(h, w) * .02))
    ring = np.concatenate([a[:r].ravel(), a[-r:].ravel(), a[:, :r].ravel(), a[:, -r:].ravel()])
    diff = np.abs(a - np.median(ring)) > SLIDE_DIFF
    cols = np.where(diff.mean(axis=0) > SLIDE_FILL)[0]
    rows = np.where(diff.mean(axis=1) > SLIDE_FILL)[0]
    if not len(cols) or not len(rows):
        return None
    x0, x1, y0, y1 = int(cols.min()), int(cols.max()) + 1, int(rows.min()), int(rows.max()) + 1
    if (x1 - x0) < SLIDE_MIN * w or (y1 - y0) < SLIDE_MIN * h:
        return None
    dx, dy = round((x1 - x0) * SLIDE_INSET), round((y1 - y0) * SLIDE_INSET)
    return x0 + dx, y0 + dy, x1 - dx, y1 - dy


def crop_slide(im: Image.Image) -> Image.Image:
    box = slide_box(im)
    return im.crop(box) if box else im


def heic_to_jpeg(src: Path, dest: Path) -> Path:
    """Decodes an iPhone HEIC with the system's libheif `heif-convert` (package libheif-examples), keeping the
    camera details. Raises ValueError when it is missing or the file does not decode."""
    try:
        subprocess.run(["heif-convert", "-q", "95", str(src), str(dest)], check=True, capture_output=True, timeout=120)
    except FileNotFoundError as e:
        raise ToolMissing("HEIC needs heif-convert: sudo apt install libheif-examples") from e
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as e:
        raise ValueError(f"heif-convert could not read {src.name}") from e
    if not dest.exists():
        raise ValueError(f"heif-convert made no image from {src.name}")
    return dest
