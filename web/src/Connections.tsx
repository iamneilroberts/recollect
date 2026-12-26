// Connections: who appears with whom. Wide screens get the constellation (everyone who shares a photo, pulled together
// by how often they do); phones, and ?p= anywhere, get one person in the middle with the people they appear with around them.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, imgUrl, setPhotoList, type Crop, type ImgInfo, type ListMeta } from "./api";
import { FaceCrop } from "./Faces";
import { PeopleViews } from "./PeopleViews";
import { RecordTabs } from "./Records";
import { Blur } from "./Sensitive";
import "./connections.css";

type Node = { id: string; name: string; n: number; cover: Crop | null };
type Pair = { a: string; b: string; n: number };
type Data = { people: Node[]; pairs: Pair[] };

// whether the open pair sheet was opened from this page (so closing it can go Back instead of adding a history entry)
let sheetHere = false;
const go = (q: { p?: string | null; pair?: string | null }, replace = false) => {
  const s = new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => !!e[1])).toString();
  const to = "#/connections" + (s ? `?${s}` : "");
  if (replace) location.replace(to);
  else location.hash = to;
  sheetHere = !!q.pair;
};
const closeSheet = (p: string | null) => {
  if (sheetHere) { sheetHere = false; history.back(); } else go({ p }, true);
};
const face = (p: Node, className: string) => (p.cover ? <FaceCrop crop={p.cover} className={className} /> : <span className={"facecrop " + className} />);
const photos = (n: number) => `${n} photo${n === 1 ? "" : "s"}`;

function useNarrow() {
  const mq = useMemo(() => window.matchMedia("(max-width: 699px)"), []);
  const [narrow, setNarrow] = useState(mq.matches);
  useEffect(() => {
    const f = () => setNarrow(mq.matches);
    mq.addEventListener("change", f);
    return () => mq.removeEventListener("change", f);
  }, [mq]);
  return narrow;
}

export function Connections({ query }: { query: string }) {
  const q = new URLSearchParams(query);
  const [d, setD] = useState<Data | null>(null);
  const [mine, setMine] = useState<string | null>(null);
  const [error, setError] = useState("");
  const narrow = useNarrow();
  useEffect(() => {
    api<Data>("GET", "/api/connections").then(setD).catch((e) => setError(`Could not load connections (${e.message})`));
    api<{ person_id?: string | null }>("GET", "/api/users/me").then((m) => setMine(m.person_id ?? null)).catch(() => {});
  }, []);
  const byId = useMemo(() => new Map(d?.people.map((p) => [p.id, p]) ?? []), [d]);
  // the signed-in member's own person, else whoever is in the most photos; either way someone who shares a photo
  const paired = useMemo(() => new Set(d?.pairs.flatMap((x) => [x.a, x.b]) ?? []), [d]);
  const start = mine && paired.has(mine) ? mine : d?.people.find((x) => paired.has(x.id))?.id ?? null;
  const p = q.get("p");
  const focus = p && byId.has(p) ? p : narrow ? start : null;
  const [pa, pb] = (q.get("pair") ?? "").split(".").map((x) => byId.get(x));
  const shared = pa && pb ? d!.pairs.find((x) => (x.a === pa.id && x.b === pb.id) || (x.a === pb.id && x.b === pa.id))?.n ?? 0 : 0; // 0 for a pair that isn't one

  return (
    <main className="page connections">
      <RecordTabs cur="people" />
      <h2>People</h2>
      <PeopleViews cur="connections" />
      {error && <p className="error">{error}</p>}
      {!d ? !error && <p className="empty">Loading…</p>
        : !d.pairs.length ? <p className="empty">No one appears together yet — name faces in group photos to see connections.</p>
        : focus ? <Focus key={focus} d={d} byId={byId} id={focus} narrow={narrow} start={start} />
        : <Constellation d={d} onFocus={() => go({ p: start })} />}
      {pa && pb && shared > 0 && <PairSheet a={pa} b={pb} n={shared} centreOn={focus ? [focus === pa.id ? pb : pa] : [pa, pb]} onClose={() => closeSheet(p)} />}
    </main>
  );
}

