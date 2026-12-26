"""The "Adjust" sliders for a restoration (brightness, contrast, warmth, color strength, shadows, highlights) and for
a photo edit (edit.py), which also has tint.

The same math runs in the browser for the live preview: web/src/adjust.ts. Change both together; the test checks
pixel values computed with the browser version.
"""
import numpy as np

VERSION = 1
SLIDERS = ("brightness", "contrast", "warmth", "saturation", "shadows", "highlights", "tint")
GAMMA = 2.2
WARM_R, WARM_B = 0.25, 0.25   # warmth 100: red x1.25, blue x0.75 in linear light (a white balance shift)
TINT = 1.0                    # tint 100 (magenta): green x0.5; -100 (green): green x2, in linear light
LUM = np.array([0.2126, 0.7152, 0.0722])
ROWS = 512                    # rows at a time, so a full-size scan never needs a whole float64 copy


def clean(p: dict | None) -> dict:
    """The sliders moved off 0, each a whole number from -100 to 100. Anything else is left out."""
    out = {}
    for k in SLIDERS:
        v = (p or {}).get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool) and round(v):
            out[k] = int(max(-100, min(100, round(v))))
    return out


def adjust(a: np.ndarray, p: dict) -> np.ndarray:
    """a: an RGB uint8 picture. p: slider values (see clean). Returns a new uint8 picture.

    1. Per channel, in linear light (values to the power 2.2): brightness multiplies by 2^(b/100), warmth multiplies
       red by 1 + 0.25w and blue by 1 - 0.25w, tint multiplies green by 2^-t; clipped at white, back to 2.2 gamma
       (a 256-entry table per channel).
    2. On the lightness Y (Rec. 709 weights), each curve keeps 0 and 1 fixed and never reverses (s, h, c are value/100):
       shadows    Y += s * k * Y(1-Y)^2   (k 1.5 lifting, 0.9 deepening)
       highlights Y += h * k * Y^2(1-Y)   (k 1.5 toning down, 0.9 brightening)
       contrast   Y += c * Y(1-Y)(2Y-1)
       The change in Y is added to all three channels, so colors keep their strength.
    3. Color strength scales each channel's distance from Y by 1 + sat/100.
    4. Clipped to 0..1 and rounded to 0..255.
    """
    p = clean(p)
    t = {k: p.get(k, 0) / 100 for k in SLIDERS}
    ex, w = 2 ** t["brightness"], t["warmth"]
    gains = np.array([ex * (1 + WARM_R * w), ex * 2 ** (-TINT * t["tint"]), ex * (1 - WARM_B * w)])
    lut = np.minimum(1, (np.arange(256)[:, None] / 255) ** GAMMA * gains) ** (1 / GAMMA)  # 256 x 3
    s, h, c, sat = t["shadows"], t["highlights"], t["contrast"], 1 + t["saturation"]
    ks, kh = s * (1.5 if s > 0 else 0.9), h * (1.5 if h < 0 else 0.9)
    out = np.empty_like(a)
    for top in range(0, a.shape[0], ROWS):
        x = a[top:top + ROWS]
        f = np.stack([lut[x[..., i], i] for i in range(3)], -1)
        y0 = f @ LUM
        y = y0 + ks * y0 * (1 - y0) ** 2
        y = y + kh * y * y * (1 - y)
        y = y + c * y * (1 - y) * (2 * y - 1)
        y, d = y[..., None], (y - y0)[..., None]
        f = y + (f + d - y) * sat
        out[top:top + ROWS] = np.floor(np.clip(f, 0, 1) * 255 + .5).astype(np.uint8)
    return out
