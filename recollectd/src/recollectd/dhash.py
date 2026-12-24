"""Same print scanned twice (issue #1 step 5): a difference hash of the picture and a sharpness score, made from the web
copy in stage 0 (and by scripts/backfill_dhash.py for older photos). The Worker pairs photos whose hashes are close.

The hash is made after flat bands at the edges are trimmed (the scanner bed, a print's white border), so a scan with
its border cropped off still matches one with the border. It is stored for the copy turned 0, 90, 180 and 270 degrees
clockwise (4 x 16 hex digits), so a later rotation fix, or two scans fed in different ways, still match."""
import cv2
import numpy as np
from PIL import Image

TRIM_SIDE = 512  # the trim and the flat test work on a copy this big on its long side
FLAT_TOL = 20  # a line is flat when nearly all of it is within this many grey levels of its median
FLAT_SHARE = 0.92
MAX_TRIM = 0.3  # never more than this share of the width or height from one side
SHARP_SIDE = 1024  # sharpness is measured at one size, so scans at different resolutions compare
MIN_STD = 4.0  # a picture flatter than this (a blank sheet) gets no hash: blank sheets would all look alike


def _gray(im: Image.Image, side: int) -> np.ndarray:
    g = np.asarray(im.convert("L"), dtype=np.uint8)
    s = side / max(g.shape)
    if s < 1:
        g = cv2.resize(g, (max(1, round(g.shape[1] * s)), max(1, round(g.shape[0] * s))), interpolation=cv2.INTER_AREA)
    return g


def _flat(lines: np.ndarray) -> np.ndarray:
    """One bool per line (row of the 2-D array): nearly all its pixels near its median."""
    med = np.median(lines, axis=1, keepdims=True)
    return (np.abs(lines.astype(np.int16) - med) <= FLAT_TOL).mean(axis=1) >= FLAT_SHARE


def trim_box(g: np.ndarray) -> tuple[int, int, int, int]:
    """(top, bottom, left, right) of g once flat edge rows and columns are cut away, each side walking in until it
    meets a line that is not flat. Rows and columns take turns, since cutting the bed off the sides makes a white
    border's rows flat. At most MAX_TRIM of the height or width from any side."""
    h, w = g.shape
    t, b, l, r = 0, h, 0, w
    for _ in range(4):
        before = (t, b, l, r)
        rows = _flat(g[t:b, l:r])
        t2 = t + _walk(rows, round(MAX_TRIM * h) - t)
        b2 = b - _walk(rows[::-1], b - (h - round(MAX_TRIM * h)))
        t, b = t2, b2
        cols = _flat(g[t:b, l:r].T)
        l2 = l + _walk(cols, round(MAX_TRIM * w) - l)
        r2 = r - _walk(cols[::-1], r - (w - round(MAX_TRIM * w)))
        l, r = l2, r2
        if (t, b, l, r) == before:
            break
    return t, b, l, r


def _walk(flat: np.ndarray, limit: int) -> int:
    """How many leading lines are flat, at most limit."""
    if limit <= 0:
        return 0
    n = int(np.argmin(flat)) if not flat.all() else len(flat)
    return min(n, limit)


def _dhash(g: np.ndarray) -> str:
    s = cv2.resize(g, (9, 8), interpolation=cv2.INTER_AREA).astype(np.int16)
    bits = (s[:, 1:] > s[:, :-1]).ravel()
    return f"{int(''.join('1' if x else '0' for x in bits), 2):016x}"


def fingerprint(im: Image.Image) -> tuple[str | None, float]:
    """(dhash, sharpness) of a copy as stored (not turned). dhash: 64 hex digits, the hash with the picture turned
    0, 90, 180 and 270 degrees clockwise; None for a blank picture. sharpness: variance of the Laplacian of the
    trimmed picture at SHARP_SIDE on its long side (higher is sharper)."""
    small = _gray(im, TRIM_SIDE)
    t, b, l, r = trim_box(small)
    sy, sx = im.height / small.shape[0], im.width / small.shape[1]
    box = (round(l * sx), round(t * sy), round(r * sx), round(b * sy))
    g = _gray(im.crop(box), SHARP_SIDE)
    sharp = round(float(cv2.Laplacian(g, cv2.CV_64F).var()), 2)
    if g.std() < MIN_STD:
        return None, sharp
    return "".join(_dhash(np.rot90(g, -k)) for k in range(4)), sharp


def distance(a: str, b: str) -> int:
    """Bits that differ between two 16-digit hashes."""
    return bin(int(a, 16) ^ int(b, 16)).count("1")
