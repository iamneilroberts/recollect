import { useCallback, useEffect, useRef, useState } from "react";
import { setPhotoList, usePoll, type Counts, type ListMeta } from "./api";
import { TileBody } from "./Details";
import { MoveBar, NoteLine, SelectTools, useSelection, type Note } from "./Move";
import { useSearch } from "./Search";
import { ViewTabs } from "./Timeline";

type Photo = { id: string; ready_at: number; width: number; height: number; rotation: number; copies_v: number } & Counts & ListMeta;
type Page = { photos: Photo[]; next: string | null };

export function Gallery() {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState("");
  const loaded = useRef(false);
  const sel = useSelection();
  const [note, setNote] = useState<Note>("");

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

  const s = useSearch({ browse: true });
  const list = (s.hits as Photo[] | null) ?? photos;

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
      <div className="gsearch">
        <ViewTabs cur="recent" />
        {s.bar(
          <SelectTools sel={sel} photos={list} onMoved={(n) => { setNote(n); refresh(); }} />,
          s.searching ? (s.total > list.length ? `${list.length} of ${s.total}` : `${s.total} found`) : undefined,
        )}
      </div>
      <NoteLine note={note} set={(n) => { setNote(n); refresh(); }} />
      <main className="grid">
        {list.map((p) => (
          <button
            key={p.id}
            className={"cell cap" + (sel.picked.has(p.id) ? " picked" : "")}
            onClick={(e) => { if (sel.on) return sel.click(p.id, list.map((x) => x.id), e.shiftKey); setPhotoList(list.map((x) => x.id)); location.hash = `#/photo/${p.id}`; }}
            aria-label={sel.on ? "Select photo" : "Open photo"}
            aria-pressed={sel.on ? sel.picked.has(p.id) : undefined}
            {...sel.hold(p.id)}
          >
            <TileBody p={p}>{!!p.unidentified_count && <span className="chip">{p.unidentified_count} to name</span>}</TileBody>
          </button>
        ))}
      </main>
      {!s.searching && photos.length === 0 && !error && <p className="empty">No photos yet. New scans appear here on their own.</p>}
      {s.searching && list.length === 0 && <p className="empty">No photos match.</p>}
      {next && !s.searching && (
        <div className="more">
          <button onClick={loadMore}>Load more</button>
        </div>
      )}
    </>
  );
}
