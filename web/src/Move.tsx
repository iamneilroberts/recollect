import { useEffect, useState } from "react";
import { api, recheck } from "./api";
import { AlbumBar } from "./Albums";
import { BulkSheet } from "./Bulk";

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

const TITLES = { details: ["Add details", "Add details to all of them"], album: ["Add to album", "Add to an album"], move: ["Move to batch", "Move to another batch"] };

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
  const stop = () => {
    setOn(false);
    setPicked(new Set());
  };
  return { on, setOn, picked, setPicked, toggle, stop };
}

/** The Select button, and while selecting: a bar fixed at the bottom with the count, Select all, Cancel, and
 * Add details / Add to album / Move to batch (each opens a small sheet) / Re-check. */
export function SelectTools({
  sel, allIds, exclude, onMoved, children,
}: { sel: ReturnType<typeof useSelection>; allIds: string[]; exclude?: string; onMoved: (note: string) => void; children?: React.ReactNode }) {
  const [sheet, setSheet] = useState<"details" | "album" | "move" | null>(null);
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
  const done = (note: string) => {
    setSheet(null);
    sel.stop();
    onMoved(note);
  };
  const n = ids.length;
  return (
    <>
      <div className="tools">
        <p className="hint">Tap photos to select them.</p>
      </div>
      <div className="selbar">
        <div className="row">
          <span className="count">{n} selected</span>
          <button className="big" onClick={() => sel.setPicked(new Set(allIds))}>Select all</button>
          <button className="big" onClick={() => { setSheet(null); sel.stop(); }}>Cancel</button>
        </div>
        <div className="row acts">
          <button className="big" disabled={!n} onClick={() => setSheet("details")}>Add details</button>
          <button className="big" disabled={!n} onClick={() => setSheet("album")}>Add to album</button>
          <button className="big" disabled={!n} onClick={() => setSheet("move")}>Move to batch</button>
          <button className="big" disabled={!n} onClick={async () => { sel.stop(); onMoved(await recheck({ photo_ids: ids })); }}>Re-check</button>
        </div>
      </div>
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
            {sheet === "details" ? <BulkSheet ids={ids} onDone={done} /> : sheet === "album" ? <AlbumBar ids={ids} onDone={done} /> : <MoveBar ids={ids} exclude={exclude} onDone={done} />}
          </div>
        </div>
      )}
    </>
  );
}
