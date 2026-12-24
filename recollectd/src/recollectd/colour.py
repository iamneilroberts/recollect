"""Search by main colour (issue #1): a photo's main colours, made from the web copy in stage 0 (and by
scripts/backfill_colour.py for older photos). The Worker stores them for the colour filter of /api/search.

Flat bands at the edges (the scanner bed, a print's white or yellowed border) are trimmed first, as for the dHash, so
they never count. The rest is looked at on a copy SIDE px on its long side, in HSV (saturation and value 0-1, hue in
degrees):
- ignored: very dark pixels (value < DARK) and bright, nearly grey ones (value > BRIGHT, saturation < GREY_S); shadows,
  highlights and paper white say nothing about colour
- sepia (a toned monochrome print), judged before the cast is taken out: at least SEPIA_TINTED of the counted pixels
  are tinted (saturation >= TINT), at least SEPIA_BAND of those have an orange-brown hue (SEPIA_HUE) and the tint stays
  gentle (90th percentile saturation < SEPIA_MAX_S, a warm colour photo goes past it)
- the cast: an old print fades to an overall red, magenta, yellow or blue tint (and a flash photo of white walls comes
  out blue), which would otherwise be counted as the photo's colour. The least saturated CAST_PART of the mid-tone
  and light pixels (value 0.4-0.97) should be grey (walls, clothes, paper, shade); each channel is scaled so their
  median is, with the gain held within CAST_GAIN. The more coloured even those pixels are, the less is taken out: all
  of it while their median saturation is up to CAST_FULL_S, none from CAST_MAX_S (a scene with nothing grey in it, such
  as a blue sky or a portrait on a blue backdrop, keeps its colour)
- black and white: after that, fewer than BW_COLOURED of the counted pixels are clearly coloured (saturation >= COLOURED
  and chroma, saturation x value, >= CHROMA: dark pixels are noisy and their hue means little)
- skin: a soft warm pixel (hue under SKIN_HUE, saturation under SKIN_S, value >= SKIN_V) is not counted as
  a colour; every photo of people has it, and it read as red, pink or orange
- otherwise each clearly coloured pixel is named by hue: red under 15 or from 345, orange 15-40, yellow 40-70,
  green 70-165, blue 165-255 (cyan counts as blue), purple 255-290, pink 290-345; an orange-ish hue (10-50) that is dark
  (value < 0.55) or dull (saturation < 0.4 and value < 0.75) is brown, as is a red hue that is weak (chroma < RED_C)
  and not light (value <= 0.75: wood, earth, brick), and a light soft red (saturation < 0.45, value > 0.75) is pink. A colour is kept when it is at least MIN_SHARE of the coloured pixels and covers at least MIN_AREA of
  the counted ones (a small red toy in a white room is not the photo's colour); up to 3, the share being of the
  coloured pixels. [] when no colour is big enough."""
import numpy as np
from PIL import Image

from recollectd.dhash import TRIM_SIDE, _gray, trim_box

SIDE = 128
DARK, BRIGHT, GREY_S = 0.12, 0.9, 0.12
TINT, SEPIA_TINTED, SEPIA_BAND, SEPIA_HUE, SEPIA_MAX_S = 0.12, 0.6, 0.85, (15, 55), 0.5
CAST_PART, CAST_GAIN, CAST_FULL_S, CAST_MAX_S = 0.3, 1.4, 0.2, 0.4
COLOURED, CHROMA, BW_COLOURED = 0.2, 0.1, 0.05
SKIN_HUE, SKIN_S, SKIN_V = 30, 0.6, 0.45
RED_C = 0.2
MIN_SHARE, MIN_AREA = 0.12, 0.05
NAMES = ["brown", "pink", "red", "orange", "yellow", "green", "blue", "purple", "pink"]


def _hsv(a: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Hue (degrees), saturation and value of N x 3 RGB in 0-1."""
    v, mn = a.max(1), a.min(1)
    d = v - mn
    s = np.where(v > 0, d / np.maximum(v, 1e-6), 0)
    r, g, b = a.T
    dd = np.maximum(d, 1e-6)
    h = np.select([v == r, v == g], [(g - b) / dd % 6, (b - r) / dd + 2], (r - g) / dd + 4) * 60
    return np.where(d > 0, h, 0), s, v


def _uncast(a: np.ndarray) -> np.ndarray:
    """a with its overall colour cast taken out (see the module doc)."""
    v = a.max(1)
    mid = a[(v > 0.4) & (v < 0.97)]
    if len(mid) < 50:
        return a
    s = (mid.max(1) - mid.min(1)) / mid.max(1)
    low = s <= np.quantile(s, CAST_PART)
    weight = np.clip((CAST_MAX_S - np.median(s[low])) / (CAST_MAX_S - CAST_FULL_S), 0, 1)
    grey = np.median(mid[low], axis=0)
    gain = 1 + weight * (np.clip(grey.mean() / np.maximum(grey, 1e-3), 1 / CAST_GAIN, CAST_GAIN) - 1)
    return np.clip(a * gain, 0, 1)


def profile(im: Image.Image) -> list[dict]:
    """[{name, share}] by share, largest first: up to 3 of red, orange, yellow, green, blue, purple, pink, brown, or
    [{"name": "bw"|"sepia", "share": 1}]. [] when no colour stands out (or nothing is left to look at: a blank or nearly
    black picture)."""
    small = _gray(im, TRIM_SIDE)
    t, b, l, r = trim_box(small)
    sy, sx = im.height / small.shape[0], im.width / small.shape[1]
    c = im.convert("RGB").crop((round(l * sx), round(t * sy), round(r * sx), round(b * sy)))
    c.thumbnail((SIDE, SIDE))
    a = np.asarray(c, dtype=np.float32).reshape(-1, 3) / 255
    h, s, v = _hsv(a)
    keep = (v >= DARK) & ~((v > BRIGHT) & (s < GREY_S))
    if not keep.any():
        return []
    h, s, v, a = h[keep], s[keep], v[keep], a[keep]
    tinted = s >= TINT
    if (tinted.mean() >= SEPIA_TINTED and ((h[tinted] >= SEPIA_HUE[0]) & (h[tinted] < SEPIA_HUE[1])).mean() >= SEPIA_BAND
            and np.percentile(s, 90) < SEPIA_MAX_S):
        return [{"name": "sepia", "share": 1}]
    h, s, v = _hsv(_uncast(a))
    col = (s >= COLOURED) & (s * v >= CHROMA)
    if col.mean() < BW_COLOURED:
        return [{"name": "bw", "share": 1}]
    skin = (h < SKIN_HUE) & (s < SKIN_S) & (v >= SKIN_V)
    total = len(h)
    col &= ~skin
    h, s, v = h[col], s[col], v[col]
    if not len(h):
        return []
    red = (h < 15) | (h >= 345)
    which = np.select([
        (h >= 10) & (h < 50) & ((v < 0.55) | ((s < 0.4) & (v < 0.75))) | red & (s * v < RED_C) & (v <= 0.75),
        red & (s < 0.45) & (v > 0.75),
        red, h < 40, h < 70, h < 165, h < 255, h < 290, h < 345,
    ], range(len(NAMES)))
    counts: dict[str, int] = {}
    for i, n in zip(*np.unique(which, return_counts=True)):
        counts[NAMES[i]] = counts.get(NAMES[i], 0) + int(n)
    out = sorted(((n, k) for n, k in counts.items()), key=lambda x: -x[1])
    return [{"name": n, "share": round(k / len(h), 2)} for n, k in out
            if k / len(h) >= MIN_SHARE and k / total >= MIN_AREA][:3]
