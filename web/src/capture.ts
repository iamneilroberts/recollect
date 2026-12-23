// Phone capture (#22): find a print's edges near the on-screen frame, check for glare, and straighten the photo.
// All of it runs in the browser on a small copy (edges, glare) or once per photo (straightening), so the upload is
// already a flat picture of the print and the homelab treats it like any other scan.

export type Pt = { x: number; y: number };
export type Quad = [Pt, Pt, Pt, Pt]; // top-left, top-right, bottom-right, bottom-left
export type Rect = { x: number; y: number; w: number; h: number };

/** Where the print should be, as a share of the frame. The print is searched for near these edges. */
export const GUIDE: Rect = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
const BAND_IN = 0.28;   // an edge is searched this far inside the guide (share of the guide's size)
const BAND_OUT = 0.09;  // and this far outside it
const MIN_EDGE = 10;    // weakest edge accepted (mean brightness step across it, 0..255)
const OUTER_SHARE = 0.6; // an edge further out at least this strong is preferred (a print's white border, not the picture inside it)

export function gray(d: Uint8ClampedArray, n: number): Float32Array {
  const g = new Float32Array(n);
  for (let i = 0; i < n; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  return g;
}

/** Brightness change across each pixel (Sobel, scaled to a step of 0..255). */
function gradients(g: Float32Array, w: number, h: number) {
  const gx = new Float32Array(w * h), gy = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      gx[i] = (g[i - w + 1] + 2 * g[i + 1] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - 1] - g[i + w - 1]) / 8;
      gy[i] = (g[i + w - 1] + 2 * g[i + w] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - w] - g[i - w + 1]) / 8;
    }
  return { gx, gy };
}

type Line = { a: Pt; b: Pt };

/** The strongest straight edge near one side of the guide. Each candidate joins a point on each end of the side; its
 * score is the mean brightness step across it. side: 0 top, 1 right, 2 bottom, 3 left. */
function bestEdge(gx: Float32Array, gy: Float32Array, w: number, h: number, r: Rect, side: number): Line | null {
  const horiz = side % 2 === 0;
  const len = horiz ? r.w : r.h, depth = horiz ? r.h : r.w;
  const base = side === 0 ? r.y : side === 1 ? r.x + r.w : side === 2 ? r.y + r.h : r.x;
  const inward = side === 0 || side === 3 ? 1 : -1;
  const lo = Math.round(-BAND_OUT * depth), hi = Math.round(BAND_IN * depth);
  const start = horiz ? r.x : r.y;
  const N = 48;
  const at = (o1: number, o2: number, t: number): Pt => {
    const along = start + len * t, off = base + inward * (o1 + (o2 - o1) * t);
    return horiz ? { x: along, y: off } : { x: off, y: along };
  };
  const score = (o1: number, o2: number) => {
    const p = at(o1, o2, 0), q = at(o1, o2, 1);
    const dx = q.x - p.x, dy = q.y - p.y, l = Math.hypot(dx, dy);
    const nx = -dy / l, ny = dx / l;
    let s = 0, k = 0;
    for (let j = 0; j < N; j++) {
      const t = 0.1 + (0.8 * j) / (N - 1);
      const x = Math.round(p.x + dx * t), y = Math.round(p.y + dy * t);
      if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
      s += Math.abs(gx[y * w + x] * nx + gy[y * w + x] * ny);
      k++;
    }
    return k > N / 2 ? s / k : -1;
  };
  // every second offset first, then the chosen line is refined to the pixel
  const scores: { o1: number; o2: number; s: number }[] = [];
  for (let o1 = lo; o1 <= hi; o1 += 2)
    for (let o2 = lo; o2 <= hi; o2 += 2) {
      const s = score(o1, o2);
      if (s >= 0) scores.push({ o1, o2, s });
    }
  if (!scores.length) return null;
  let best = scores[0];
  for (const c of scores) if (c.s > best.s) best = c;
  const sorted = scores.map((c) => c.s).sort((a, b) => a - b);
  if (best.s < MIN_EDGE || best.s < 2 * sorted[sorted.length >> 1]) return null;
  // step outward while a clearly separate edge further out is nearly as strong
  for (;;) {
    const mid = (best.o1 + best.o2) / 2;
    let next: typeof best | null = null;
    for (const c of scores) if ((c.o1 + c.o2) / 2 <= mid - 4 && c.s >= OUTER_SHARE * best.s && (!next || c.s > next.s)) next = c;
    if (!next) break;
    best = next;
  }
  const c0 = best;
  for (let o1 = c0.o1 - 1; o1 <= c0.o1 + 1; o1++)
    for (let o2 = c0.o2 - 1; o2 <= c0.o2 + 1; o2++) {
      const s = score(o1, o2);
      if (s > best.s) best = { o1, o2, s };
    }
  return { a: at(best.o1, best.o2, 0), b: at(best.o1, best.o2, 1) };
}

