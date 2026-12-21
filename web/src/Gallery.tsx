import { useCallback, useEffect, useRef, useState } from "react";
import { imgUrl, usePoll } from "./api";
import { MoveBar, SelectTools, useSelection } from "./Move";

type Photo = { id: string; ready_at: number; width: number; height: number; rotation: number; copies_v: number };
type Page = { photos: Photo[]; next: string | null };

export function Gallery() {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<Photo | null>(null);
  const loaded = useRef(false);
  const sel = useSelection();
  const [note, setNote] = useState("");

  // Refresh the newest page every 5 s; merge so already-loaded older pages are kept.
  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/photos?limit=60");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const page: Page = await r.json();
      setError("");
      setPhotos((old) => {
        const fresh = new Set(page.photos.map((p) => p.id));
        const merged = [...page.photos, ...old.filter((p) => !fresh.has(p.id))];
        return merged.sort((a, b) => b.ready_at - a.ready_at || (a.id < b.id ? 1 : -1));
      });
      if (!loaded.current) setNext(page.next);
      loaded.current = true;
    } catch (e) {
      setError(`Could not load photos (${(e as Error).message}). Retrying…`);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);
  usePoll(refresh, 5000, true);

  async function loadMore() {
    if (!next) return;
    const r = await fetch(`/api/photos?limit=60&before=${encodeURIComponent(next)}`);
    if (!r.ok) return setError(`Could not load more (HTTP ${r.status})`);
    const page: Page = await r.json();
    setPhotos((old) => {
      const have = new Set(old.map((p) => p.id));
      return [...old, ...page.photos.filter((p) => !have.has(p.id))];
    });
    setNext(page.next);
  }

  return (
    <>
      {error && <p className="error">{error}</p>}
      <SelectTools sel={sel} allIds={photos.map((p) => p.id)} onMoved={setNote} />
      {note && <p className="note">{note}</p>}
      <main className="grid">
        {photos.map((p) => (
          <button
            key={p.id}
            className={"cell" + (sel.picked.has(p.id) ? " picked" : "")}
            onClick={() => (sel.on ? sel.toggle(p.id) : (setNote(""), setOpen(p)))}
            aria-label={sel.on ? "Select photo" : "Open photo"}
            aria-pressed={sel.on ? sel.picked.has(p.id) : undefined}
          >
            <img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" />
          </button>
        ))}
      </main>
      {photos.length === 0 && !error && <p className="empty">No photos yet. New scans appear here on their own.</p>}
      {next && (
        <div className="more">
          <button onClick={loadMore}>Load more</button>
        </div>
      )}
      {open && (
        <div className="viewer" onClick={() => setOpen(null)}>
          <button className="close" onClick={() => setOpen(null)} aria-label="Close">
            ×
          </button>
          <img
            className={open.rotation === 90 || open.rotation === 270 ? "sideways" : ""}
            src={imgUrl("web", open)}
            style={{ transform: `rotate(${open.rotation}deg)` }}
            alt=""
            onClick={(e) => e.stopPropagation()}
          />
          <div className="viewer-bar" onClick={(e) => e.stopPropagation()}>
            <MoveBar
              ids={[open.id]}
              onDone={(n) => {
                setOpen(null);
                setNote(n);
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}
