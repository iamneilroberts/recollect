import { useCallback, useEffect, useRef, useState } from "react";

type Photo = { id: string; ready_at: number; width: number; height: number };
type Page = { photos: Photo[]; next: string | null };

const REFRESH_MS = 5000;

export function App() {
  const [email, setEmail] = useState<string>("");
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string>("");
  const [open, setOpen] = useState<string | null>(null);
  const loaded = useRef(false);

  useEffect(() => {
    fetch("/api/me").then((r) => (r.ok ? r.json() : null)).then((m) => m && setEmail(m.email)).catch(() => {});
  }, []);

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
      if (!loaded.current) setNext(page.next); // later refreshes must not reset the "load more" cursor
      loaded.current = true;
    } catch (e) {
      setError(`Could not load photos (${(e as Error).message}). Retrying…`);
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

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
      <header>
        <h1>Recollect</h1>
        <span className="who">{email}</span>
      </header>
      {error && <p className="error">{error}</p>}
      <main className="grid">
        {photos.map((p) => (
          <button key={p.id} className="cell" onClick={() => setOpen(p.id)} aria-label="Open photo">
            <img src={`/img/thumb/${p.id}`} alt="" loading="lazy" />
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
          <img src={`/img/web/${open}`} alt="" onClick={(e) => e.stopPropagation()} />
        </div>
      )}
    </>
  );
}