function meet(l: Line, m: Line): Pt | null {
  const d1x = l.b.x - l.a.x, d1y = l.b.y - l.a.y, d2x = m.b.x - m.a.x, d2y = m.b.y - m.a.y;
  const den = d1x * d2y - d1y * d2x;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((m.a.x - l.a.x) * d2y - (m.a.y - l.a.y) * d2x) / den;
  return { x: l.a.x + t * d1x, y: l.a.y + t * d1y };
}

const area = (q: Quad) => Math.abs(q.reduce((s, p, i) => s + p.x * q[(i + 1) % 4].y - q[(i + 1) % 4].x * p.y, 0)) / 2;

/** The print's corners in a small RGBA frame, or null when its four edges are not all clear. */
export function findQuad(d: Uint8ClampedArray, w: number, h: number, guide: Rect = GUIDE): Quad | null {
  const { gx, gy } = gradients(gray(d, w * h), w, h);
  const r = { x: guide.x * w, y: guide.y * h, w: guide.w * w, h: guide.h * h };
  const sides = [0, 1, 2, 3].map((s) => bestEdge(gx, gy, w, h, r, s));
  if (sides.some((s) => !s)) return null;
  const [t, rt, b, l] = sides as Line[];
  const q = [meet(t, l), meet(t, rt), meet(b, rt), meet(b, l)];
  if (q.some((p) => !p || p.x < -w * 0.05 || p.y < -h * 0.05 || p.x > w * 1.05 || p.y > h * 1.05)) return null;
  const quad = q as Quad;
  return area(quad) >= 0.3 * r.w * r.h ? quad : null;
}

/** Share of the guide's inner part that is blown-out white (glare on a glossy print). */
export function glareShare(d: Uint8ClampedArray, w: number, h: number, guide: Rect = GUIDE): number {
  const x0 = Math.round((guide.x + guide.w * 0.1) * w), x1 = Math.round((guide.x + guide.w * 0.9) * w);
  const y0 = Math.round((guide.y + guide.h * 0.1) * h), y1 = Math.round((guide.y + guide.h * 0.9) * h);
  let n = 0, hot = 0;
  for (let y = y0; y < y1; y += 2)
    for (let x = x0; x < x1; x += 2) {
      const i = (y * w + x) * 4;
      n++;
      if (d[i] >= 245 && d[i + 1] >= 245 && d[i + 2] >= 245) hot++;
    }
  return n ? hot / n : 0;
}

export function meanLevel(d: Uint8ClampedArray): number {
  let s = 0;
  for (let i = 0; i < d.length; i += 16) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  return s / (d.length / 16);
}

/** Maps the unit square onto q (Heckbert's square-to-quad): returns f(u, v) -> point. */
function squareToQuad([p0, p1, p2, p3]: Quad) {
  const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy1 = p1.y - p2.y, dy2 = p3.y - p2.y, dy3 = p0.y - p1.y + p2.y - p3.y;
  const den = dx1 * dy2 - dx2 * dy1 || 1e-9;
  const g = (dx3 * dy2 - dx2 * dy3) / den, hh = (dx1 * dy3 - dx3 * dy1) / den;
  const a = p1.x - p0.x + g * p1.x, b = p3.x - p0.x + hh * p3.x, c = p0.x;
  const d = p1.y - p0.y + g * p1.y, e = p3.y - p0.y + hh * p3.y, f = p0.y;
  return (u: number, v: number): Pt => {
    const z = g * u + hh * v + 1;
    return { x: (a * u + b * v + c) / z, y: (d * u + e * v + f) / z };
  };
}

/** Output size for a straightened quad: its longer opposite sides, capped. */
export function flatSize(q: Quad, cap = 4096): { w: number; h: number } {
  const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
  let w = Math.max(dist(q[0], q[1]), dist(q[3], q[2])), h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  const k = Math.min(1, cap / Math.max(w, h));
  w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
  return { w, h };
}

/** The quad cut out of src and made rectangular (bilinear), with an optional dark frame of pad pixels round it. */
export function straighten(src: ImageData, q: Quad, out: { w: number; h: number }, pad = 0, padLevel = 12): ImageData {
  const W = out.w + 2 * pad, H = out.h + 2 * pad;
  const dst = new ImageData(W, H);
  const o = dst.data, s = src.data, sw = src.width, sh = src.height;
  o.fill(padLevel);
  for (let i = 3; i < o.length; i += 4) o[i] = 255;
  const map = squareToQuad(q);
  for (let y = 0; y < out.h; y++) {
    const v = (y + 0.5) / out.h;
    for (let x = 0; x < out.w; x++) {
      const p = map((x + 0.5) / out.w, v);
      const fx = Math.min(Math.max(p.x - 0.5, 0), sw - 1.001), fy = Math.min(Math.max(p.y - 0.5, 0), sh - 1.001);
      const x0 = fx | 0, y0 = fy | 0, ax = fx - x0, ay = fy - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
      const k = ((y + pad) * W + x + pad) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const top = s[i00 + ch] + (s[i10 + ch] - s[i00 + ch]) * ax;
        const bot = s[i01 + ch] + (s[i11 + ch] - s[i01 + ch]) * ax;
        o[k + ch] = top + (bot - top) * ay;
      }
    }
  }
  return dst;
}
