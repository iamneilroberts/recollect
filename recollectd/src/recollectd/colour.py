"""Search by main colour (issue #1): a photo's main colours, made from the web copy in stage 0 (and by
scripts/backfill_colour.py for older photos). The Worker stores them for the colour filter of /api/search.

Flat bands at the edges (the scanner bed, a print's white or yellowed border) are trimmed first, as for the dHash, so
they never count. The rest is looked at in HSV on a copy SIDE px on its long side (saturation and value 0-1, hue in
degrees):
- ignored: very dark pixels (value < DARK) and bright, nearly grey ones (value > BRIGHT, saturation < GREY_S); shadows,
  highlights and paper white say nothing about colour
- sepia (a toned monochrome print): at least SEPIA_TINTED of the counted pixels are tinted (saturation >= TINT), at
  least SEPIA_BAND of those have an orange-brown hue (SEPIA_HUE) and the tint stays gentle (90th percentile saturation
  < SEPIA_MAX_S, a warm colour photo goes past it)
- black and white: fewer than BW_COLOURED of the counted pixels are clearly coloured (saturation >= COLOURED)
- otherwise each clearly coloured pixel is named by hue: red under 15 or from 345, orange 15-40, yellow 40-70,
  green 70-165, blue 165-255 (cyan counts as blue), purple 255-290, pink 290-345; an orange-ish hue (10-50) that is dark
  (value < 0.55) or dull (saturation < 0.4 and value < 0.75) is brown, and a light soft red (saturation < 0.45, value
  > 0.75) is pink. Shares are of the clearly coloured pixels; up to 3 with a share of at least MIN_SHARE are kept."""
import numpy as np
from PIL import Image

from recollectd.dhash import TRIM_SIDE, _gray, trim_box

SIDE = 128
DARK, BRIGHT, GREY_S = 0.12, 0.9, 0.12
TINT, SEPIA_TINTED, SEPIA_BAND, SEPIA_HUE, SEPIA_MAX_S = 0.12, 0.6, 0.85, (15, 55), 0.5
COLOURED, BW_COLOURED = 0.2, 0.05
MIN_SHARE = 0.12
NAMES = ["brown", "pink", "red", "orange", "yellow", "green", "blue", "purple", "pink"]


def profile(im: Image.Image) -> list[dict]:
    """[{name, share}] by share, largest first: up to 3 of red, orange, yellow, green, blue, purple, pink, brown, or
    [{"name": "bw"|"sepia", "share": 1}]. [] when nothing is left to look at (a blank or nearly black picture)."""
    small = _gray(im, TRIM_SIDE)
    t, b, l, r = trim_box(small)
    sy, sx = im.height / small.shape[0], im.width / small.shape[1]
    c = im.convert("RGB").crop((round(l * sx), round(t * sy), round(r * sx), round(b * sy)))
    c.thumbnail((SIDE, SIDE))
    hsv = np.asarray(c.convert("HSV"), dtype=np.float32).reshape(-1, 3) / 255
    h, s, v = hsv[:, 0] * 360, hsv[:, 1], hsv[:, 2]
    keep = (v >= DARK) & ~((v > BRIGHT) & (s < GREY_S))
    h, s, v = h[keep], s[keep], v[keep]
    if not len(h):
        return []
    tinted = s >= TINT
    if (tinted.mean() >= SEPIA_TINTED and ((h[tinted] >= SEPIA_HUE[0]) & (h[tinted] < SEPIA_HUE[1])).mean() >= SEPIA_BAND
            and np.percentile(s, 90) < SEPIA_MAX_S):
        return [{"name": "sepia", "share": 1}]
    col = s >= COLOURED
    if col.mean() < BW_COLOURED:
        return [{"name": "bw", "share": 1}]
    h, s, v = h[col], s[col], v[col]
    red = (h < 15) | (h >= 345)
    which = np.select([
        (h >= 10) & (h < 50) & ((v < 0.55) | ((s < 0.4) & (v < 0.75))), red & (s < 0.45) & (v > 0.75),
        red, h < 40, h < 70, h < 165, h < 255, h < 290, h < 345,
    ], range(len(NAMES)))
    counts: dict[str, int] = {}
    for i, n in zip(*np.unique(which, return_counts=True)):
        counts[NAMES[i]] = counts.get(NAMES[i], 0) + int(n)
    out = sorted(((n, round(k / len(h), 2)) for n, k in counts.items()), key=lambda x: -x[1])
    return [{"name": n, "share": sh} for n, sh in out if sh >= MIN_SHARE][:3]
