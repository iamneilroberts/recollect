import { useCallback, useEffect, useState } from "react";
import { api, day, fieldName, imgUrl, plural, showValue, type Fix, type ImgInfo } from "./api";

type Run = { id: string; started_at: number; checked: number; fixes: number; reverted: number; to_check: number };
type Backfill = { window: string | null; last: Run | null; runs: Run[] };

const line = (f: Fix) => `${fieldName(f.field)}: ${showValue(f.old_value)} → ${showValue(f.new_value)}`;

/** Review → Overnight check: what the homelab fixed by itself, with Undo. */
export function Overnight() {
  const [b, setB] = useState<Backfill | null>(null);
  const [fixes, setFixes] = useState<Fix[]>([]);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<Backfill>("GET", "/api/backfill");
      setB(r);
      setFixes(r.last ? (await api<{ fixes: Fix[] }>("GET", `/api/backfill/fixes?run=${encodeURIComponent(r.last.id)}`)).fixes : []);
      setError("");
    } catch (e) {
      setError(`Could not load the overnight check (${(e as Error).message})`);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function undo(body: object, ask?: string) {
    if (ask && !confirm(ask)) return;
    try {
      const r = await api<{ reverted: number }>("POST", "/api/backfill/revert", body);
      setNote(`Undid ${plural(r.reverted, "fix", "fixes")}.`);
      await load();
    } catch (e) {
      setError(`Could not undo (${(e as Error).message})`);
    }
  }

  const byPhoto = new Map<string, Fix[]>();
  for (const f of fixes) byPhoto.set(f.photo_id, [...(byPhoto.get(f.photo_id) ?? []), f]);
  const last = b?.last;
  const earlier = (b?.runs ?? []).filter((r) => r.id !== last?.id);

  return (
    <main className="page">
      <p><a href="#/review">← Review</a></p>
      <h2>Overnight check</h2>
      <p className="hint">{b?.window ? `Each night between ${b.window} the homelab looks for things it can fill in or correct. Every fix can be undone.` : "The homelab can look over your photos each night and fix what it is sure of."}</p>
      {error && <p className="error">{error}</p>}
      {note && <p className="note">{note}</p>}
      {b && !b.window && b.runs.length === 0 && <p className="empty">Not switched on.</p>}
      {last && (
        <div className="card">
          <p><strong>Last night:</strong> checked {plural(last.checked, "photo")}, fixed {plural(last.fixes, "thing")}{last.to_check > 0 && `, ${last.to_check} to check`}</p>
          {last.to_check > 0 && <p><a href="#/review/changes">Changes to check →</a></p>}
          {last.fixes > 0 && <button className="big danger" onClick={() => undo({ run_id: last.id }, "Undo everything fixed on this night?")}>Undo all of this night</button>}
        </div>
      )}
      {last && fixes.length === 0 && last.fixes > 0 && <p className="empty">Loading…</p>}
      {[...byPhoto].map(([pid, fs]) => (
        <div key={pid} className="card">
          <div className="row">
            <a href={`#/photo/${pid}`} aria-label="Open photo"><Thumb p={fs[0].photo} /></a>
            <button className="big" onClick={() => undo({ photo_ids: [pid] })}>Undo for this photo</button>
          </div>
          {fs.map((f) => (
            <p key={f.id}>{line(f)}{f.evidence.length > 0 && <span className="sub"> {f.evidence.join(" · ")}</span>}</p>
          ))}
        </div>
      ))}
      {earlier.length > 0 && <h4>Earlier nights</h4>}
      {earlier.map((r) => (
        <div key={r.id} className="card">
          <p><strong>{day(r.started_at)}</strong>: checked {plural(r.checked, "photo")}, fixed {plural(r.fixes, "thing")}{r.reverted > 0 && `, ${r.reverted} undone`}</p>
          {r.fixes > 0 && <button className="big" onClick={() => undo({ run_id: r.id }, `Undo everything fixed on ${day(r.started_at)}?`)}>Undo this night</button>}
        </div>
      ))}
    </main>
  );
}

const Thumb = ({ p }: { p: ImgInfo }) => (
  <span className="cthumb"><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" /></span>
);

/** On the photo page: a small line that opens to show what was fixed overnight. */
export function FixedOvernight({ id, fixes, onDone }: { id: string; fixes: Fix[]; onDone: () => void | Promise<void> }) {
  const [error, setError] = useState("");
  async function undo() {
    try {
      await api("POST", "/api/backfill/revert", { photo_ids: [id] });
      await onDone();
    } catch (e) {
      setError(`Could not undo (${(e as Error).message})`);
    }
  }
  return (
    <details className="card">
      <summary>Fixed overnight: {[...new Set(fixes.map((f) => fieldName(f.field)))].join(", ")}</summary>
      {fixes.map((f) => (
        <p key={f.id}>{line(f)}{f.evidence.length > 0 && <span className="sub"> {f.evidence.join(" · ")}</span>}</p>
      ))}
      <button className="big" onClick={undo}>Undo</button>
      {error && <p className="error">{error}</p>}
    </details>
  );
}

type Suggestion = { photo: ImgInfo; from: ImgInfo; field: "place" | "event"; value: unknown; label: string; current: string | null; score: number };

/** Review → Look-alike photos: a photo that looks like the same spot as one that already has a place or event. */
export function Scenes() {
  const [list, setList] = useState<Suggestion[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<{ suggestions: Suggestion[] }>("GET", "/api/scenes").then((r) => setList(r.suggestions)).catch((e) => setError(`Could not load the list (${e.message})`));
  }, []);

  async function answer(s: Suggestion, what: "accept" | "dismiss") {
    try {
      await api("POST", `/api/scenes/${what}`, { photo_id: s.photo.id, from_id: s.from.id, field: s.field });
      setList((l) => l && l.filter((x) => x !== s));
    } catch (e) {
      setError(`Could not save that (${(e as Error).message})`);
    }
  }

  return (
    <main className="page">
      <p><a href="#/review">← Review</a></p>
      <h2>Look-alike photos</h2>
      {error && <p className="error">{error}</p>}
      {list && list.length === 0 && <p className="empty">No look-alike photos to check.</p>}
      {list?.map((s) => (
        <div key={`${s.photo.id}|${s.from.id}|${s.field}`} className="card">
          <div className="row">
            <a href={`#/photo/${s.photo.id}`} aria-label="Open this photo"><Thumb p={s.photo} /></a>
            <a href={`#/photo/${s.from.id}`} aria-label="Open the photo it looks like"><Thumb p={s.from} /></a>
          </div>
          <p>These look like the same spot.</p>
          <p>Use {fieldName(s.field).toLowerCase()} “{s.label}” for this one too?</p>
          {s.current != null && <p className="sub">Now: {s.current}</p>}
          <div className="row">
            <button className="big primary" onClick={() => answer(s, "accept")}>Yes</button>
            <button className="big" onClick={() => answer(s, "dismiss")}>No</button>
          </div>
        </div>
      ))}
    </main>
  );
}
