// The "Adjust" sliders (brightness, contrast, warmth, color strength, shadows, highlights). The same math runs on the
// home computer for the saved copy: recollectd/src/recollectd/adjust.py. Change both together (the pytest there
// checks known pixel values computed with this file).

export const SLIDERS = ["brightness", "contrast", "warmth", "saturation", "shadows", "highlights"] as const;
export type Slider = (typeof SLIDERS)[number];
/** Each slider runs from -100 to 100; 0 (or missing) leaves the picture alone. */
export type Adjust = Partial<Record<Slider, number>>;

const GAMMA = 2.2;
const WARM_R = 0.25, WARM_B = 0.25;  // warmth 100: red x1.25, blue x0.75 in linear light (a white balance shift)
const LUM_R = 0.2126, LUM_G = 0.7152, LUM_B = 0.0722;

/**
 * Builds the adjustment for one set of slider values; call it per pixel with 0..255 values.
 *
 * 1. Per channel, in linear light (sRGB values to the power 2.2): brightness multiplies by 2^(b/100) (one stop at most),
 *    warmth multiplies red by 1 + 0.25w and blue by 1 - 0.25w; clipped at white, back to 2.2 gamma. Done as a
 *    256-entry table per channel.
 * 2. On the lightness Y (Rec. 709 weights), each curve keeps 0 and 1 fixed and never reverses (s, h, c are value/100):
 *    shadows    Y += s * k * Y(1-Y)^2   (k 1.5 lifting, 0.9 deepening)
 *    highlights Y += h * k * Y^2(1-Y)   (k 1.5 toning down, 0.9 brightening)
 *    contrast   Y += c * Y(1-Y)(2Y-1)
 *    The change in Y is added to all three channels, so colors keep their strength.
 * 3. Color strength scales each channel's distance from Y by 1 + sat/100 (-100: black and white, 100: double).
 * 4. Clipped to 0..1 and rounded to 0..255, written to out[i..i+2].
 */
export function makeAdjuster(p: Adjust) {
  const t = (k: Slider) => Math.max(-100, Math.min(100, p[k] ?? 0)) / 100;
  const ex = 2 ** t("brightness"), w = t("warmth");
  const gains = [ex * (1 + WARM_R * w), ex, ex * (1 - WARM_B * w)];
  const lut = gains.map((g) => {
    const a = new Float64Array(256);
    for (let v = 0; v < 256; v++) a[v] = Math.min(1, (v / 255) ** GAMMA * g) ** (1 / GAMMA);
    return a;
  });
  const [lr, lg, lb] = lut;
  const s = t("shadows"), h = t("highlights"), c = t("contrast"), sat = 1 + t("saturation");
  const ks = s * (s > 0 ? 1.5 : 0.9), kh = h * (h < 0 ? 1.5 : 0.9);
  return (r8: number, g8: number, b8: number, out: { [i: number]: number }, i: number) => {
    let r = lr[r8], g = lg[g8], b = lb[b8];
    const y0 = LUM_R * r + LUM_G * g + LUM_B * b;
    let y = y0 + ks * y0 * (1 - y0) * (1 - y0);
    y += kh * y * y * (1 - y);
    y += c * y * (1 - y) * (2 * y - 1);
    const d = y - y0;
    r = y + (r + d - y) * sat; g = y + (g + d - y) * sat; b = y + (b + d - y) * sat;
    out[i] = Math.round(Math.min(1, Math.max(0, r)) * 255);
    out[i + 1] = Math.round(Math.min(1, Math.max(0, g)) * 255);
    out[i + 2] = Math.round(Math.min(1, Math.max(0, b)) * 255);
  };
}

/** Adjusts canvas pixels (RGBA) from `src` into `dst`. */
export function adjustPixels(src: Uint8ClampedArray, dst: Uint8ClampedArray, p: Adjust) {
  const f = makeAdjuster(p);
  for (let i = 0; i < src.length; i += 4) {
    f(src[i], src[i + 1], src[i + 2], dst, i);
    dst[i + 3] = src[i + 3];
  }
}

/** One pixel (0..255 each), for checking against the Python version. */
export function adjustPixel(rgb: [number, number, number], p: Adjust) {
  const out = [0, 0, 0];
  makeAdjuster(p)(rgb[0], rgb[1], rgb[2], out, 0);
  return out;
}

/** Only the sliders moved off 0, so an untouched panel sends nothing. */
export const moved = (p: Adjust): Adjust => Object.fromEntries(SLIDERS.filter((k) => p[k]).map((k) => [k, p[k]]));
