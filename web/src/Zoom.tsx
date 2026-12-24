import { useRef, useState } from "react";

/**
 * Pinch-zoom and pan for a box centred in a viewport (the photo stage). Two fingers pinch, one finger pans while
 * zoomed, a double tap toggles 1x / 2x; zoom stays within 1x-4x and the box never leaves the viewport edges.
 * Pointer Events on the viewport (spread `handlers` on it); the box gets the `style` that `bind` returns.
 * `onTap` (optional) runs for a single tap: once the double-tap window passes, and never after a pan, pinch or swipe.
 */
type V = { z: number; x: number; y: number }; // scale, and the box centre's offset from the viewport centre (px)
const MAX = 4;

export function useZoom(onTap?: () => void) {
  const [v, setState] = useState<V>({ z: 1, x: 0, y: 0 });
  const cur = useRef(v);
  const dims = useRef({ vw: 0, vh: 0, cw: 0, ch: 0 }); // viewport and unzoomed box size
  const pts = useRef(new Map<number, { x: number; y: number }>());
  const start = useRef<{ v: V; d: number; mx: number; my: number } | null>(null);
  const moved = useRef(false);
  const tap = useRef<{ t: number; x: number; y: number } | null>(null);
  const down = useRef({ x: 0, y: 0 });
  const single = useRef(0);
  const tapCb = useRef(onTap);
  tapCb.current = onTap;

  const clamp = (n: V): V => {
    const { vw, vh, cw, ch } = dims.current;
    const z = Math.min(Math.max(n.z, 1), MAX);
    const mx = Math.max(0, (z * cw - vw) / 2), my = Math.max(0, (z * ch - vh) / 2);
    return { z, x: Math.min(Math.max(n.x, -mx), mx), y: Math.min(Math.max(n.y, -my), my) };
  };
  const set = (n: V) => { cur.current = clamp(n); setState(cur.current); };
  // a client point, relative to the viewport centre
  const rel = (el: Element, x: number, y: number) => {
    const r = el.getBoundingClientRect();
    return [x - r.left - r.width / 2, y - r.top - r.height / 2];
  };
  /** Zoom to z so the box point under p (from the `from` view) lands under q. */
  const zoomFrom = (from: V, z: number, p: number[], q: number[] = p) => {
    const [px, py] = p, [qx, qy] = q;
    const k = Math.min(Math.max(z, 1), MAX) / from.z;
    set({ z: from.z * k, x: qx - (px - from.x) * k, y: qy - (py - from.y) * k });
  };
  const two = () => {
    const [a, b] = [...pts.current.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  };
  const restart = () => {
    const p = [...pts.current.values()];
    start.current = p.length >= 2 ? { v: cur.current, ...two() } : p.length === 1 ? { v: cur.current, d: 0, mx: p[0].x, my: p[0].y } : null;
  };

  const handlers = {
    onPointerDown: (e: React.PointerEvent) => {
      if (pts.current.size === 0) { moved.current = false; down.current = { x: e.clientX, y: e.clientY }; }
      pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.current.size >= 2) moved.current = true; // a pinch: no tap, no click
      restart();
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (!pts.current.has(e.pointerId) || !start.current) return;
      pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const s = start.current;
      if (pts.current.size >= 2) {
        const t = two();
        zoomFrom(s.v, (s.v.z * t.d) / s.d, rel(e.currentTarget, s.mx, s.my), rel(e.currentTarget, t.mx, t.my));
      } else if (s.v.z > 1) {
        const dx = e.clientX - s.mx, dy = e.clientY - s.my;
        if (!moved.current && Math.abs(dx) + Math.abs(dy) < 6) return;
        if (!moved.current) e.currentTarget.setPointerCapture(e.pointerId); // a pan: keep it even off the stage
        moved.current = true;
        set({ ...s.v, x: s.v.x + dx, y: s.v.y + dy });
      }
    },
    onPointerUp: (e: React.PointerEvent) => end(e),
    onPointerCancel: (e: React.PointerEvent) => end(e),
    // a pan or pinch is not a tap on the face box or the photo under it
    onClickCapture: (e: React.MouseEvent) => { if (moved.current) { e.stopPropagation(); e.preventDefault(); } },
  };
  const end = (e: React.PointerEvent) => {
    if (!pts.current.delete(e.pointerId)) return;
    restart();
    if (pts.current.size || e.type !== "pointerup" || e.pointerType !== "touch" || moved.current) return;
    if (Math.hypot(e.clientX - down.current.x, e.clientY - down.current.y) > 12) return; // a swipe
    const last = tap.current;
    tap.current = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    clearTimeout(single.current);
    if (last && e.timeStamp - last.t < 300 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 30) {
      tap.current = null;
      if (cur.current.z > 1) reset();
      else zoomFrom(cur.current, 2, rel(e.currentTarget, e.clientX, e.clientY));
    } else if (tapCb.current && !(e.target as Element).closest("button")) single.current = setTimeout(() => tapCb.current?.(), 300);
  };
  const reset = () => set({ z: 1, x: 0, y: 0 });
  /** Keys: zoom by k about the viewport centre. */
  const zoomBy = (k: number) => zoomFrom(cur.current, cur.current.z * k, [0, 0]);

  /** Call while rendering with the viewport size and the unzoomed box size; returns the box style. */
  const bind = (vw: number, vh: number, cw: number, ch: number) => {
    dims.current = { vw, vh, cw, ch };
    const c = clamp(v); // the box can change size (a rotate, the window): stay inside the edges
    // the visible part of the box, 0..1 of its size, for the mini-map
    const view = {
      l: Math.max(0, 0.5 - (vw / 2 + c.x) / (c.z * cw)), t: Math.max(0, 0.5 - (vh / 2 + c.y) / (c.z * ch)),
      w: Math.min(1, vw / (c.z * cw)), h: Math.min(1, vh / (c.z * ch)),
    };
    return { z: c.z, view, style: { transform: `translate(${c.x}px, ${c.y}px) scale(${c.z})`, "--z": c.z } as React.CSSProperties };
  };
  /** Move the view so the box point (0..1 of its size) is at the viewport centre. */
  const centreOn = (u: number, w: number) => {
    const { cw, ch } = dims.current, c = cur.current;
    set({ ...c, x: (0.5 - u) * c.z * cw, y: (0.5 - w) * c.z * ch });
  };

  return { handlers, bind, reset, centreOn, zoomBy, zoomed: v.z > 1 };
}

