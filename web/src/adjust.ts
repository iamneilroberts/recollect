// The "Adjust" sliders (brightness, contrast, warmth, color strength, shadows, highlights). The same math runs on the
// home computer for the saved copy: recollectd/src/recollectd/adjust.py. Change both together (the pytest there
// checks known pixel values computed with this file).

export const SLIDERS = ["brightness", "contrast", "warmth", "saturation", "shadows", "highlights"] as const;
export type Slider = (typeof SLIDERS)[number];
/** The photo editor (Adjust.tsx) has tint too; a restoration does not. */
export const EDIT_SLIDERS = ["brightness", "contrast", "saturation", "warmth", "tint", "shadows", "highlights"] as const;
export type EditSlider = (typeof EDIT_SLIDERS)[number];
/** Each slider runs from -100 to 100; 0 (or missing) leaves the picture alone. */
export type Adjust = Partial<Record<EditSlider, number>>;

const GAMMA = 2.2;
const WARM_R = 0.25, WARM_B = 0.25;  // warmth 100: red x1.25, blue x0.75 in linear light (a white balance shift)
const TINT = 1;                      // tint 100 (magenta): green x0.5; -100 (green): green x2, in linear light (one stop, like brightness)
const LUM_R = 0.2126, LUM_G = 0.7152, LUM_B = 0.0722;

/**
 * Builds the adjustment for one set of slider values; call it per pixel with 0..255 values.
 *
 * 1. Per channel, in linear light (sRGB values to the power 2.2): brightness multiplies by 2^(b/100) (one stop at most),
 *    warmth multiplies red by 1 + 0.25w and blue by 1 - 0.25w, tint multiplies green by 2^-t; clipped at white,
 *    back to 2.2 gamma. Done as a 256-entry table per channel.
 * 2. On the lightness Y (Rec. 709 weights), each curve keeps 0 and 1 fixed and never reverses (s, h, c are value/100):
 *    shadows    Y += s * k * Y(1-Y)^2   (k 1.5 lifting, 0.9 deepening)
 *    highlights Y += h * k * Y^2(1-Y)   (k 1.5 toning down, 0.9 brightening)
 *    contrast   Y += c * Y(1-Y)(2Y-1)
 *    The change in Y is added to all three channels, so colors keep their strength.
 * 3. Color strength scales each channel's distance from Y by 1 + sat/100 (-100: black and white, 100: double).
 * 4. Clipped to 0..1 and rounded to 0..255, written to out[i..i+2].
 */
export function makeAdjuster(p: Adjust) {
  const t = (k: EditSlider) => Math.max(-100, Math.min(100, p[k] ?? 0)) / 100;
  const ex = 2 ** t("brightness"), w = t("warmth");
  const gains = [ex * (1 + WARM_R * w), ex * 2 ** (-TINT * t("tint")), ex * (1 - WARM_B * w)];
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
export const moved = (p: Adjust): Adjust => Object.fromEntries(EDIT_SLIDERS.filter((k) => p[k]).map((k) => [k, p[k]]));

const clampS = (v: number) => Math.round(Math.max(-100, Math.min(100, v)));

/**
 * Auto-adjust: slider values (never pixels) that take out a color cast and set the levels, from RGBA pixels (a preview).
 * 1. Color: in linear light, the per-channel means of the midtones (gray world) and of the brightest 2% (white patch),
 *    combined as a geometric mean, give a gain per channel that makes both neutral. Those gains become brightness,
 *    warmth (red against blue) and tint (green against both), within the sliders' range.
 * 2. Levels: with that color, the lightness at the 0.5th and 99.5th percentiles: brightness puts the top near 0.96
 *    (at most a stop either way), shadows lift a dark middle, and a raised black point gets mild contrast.
 */
export function autoAdjust(px: ArrayLike<number>): Adjust {
  const lin = Array.from({ length: 256 }, (_, v) => (v / 255) ** GAMMA);
  const n = px.length / 4, step = Math.max(1, Math.floor(n / 40000));
  const mid = [0, 0, 0], ys: { y: number; i: number }[] = [];
  let m = 0;
  for (let k = 0; k < n; k += step) {
    const i = k * 4, r = px[i], g = px[i + 1], b = px[i + 2];
    if (Math.max(r, g, b) >= 250 || Math.max(r, g, b) <= 5) continue; // clipped: says nothing about the cast
    const y = LUM_R * lin[r] + LUM_G * lin[g] + LUM_B * lin[b];
    ys.push({ y, i });
    if (y > 0.02 && y < 0.8) { mid[0] += lin[r]; mid[1] += lin[g]; mid[2] += lin[b]; m++; }
  }
  if (ys.length < 50) return {};
  ys.sort((a, b) => a.y - b.y);
  const top = ys.slice(Math.floor(ys.length * 0.98)), hi = [0, 0, 0];
  for (const { i } of top) for (let c = 0; c < 3; c++) hi[c] += lin[px[i + c]];
  const avg = (v: number[]) => (v[0] + v[1] + v[2]) / 3;
  const gain = [0, 1, 2].map((c) => Math.sqrt((m ? avg(mid) / Math.max(mid[c], 1e-6) : 1) * (avg(hi) / Math.max(hi[c], 1e-6))));
  const ex = (gain[0] + gain[2]) / 2;
  const color: Adjust = {
    warmth: clampS(((gain[0] - gain[2]) / (WARM_R * (gain[0] + gain[2]))) * 100),
    tint: clampS((-Math.log2(gain[1] / ex) / TINT) * 100),
    brightness: clampS(Math.log2(ex) * 100),
  };
  // levels, measured on the color-corrected pixels
  const f = makeAdjuster(color), o = [0, 0, 0];
  const ls = ys.map(({ i }) => { f(px[i], px[i + 1], px[i + 2], o, 0); return (LUM_R * o[0] + LUM_G * o[1] + LUM_B * o[2]) / 255; }).sort((a, b) => a - b);
  const q = (p: number) => ls[Math.min(ls.length - 1, Math.floor(ls.length * p))];
  const top99 = Math.max(q(0.995), 0.05), median = q(0.5), black = q(0.005);
  const lift = Math.max(-1, Math.min(1, Math.log2((0.96 / top99) ** GAMMA)));   // stops
  const b = clampS((color.brightness ?? 0) + lift * 100);
  const after = (v: number) => Math.min(1, v * 2 ** ((b - (color.brightness ?? 0)) / 100 / GAMMA));
  return moved({
    ...color, brightness: b,
    shadows: clampS(Math.max(0, (0.4 - after(median)) * 120)),
    contrast: clampS(Math.min(25, Math.max(0, after(black) - 0.02) * 250)),
  });
}