// ---- focus: one person in the middle ----

const ringAt = (i: number, k: number) => {
  const t = -Math.PI / 2 + (2 * Math.PI * i) / k;
  return [50 + 38 * Math.cos(t), 50 + 38 * Math.sin(t)];
};

function Focus({ d, byId, id, narrow, start }: { d: Data; byId: Map<string, Node>; id: string; narrow: boolean; start: string | null }) {
  const [more, setMore] = useState(false);
  const me = byId.get(id)!;
  const ring = d.pairs.filter((x) => x.a === id || x.b === id).map((x) => ({ p: byId.get(x.a === id ? x.b : x.a)!, n: x.n }))
    .sort((a, b) => b.n - a.n || a.p.name.localeCompare(b.p.name));
  const shown = ring.slice(0, 12), rest = ring.slice(12);
  const max = ring[0]?.n ?? 1;
  const open = (o: string) => go({ p: id, pair: `${id}.${o}` });
  return (
    <>
      {/* the way back up: to everyone on a big screen; on a phone (no whole-family view) to the first person shown */}
      {!narrow ? <a className="cn-up" href="#/connections">← Whole family</a>
        : id !== start && start && <a className="cn-up" href="#/connections">← Back to {byId.get(start)?.name}</a>}
      <div className="cn-bar">
        <PersonPicker people={d.people} onPick={(x) => go({ p: x })} />
      </div>
      <div className="cn-ring">
        <svg viewBox="0 0 100 100" aria-hidden="true">
          {shown.map((r, i) => { const [x, y] = ringAt(i, shown.length); return <line key={r.p.id} x1={50} y1={50} x2={x} y2={y} strokeWidth={0.3 + (1.7 * r.n) / max} />; })}
        </svg>
        <a className="cn-centre" href={`#/people/${id}`}>
          {face(me, "cn-face")}
          <strong>{me.name}</strong>
        </a>
        {shown.map((r, i) => {
          const [x, y] = ringAt(i, shown.length);
          return (
            <button key={r.p.id} className="cn-mate" style={{ left: `${x}%`, top: `${y}%` }} onClick={() => open(r.p.id)} title={`${me.name} & ${r.p.name}: ${photos(r.n)} together`}>
              {face(r.p, "cn-face")}
              <b className="cn-n">{r.n}</b>
              <span>{r.p.name}</span>
            </button>
          );
        })}
      </div>
      {ring.length === 0 && <p className="empty">{me.name} isn't named in a photo with anyone else yet.</p>}
      {rest.length > 0 && (
        <div className="chips cn-rest">
          {more ? rest.map((r) => <button key={r.p.id} className="chip" onClick={() => open(r.p.id)}>{r.p.name} · {r.n}</button>)
            : <button className="chip" onClick={() => setMore(true)}>+{rest.length} more</button>}
        </div>
      )}
    </>
  );
}

function PersonPicker({ people, onPick }: { people: Node[]; onPick: (id: string) => void }) {
  const [q, setQ] = useState("");
  const t = q.trim().toLowerCase();
  const hits = t ? people.filter((p) => p.name.toLowerCase().includes(t)).slice(0, 6) : [];
  const pick = (id: string) => { onPick(id); setQ(""); };
  return (
    <div className="cn-pick">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Who's in the middle? Type a name" aria-label="Who's in the middle"
        onKeyDown={(e) => { if (e.key === "Enter" && hits[0]) pick(hits[0].id); }} />
      {hits.length > 0 && <div className="chips">{hits.map((p) => <button key={p.id} type="button" className="chip" onClick={() => pick(p.id)}>{p.name}</button>)}</div>}
    </div>
  );
}

// ---- the photos two people share ----

function PairSheet({ a, b, n, centreOn, onClose }: { a: Node; b: Node; n: number; centreOn: Node[]; onClose: () => void }) {
  const [list, setList] = useState<(ImgInfo & ListMeta)[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<{ photos: (ImgInfo & ListMeta)[] }>("GET", `/api/connections/photos?a=${encodeURIComponent(a.id)}&b=${encodeURIComponent(b.id)}`)
      .then((r) => setList(r.photos)).catch((e) => setError(`Could not load photos (${e.message})`));
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    addEventListener("keydown", esc);
    return () => removeEventListener("keydown", esc);
  }, [a.id, b.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet cn-sheet" role="dialog" aria-label={`${a.name} and ${b.name}`} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <div><h3>{a.name} & {b.name} — {photos(list?.length ?? n)} together</h3></div>
          <button className="linkish" onClick={onClose}>Close</button>
        </div>
        {error && <p className="error">{error}</p>}
        {!list && !error && <p className="quiet">Loading…</p>}
        <div className="grid cn-grid">
          {list?.map((p) => (
            <a key={p.id} className="cell" href={`#/photo/${p.id}`} onClick={() => setPhotoList(list.map((x) => x.id))}>
              <Blur on={p.sensitive}><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" /></Blur>
            </a>
          ))}
        </div>
        <div className="row">
          {centreOn.map((x) => <button key={x.id} className="big" onClick={() => go({ p: x.id }, true)}>Center on {x.name}</button>)}
        </div>
      </div>
    </div>
  );
}

// ---- the constellation ----

/** A small force layout: everyone pushes apart, people who share photos pull together (harder the more they share),
 *  a light pull to the middle (harder up and down, so the family spreads out sideways like a screen), and no two people's face-and-name boxes overlap. Starts on a spiral in the API's order and
 *  has no randomness, so it is the same each visit. */
function layout(people: Node[], pairs: Pair[]) {
  const N = people.length, at = new Map(people.map((p, i) => [p.id, i]));
  const maxP = Math.max(...people.map((p) => p.n)), maxE = Math.max(...pairs.map((e) => e.n));
  const r = people.map((p) => 18 + 22 * Math.sqrt(p.n / maxP));
  const bw = people.map((p, i) => Math.max(2 * r[i], 7.5 * p.name.length + 10) / 2), bh = r.map((v) => v + 10); // half-sizes: face with its name under it
  const x = people.map((_, i) => 60 * Math.sqrt(i + 1) * Math.cos(i * 2.4)), y = people.map((_, i) => 60 * Math.sqrt(i + 1) * Math.sin(i * 2.4));
  const es = pairs.map((e) => [at.get(e.a)!, at.get(e.b)!, Math.sqrt(e.n / maxE)] as const);
  const TICKS = 400;
  for (let t = 0; t < TICKS; t++) {
    const fx = new Array<number>(N).fill(0), fy = new Array<number>(N).fill(0);
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
      const dx = x[j] - x[i], dy = y[j] - y[i], dd = Math.max(Math.hypot(dx, dy), 1);
      const f = 350 / dd; // everyone pushes apart
      fx[i] -= (dx / dd) * f; fy[i] -= (dy / dd) * f; fx[j] += (dx / dd) * f; fy[j] += (dy / dd) * f;
      const ox = bw[i] + bw[j] + 8 - Math.abs(dx), oy = bh[i] + bh[j] + 6 - Math.abs(dy); // the two boxes overlap by this much
      if (ox > 0 && oy > 0) { // shove them apart along the shorter way out
        if (ox * 0.6 < oy) { const s = (dx >= 0 ? 1 : -1) * ox * 0.5; fx[i] -= s; fx[j] += s; }
        else { const s = (dy >= 0 ? 1 : -1) * oy * 0.5; fy[i] -= s; fy[j] += s; }
      }
    }
    for (const [i, j, w] of es) {
      const dx = x[j] - x[i], dy = y[j] - y[i], dd = Math.max(Math.hypot(dx, dy), 1);
      const f = (dd - (r[i] + r[j] + 50)) * 0.06 * (0.3 + w);
      fx[i] += (dx / dd) * f; fy[i] += (dy / dd) * f; fx[j] -= (dx / dd) * f; fy[j] -= (dy / dd) * f;
    }
    const step = 0.5 * (1 - t / TICKS) + 0.05;
    for (let i = 0; i < N; i++) {
      x[i] += Math.max(-30, Math.min(30, (fx[i] - x[i] * 0.03) * step));
      y[i] += Math.max(-30, Math.min(30, (fy[i] - y[i] * 0.08) * step));
    }
  }
  for (let t = 0; t < 200; t++) { // then pull apart any boxes still overlapping, directly, until none do
    let any = false;
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
      const dx = x[j] - x[i], dy = y[j] - y[i];
      const ox = bw[i] + bw[j] + 8 - Math.abs(dx), oy = bh[i] + bh[j] + 6 - Math.abs(dy);
      if (ox <= 0 || oy <= 0) continue;
      any = true;
      if (ox * 0.6 < oy) { const s = (dx >= 0 ? 1 : -1) * (ox / 2 + 0.5); x[i] -= s; x[j] += s; }
      else { const s = (dy >= 0 ? 1 : -1) * (oy / 2 + 0.5); y[i] -= s; y[j] += s; }
    }
    if (!any) break;
  }
  return { x, y, r, at };
}