/** The zoom level while zoomed; a tap goes back to fit. */
export function ZoomPill({ z, onReset }: { z: number; onReset: () => void }) {
  if (z <= 1) return null;
  return <button className="zpill" onClick={onReset} aria-label={`Zoomed to ${Math.round(z * 100)}%. Tap to fit the photo`}>{Math.round(z * 100)}%</button>;
}

/** A small copy of the photo with a frame on the visible part; dragging the frame (or tapping elsewhere) pans. */
export function MiniMap({ w, h, view, centreOn, children }: {
  w: number; h: number; view: { l: number; t: number; w: number; h: number }; centreOn: (u: number, v: number) => void; children: React.ReactNode;
}) {
  const grab = useRef<{ dx: number; dy: number } | null>(null);
  const at = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };
  const stop = (e: React.SyntheticEvent) => e.stopPropagation(); // not a pan or a swipe on the stage under it
  return (
    <div
      className="minimap" style={{ width: w, height: h }} aria-hidden="true"
      onPointerDown={(e) => {
        stop(e);
        e.currentTarget.setPointerCapture(e.pointerId);
        const [u, v] = at(e);
        const inFrame = u >= view.l && u <= view.l + view.w && v >= view.t && v <= view.t + view.h;
        const cu = view.l + view.w / 2, cv = view.t + view.h / 2;
        grab.current = inFrame ? { dx: cu - u, dy: cv - v } : { dx: 0, dy: 0 };
        if (!inFrame) centreOn(u, v);
      }}
      onPointerMove={(e) => {
        stop(e);
        if (!grab.current) return;
        const [u, v] = at(e);
        centreOn(u + grab.current.dx, v + grab.current.dy);
      }}
      onPointerUp={(e) => { stop(e); grab.current = null; }}
      onPointerCancel={(e) => { stop(e); grab.current = null; }}
      onTouchStart={stop} onTouchEnd={stop}
    >
      {children}
      <span className="mframe" style={{ left: `${view.l * 100}%`, top: `${view.t * 100}%`, width: `${view.w * 100}%`, height: `${view.h * 100}%` }} />
    </div>
  );
}
