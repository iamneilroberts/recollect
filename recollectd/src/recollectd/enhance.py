"""Automatic fixes for the web copy and thumbnail (slice ME). Never applied to the original.

Tuned on the 10 M0 acceptance scans, trial in docs/summaries/2026-12-20-enhance-trial.md.
"""
import numpy as np
from PIL import Image

VERSION = 1
# This scanner's cast, measured 2026-12-18 on white: green reads ~6.1% above red, blue ~0.8%.
SCANNER_GAIN = np.array([1.0, 1 / 1.061, 1 / 1.008], dtype=np.float32)
LEVELS_PCT = (0.5, 99.5)     # black and white points
LEVELS_STRENGTH = 0.8        # 1 = full per-channel stretch, 0 = luminance only
MAX_LO, MIN_HI = 0.25, 0.60  # never stretch harder than this
SHADOW_TRIGGER, SHADOW_TARGET, MIN_GAMMA, MAX_LIFT = 0.40, 0.42, 0.55, 3.0
CHROMA_EXP = 0.5             # color grows only by lift**0.5, else warm shadows turn orange
BW_SAT = 0.06                # median saturation of lit pixels below this = black-and-white print
LUM = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


def enhance(im: Image.Image, scanner: bool = True) -> tuple[Image.Image, dict]:
    """Returns the enhanced RGB image and the settings chosen for it. scanner=False: the file did not come from this
    scanner (slides, negatives), so its colour cast is not corrected."""
    a = np.asarray(im.convert("RGB")).astype(np.float32) / 255
    if scanner:
        a = a * SCANNER_GAIN
    h, w, _ = a.shape
    inset = (slice(int(h * .03), max(int(h * .97), 1)), slice(int(w * .03), max(int(w * .97), 1)))
    inner = a[inset].reshape(-1, 3)  # statistics away from the print border

    mx, mn = inner.max(1), inner.min(1)
    lit = mx > .1  # saturation means nothing in near-black pixels
    sat = float(np.median((mx - mn)[lit] / mx[lit])) if lit.mean() > .02 else 0.0
    bw = sat < BW_SAT
    if bw:
        a = np.repeat((a @ LUM)[..., None], 3, 2)
        inner = np.repeat((inner @ LUM)[:, None], 3, 1)

    lo_c, hi_c = np.percentile(inner, LEVELS_PCT[0], 0), np.percentile(inner, LEVELS_PCT[1], 0)
    lo_y, hi_y = np.percentile(inner @ LUM, LEVELS_PCT)
    lo = np.minimum(LEVELS_STRENGTH * lo_c + (1 - LEVELS_STRENGTH) * lo_y, MAX_LO)
    hi = np.maximum(LEVELS_STRENGTH * hi_c + (1 - LEVELS_STRENGTH) * hi_y, MIN_HI)
    a = np.clip((a - lo) / (hi - lo), 0, 1)

    Y = a @ LUM
    median = float(np.median(Y[inset]))
    gamma = 1.0
    if median < SHADOW_TRIGGER:
        gamma = float(np.clip(np.log(SHADOW_TARGET) / np.log(max(median, 1e-3)), MIN_GAMMA, 1.0))
        lift = np.minimum(np.power(Y, gamma) / np.maximum(Y, 1e-4), MAX_LIFT)[..., None]
        Yn = Y[..., None]
        a = np.clip(Yn * lift + (a - Yn) * np.power(lift, CHROMA_EXP), 0, 1)

    params = {"v": VERSION, "bw": bool(bw), "sat": round(sat, 3), "lo": lo.round(3).tolist(),
              "hi": hi.round(3).tolist(), "median": round(median, 3), "gamma": round(gamma, 3)}
    if not scanner:
        params["scanner"] = False
    return Image.fromarray((a * 255 + .5).astype(np.uint8)), params
