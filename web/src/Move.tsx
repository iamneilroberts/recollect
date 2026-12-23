import { useEffect, useState } from "react";
import { api, recheck } from "./api";
import { AlbumBar } from "./Albums";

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

/** The Select button, and while selecting: count, Select all, Cancel, and the move bar. */
export function SelectTools({
  sel, allIds, exclude, onMoved, children,
}: { sel: ReturnType<typeof useSelection>; allIds: string[]; exclude?: string; onMoved: (note: string) => void; children?: React.ReactNode }) {
  if (!sel.on)
    return (
      <div className="tools">
        <button className="big" onClick={() => sel.setOn(true)} disabled={!allIds.length}>
          Select
        </button>
        {children}
      </div>
    );
  return (
    <div className="tools selecting">
      <span>{sel.picked.size} selected</span>
      <button className="big" onClick={() => sel.setPicked(new Set(allIds))}>
        Select all
      </button>
      <button className="big" onClick={sel.stop}>
        Cancel
      </button>
      <button
        className="big"
        disabled={!sel.picked.size}
        onClick={async () => {
          const ids = [...sel.picked];
          sel.stop();
          onMoved(await recheck({ photo_ids: ids }));
        }}
      >
        Re-check
      </button>
      <MoveBar
        ids={[...sel.picked]}
        exclude={exclude}
        onDone={(note) => {
          sel.stop();
          onMoved(note);
        }}
      />
      <AlbumBar
        ids={[...sel.picked]}
        onDone={(note) => {
          sel.stop();
          onMoved(note);
        }}
      />
    </div>
  );
}
