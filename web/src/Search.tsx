import { useEffect, useState } from "react";
import { api, type ImgInfo, type ListMeta } from "./api";

export type Hit = ImgInfo & ListMeta & { ready_at: number; unidentified_count?: number };

/** A search box; `hits` is null while it is empty, else the photos matching every word (newest first). */
export function useSearch() {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    const t = q.trim();
    if (!t) { setHits(null); setError(""); return; }
    let live = true;
    const timer = setTimeout(() => {
      api<{ photos: Hit[]; total: number }>("GET", `/api/search?q=${encodeURIComponent(t)}`)
        .then((r) => { if (live) { setHits(r.photos); setTotal(r.total); setError(""); } })
        .catch((e) => live && setError(`Search failed (${e.message})`));
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [q]);
  const box = (
    <div className="searchbox">
      <input
        type="search"
        aria-label="Search photos"
        placeholder="Search: names, places, words, 1985, 1980s"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        enterKeyHint="search"
      />
      {q && <button className="big" onClick={() => setQ("")} aria-label="Clear search">✕</button>}
      {error && <p className="error">{error}</p>}
    </div>
  );
  return { q, hits, total, box, searching: hits !== null };
}