function Constellation({ d, onFocus }: { d: Data; onFocus: () => void }) {
  const [min, setMin] = useState(1);
  const [hover, setHover] = useState<string | null>(null);
  const people = useMemo(() => d.people.filter((p) => d.pairs.some((e) => e.a === p.id || e.b === p.id)), [d]);
  const L = useMemo(() => layout(people, d.pairs), [people, d.pairs]);
  const maxE = Math.max(...d.pairs.map((e) => e.n)), top = Math.min(10, maxE);
  const edges = d.pairs.filter((e) => e.n >= min);
  const linked = new Set(edges.flatMap((e) => [e.a, e.b]));
  const near = hover ? new Set(edges.filter((e) => e.a === hover || e.b === hover).flatMap((e) => [e.a, e.b])) : null;
  const named = useMemo(() => new Set([...people].sort((a, b) => b.n - a.n).slice(0, 12).map((p) => p.id)), [people]);

  // pan (drag), zoom (wheel or pinch); a drag of more than a few pixels is not a click
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ k: 1, tx: 0, ty: 0 });
  const fitK = useRef(1); // zoom never goes below the fitted view (or 0.2, if that is smaller)
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const moved = useRef(0);
  const zoomAt = (px: number, py: number, f: number) => setView((v) => {
    const k = Math.min(4, Math.max(Math.min(0.2, fitK.current), v.k * f));
    return { k, tx: px - ((px - v.tx) * k) / v.k, ty: py - ((py - v.ty) * k) / v.k };
  });
  useLayoutEffect(() => {
    const el = box.current!, w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    const lo = (a: number[]) => Math.min(...a.map((v, i) => v - L.r[i])) - 20, hi = (a: number[]) => Math.max(...a.map((v, i) => v + L.r[i])) + 40;
    const [x0, x1, y0, y1] = [lo(L.x), hi(L.x), lo(L.y), hi(L.y)];
    const k = Math.min(w / (x1 - x0), h / (y1 - y0), 1.5);
    fitK.current = k;
    setView({ k, tx: w / 2 - ((x0 + x1) / 2) * k, ty: h / 2 - ((y0 + y1) / 2) * k });
  }, [L]);
  useEffect(() => {
    const el = box.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const b = el.getBoundingClientRect();
      zoomAt(e.clientX - b.left, e.clientY - b.top, Math.exp(-e.deltaY * 0.002));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  const down = (e: React.PointerEvent) => {
    if (!ptrs.current.size) moved.current = 0;
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const move = (e: React.PointerEvent) => {
    const P = ptrs.current, prev = P.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    const other = [...P].find(([id]) => id !== e.pointerId)?.[1];
    if (other) {
      const b = box.current!.getBoundingClientRect();
      const f = Math.hypot(cur.x - other.x, cur.y - other.y) / Math.max(Math.hypot(prev.x - other.x, prev.y - other.y), 1);
      zoomAt((cur.x + other.x) / 2 - b.left, (cur.y + other.y) / 2 - b.top, f);
      moved.current += 10;
    } else {
      setView((v) => ({ ...v, tx: v.tx + cur.x - prev.x, ty: v.ty + cur.y - prev.y }));
      moved.current += Math.abs(cur.x - prev.x) + Math.abs(cur.y - prev.y);
    }
    if (moved.current > 5 && !box.current!.hasPointerCapture(e.pointerId)) box.current!.setPointerCapture(e.pointerId);
    P.set(e.pointerId, cur);
  };
  const up = (e: React.PointerEvent) => {
    ptrs.current.delete(e.pointerId);
    if (!ptrs.current.size) setTimeout(() => { moved.current = 0; }); // after this gesture's click
  };
  // a click from the keyboard (detail 0) always counts; a pointer click doesn't when it ended a drag
  const click = (f: () => void) => (e: React.MouseEvent) => { if (e.detail === 0 || moved.current <= 5) f(); };

  return (
    <>
      <div className="cn-bar">
        <label className="cn-min">Minimum shared photos
          <input type="range" min={1} max={top} value={min} onChange={(e) => setMin(Number(e.target.value))} disabled={top < 2} />
          <b>{min}</b>
        </label>
        <button className="big" onClick={onFocus}>Focus on…</button>
      </div>
      {!edges.length && <p className="quiet">No one shares {min}+ photos — lower the slider.</p>}
      <p className="hint">Drag to move, scroll or pinch to zoom. Tap a line to see the photos two people share; tap a face to put them in the middle.</p>
      <div className="cn-sky" ref={box} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <div className="cn-world" style={{ transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.k})`, "--k": view.k } as React.CSSProperties}>
          <svg className="cn-edges" width="1" height="1">
            {edges.map((e) => {
              const i = L.at.get(e.a)!, j = L.at.get(e.b)!;
              const on = !hover || e.a === hover || e.b === hover;
              const pa = people[i], pb = people[j];
              return (
                <g key={`${e.a}.${e.b}`} className={on ? (hover ? "hi" : "") : "dim"} onClick={click(() => go({ pair: `${e.a}.${e.b}` }))}>
                  <title>{`${pa.name} & ${pb.name}: ${photos(e.n)} together`}</title>
                  <line className="hit" x1={L.x[i]} y1={L.y[i]} x2={L.x[j]} y2={L.y[j]} />
                  <line x1={L.x[i]} y1={L.y[i]} x2={L.x[j]} y2={L.y[j]} strokeWidth={1.5 + 6 * Math.sqrt(e.n / maxE)} />
                </g>
              );
            })}
          </svg>
          {people.map((p, i) => linked.has(p.id) && (
            <button key={p.id} className={"cn-node" + (near && !near.has(p.id) ? " dim" : "") + (view.k < 0.8 && !named.has(p.id) && !near?.has(p.id) ? " nl" : "")}
              style={{ left: L.x[i] - L.r[i], top: L.y[i] - L.r[i], width: 2 * L.r[i], height: 2 * L.r[i] }}
              onMouseEnter={() => setHover(p.id)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(p.id)} onBlur={() => setHover(null)}
              onClick={click(() => go({ p: p.id }))} title={`${p.name}: ${photos(p.n)}`}>
              {face(p, "cn-face")}
              <span>{p.name}</span>
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
