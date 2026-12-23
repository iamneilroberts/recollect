"""How much a print scan looks like the back of a print (#4): bright, plain, grey paper with at most some writing or
a lab stamp. The Worker pairs it with the scan before or after it when their outlines match.

Measured 2026-12-23 on the 20 acceptance scans (~/recollect-jev-20): the two backs (09, 18) have median brightness
1.00 and 99.7-100% plain paper; the 18 fronts have median brightness 0.24 or less and at most 75% plain."""
import numpy as np
from PIL import Image

LUM = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
PLAIN_TOL = 0.08  # a pixel is plain paper when within this brightness of the median


def _ramp(x: float, lo: float, hi: float) -> float:
    return float(np.clip((x - lo) / (hi - lo), 0, 1))


def back_score(im: Image.Image) -> float:
    """0 to 1. Runs on the print crop; the inset skips the scanner background left in its margin."""
    s = im.convert("RGB")
    s.thumbnail((400, 400))
    a = np.asarray(s).astype(np.float32) / 255
    h, w, _ = a.shape
    a = a[int(h * .06):max(int(h * .94), 1), int(w * .06):max(int(w * .94), 1)]
    y = a @ LUM
    med = float(np.median(y))
    plain = float((np.abs(y - med) < PLAIN_TOL).mean())
    mx, mn = a.max(2), a.min(2)
    sat = float(np.median((mx - mn) / np.maximum(mx, 1e-3)))
    # bright paper, mostly one tone (writing and stamps cover little of it), and not coloured
    return round(_ramp(med, .55, .80) * _ramp(plain, .70, .92) * _ramp(.25 - sat, 0, .15), 3)
