import { useEffect, useRef, useState } from "react";
import { api, imgUrl, plural, recheck, type ImgInfo } from "./api";
import { AlbumBar } from "./Albums";
import { BulkSheet } from "./Bulk";
import { useKeys } from "./keys";
import { Blur } from "./Sensitive";
import { ZipButton } from "./Zip";

/** Pick a batch and move the given photos into it. A back always moves with its front (the server does that). */
export function MoveBar({ ids, exclude, onDone }: { ids: string[]; exclude?: string; onDone: (note: string) => void }) {
  const [batches, setBatches] = useState<{ id: string; title: string }[]>([]);
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ batches: { id: string; title: string }[] }>("GET", "/api/batches")
      .then((r) => setBatches(r.batches.filter((b) => b.id !== exclude)))
      .catch((e) => setError(`Could not load batches (${e.message})`));
  }, [exclude]);

  async function move() {
    setBusy(true);
    setError("");
    try {
      const r = await api<{ moved: number }>("POST", `/api/batches/${to}/photos`, { photo_ids: ids });
      const title = batches.find((b) => b.id === to)?.title ?? "the batch";
      onDone(r.moved ? `Moved ${r.moved} photo${r.moved === 1 ? "" : "s"} to ${title}.` : `Already in ${title}.`);
    } catch (e) {
      setError(`Could not move (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="movebar" onClick={(e) => e.stopPropagation()}>
      <select aria-label="Move to batch" value={to} onChange={(e) => setTo(e.target.value)}>
        <option value="">Move to batch…</option>
        {batches.map((b) => (
          <option key={b.id} value={b.id}>
            {b.title}
          </option>
        ))}
      </select>
      <button className="big primary" disabled={!to || !ids.length || busy} onClick={move}>
        {busy ? "Moving…" : "Move"}
      </button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/** A page's note after a tray action; one from a date shift carries an Undo that returns the note to show next. */
export type Note = string | { text: string; undo: () => Promise<string> };

/** The page note under the tools, with its Undo button when it has one. `set` gets the note to show after an undo. */
export function NoteLine({ note, set }: { note: Note; set: (n: Note) => void }) {
  const [busy, setBusy] = useState(false);
  if (!note) return null;
  if (typeof note === "string") return <p className="note">{note}</p>;
  const undo = async () => {
    setBusy(true);
    try { set(await note.undo()); } catch (e) { set(`Could not undo (${(e as Error).message})`); } finally { setBusy(false); }
  };
  return <p className="note">{note.text} <button className="big" disabled={busy} onClick={undo}>Undo</button></p>;
}

type Shift = { shifted: number; skipped: { locked: number; undated: number }; shift_id: string | null };
/** "All of these are N years later / earlier": applies at once, and the note it leaves can undo it. */
function ShiftSheet({ ids, onDone }: { ids: string[]; onDone: (note: Note) => void }) {
  const [years, setYears] = useState("1");
  const [later, setLater] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const n = Number(years), ok = Number.isInteger(n) && n >= 1 && n <= 100;

  async function apply() {
    setBusy(true);
    setError("");
    try {
      const r = await api<Shift>("POST", "/api/photos/shift-dates", { photo_ids: ids, years: later ? n : -n });
      const { locked, undated } = r.skipped;
      const text = [r.shifted ? `Moved ${plural(r.shifted, "photo")} ${plural(n, "year")} ${later ? "later" : "earlier"}.` : "No dates moved.",
        locked ? `${locked} kept ${locked === 1 ? "its" : "their"} confirmed date.` : "", undated ? `${undated} had no date.` : ""].filter(Boolean).join(" ");
      const id = r.shift_id;
      onDone(!id ? text : {
        text,
        undo: async () => {
          const u = await api<{ undone: number; skipped: number }>("POST", `/api/photos/shift-dates/${id}/undo`);
          return u.skipped ? `Undone for ${plural(u.undone, "photo")}. ${u.skipped} changed since, so kept as ${u.skipped === 1 ? "it is" : "they are"}.` : "Undone.";
        },
      });
    } catch (e) {
      setError(`Could not shift dates (${(e as Error).message})`);
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <p className="sub">Moves each date by whole years. Dates a person confirmed stay as they are.</p>
      <div className="row">
        <label>Years<input type="number" min={1} max={100} step={1} inputMode="numeric" value={years} onChange={(e) => setYears(e.target.value)} /></label>
        <div className="chips" role="group" aria-label="Direction">
          <button className={"chip" + (later ? " on" : "")} aria-pressed={later} onClick={() => setLater(true)}>Later</button>
          <button className={"chip" + (later ? "" : " on")} aria-pressed={!later} onClick={() => setLater(false)}>Earlier</button>
        </div>
      </div>
      <button className="big primary" disabled={!ok || !ids.length || busy} onClick={apply}>{busy ? "Moving…" : "Apply"}</button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

const TITLES = {
  details: ["Add details", "Add details to all of them"], album: ["Add to album", "Add to an album"], move: ["Move to batch", "Move to another batch"],
  person: ["Tag people", "Someone in all of them"], date: ["Set date", "Set the date for all of them"], more: ["More", "More for these photos"],
  shift: ["Shift dates", "Shift the dates of all of them"],
};
const PHONE = "(max-width: 699px)"; // the phone layout (style.css), as in PhotoView

/** Swallow the click that ends a long press, so it neither toggles the tile again nor opens the photo. */
function eatClick() {
  const eat = (e: Event) => { e.preventDefault(); e.stopPropagation(); };
  const off = () => setTimeout(() => removeEventListener("click", eat, true), 400);
  addEventListener("click", eat, { capture: true, once: true });
  addEventListener("pointerup", off, { once: true });
  addEventListener("pointercancel", off, { once: true });
}

export function useSelection() {
  const [on, setOn] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const anchor = useRef<string | null>(null);
  const stop = () => {
    setOn(false);
    setPicked(new Set());
    anchor.current = null;
  };
  /** A tile clicked while selecting: toggles it and remembers it; with Shift (desktop), also picks every tile from the
   * remembered one to this one, in the order shown. */
  const click = (id: string, order: string[], shift: boolean) => {
    const a = anchor.current ? order.indexOf(anchor.current) : -1, b = order.indexOf(id);
    if (!shift || a < 0 || b < 0) { anchor.current = id; return toggle(id); }
    setPicked((s) => new Set([...s, ...order.slice(Math.min(a, b), Math.max(a, b) + 1)]));
  };
  const press = useRef<{ x: number; y: number; t: number } | null>(null);
  const end = () => { if (press.current) clearTimeout(press.current.t); press.current = null; };
  /** Props for a tile: on phones, holding it ~500 ms starts selecting with it picked; moving over 10 px (a scroll) cancels.
   * While selecting, a Shift-click doesn't select the page's text. */
  const hold = (id: string) => on ? { onMouseDown: (e: React.MouseEvent) => { if (e.shiftKey) e.preventDefault(); } } : {
    onPointerDown: (e: React.PointerEvent) => {
      if (!matchMedia(PHONE).matches) return;
      end();
      const t = window.setTimeout(() => { press.current = null; setOn(true); setPicked(new Set([id])); eatClick(); }, 500);
      press.current = { x: e.clientX, y: e.clientY, t };
    },
    onPointerMove: (e: React.PointerEvent) => { if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > 10) end(); },
    onPointerUp: end, onPointerLeave: end, onPointerCancel: end,
    onContextMenu: (e: React.MouseEvent) => { if (matchMedia(PHONE).matches) e.preventDefault(); },
  };
  return { on, setOn, picked, setPicked, toggle, click, stop, hold };
}

/** The Select button, and while selecting: Done (or Escape) and a dark tray fixed at the bottom: count, Clear,
 * thumbnails of the picked photos (each with an x to unpick it on desktop), and Add to album / Tag people / Set date /
 * More (Add details, Move to batch, Download, Re-check, Select all), each opening a small sheet. CSS lays it out per width. */
export function SelectTools({
  sel, photos, exclude, onMoved, children,
}: { sel: ReturnType<typeof useSelection>; photos: ImgInfo[]; exclude?: string; onMoved: (note: Note) => void; children?: React.ReactNode }) {
  const [sheet, setSheet] = useState<keyof typeof TITLES | null>(null);
  const allIds = photos.map((p) => p.id);
  const byId = new Map(photos.map((p) => [p.id, p]));
  useKeys(sel.on ? { Escape: () => (sheet ? setSheet(null) : sel.stop()) } : {});
  if (!sel.on)
    return (
      <div className="tools">
        <button className="big" onClick={() => sel.setOn(true)} disabled={!allIds.length}>
          Select
        </button>
        {children}
      </div>
    );
  const ids = [...sel.picked];
  const done = (note: Note) => {
    setSheet(null);
    sel.stop();
    onMoved(note);
  };
  const n = ids.length;
  return (
    <>
      <div className="tools">
        <p className="hint">Tap photos to select them.</p>
        <button className="big primary done" aria-pressed="true" onClick={() => { setSheet(null); sel.stop(); }}>Done</button>
      </div>
      <section className="tray" aria-label="Selected photos">
        <span className="grab" aria-hidden="true" />
        <div className="trayhead">
          <strong>{n} selected</strong>
          <span className="trayhint">Shift-click picks a run of photos.</span>
          <button onClick={() => sel.setPicked(new Set())}>Clear</button>
        </div>
        <ul className="traythumbs">
          {ids.map((id) => byId.get(id)).filter((p) => !!p).map((p) => (
            <li key={p.id}>
              <Blur on={p.sensitive}><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" /></Blur>
              <button className="unpick" aria-label="Remove from selection" onClick={() => sel.toggle(p.id)}>✕</button>
            </li>
          ))}
        </ul>
        <div className="trayacts">
          <button className="on" disabled={!n} onClick={() => setSheet("album")}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 3h12a2 2 0 0 1 2 2v16l-8-4-8 4V5a2 2 0 0 1 2-2z" /></svg>Add to album
          </button>
          <button disabled={!n} onClick={() => setSheet("person")}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4" /><path d="M4 21v-1a8 8 0 0 1 16 0v1" /></svg>Tag people
          </button>
          <button disabled={!n} onClick={() => setSheet("date")}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></svg>Set date
          </button>
          <button onClick={() => setSheet("more")}>
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" /></svg>More
          </button>
        </div>
      </section>
      {sheet && (
        <div className="backdrop" onClick={() => setSheet(null)}>
          <div className="sheet" role="dialog" aria-label={TITLES[sheet][0]} onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head">
              <div>
                <strong>{TITLES[sheet][1]}</strong>
                <p className="sub">{n} photo{n === 1 ? "" : "s"}</p>
              </div>
              <button className="close-x" onClick={() => setSheet(null)} aria-label="Close">×</button>
            </div>
            {sheet === "details" || sheet === "person" || sheet === "date" ? <BulkSheet ids={ids} onDone={done} only={sheet === "details" ? undefined : sheet} />
              : sheet === "album" ? <AlbumBar ids={ids} onDone={done} />
              : sheet === "move" ? <MoveBar ids={ids} exclude={exclude} onDone={done} />
              : sheet === "shift" ? <ShiftSheet ids={ids} onDone={done} />
              : (
                <div className="stack">
                  <button className="big" disabled={!n} onClick={() => setSheet("details")}>Add details</button>
                  <button className="big" disabled={!n} onClick={() => setSheet("move")}>Move to batch</button>
                  <button className="big" disabled={!n} onClick={() => setSheet("shift")}>Shift dates</button>
                  {n > 0 && <ZipButton source={{ ids }} label="Download" />}
                  <button className="big" disabled={!n} onClick={async () => { setSheet(null); sel.stop(); onMoved(await recheck({ photo_ids: ids })); }}>Re-check</button>
                  <button className="big" onClick={() => { sel.setPicked(new Set(allIds)); setSheet(null); }}>Select all</button>
                </div>
              )}
          </div>
        </div>
      )}
    </>
  );
}
