import { useEffect, useState } from "react";
import { api, type ImgInfo, type ListMeta, type PersonRow } from "./api";

export type Hit = ImgInfo & ListMeta & { ready_at: number; unidentified_count?: number };

const DECADES = Array.from({ length: 11 }, (_, i) => 1920 + i * 10);

/**
 * A search box with filter chips (Starred, Unnamed faces, a person, a decade). `hits` is null while the box is empty
 * and no chip is on, else the photos matching every word and every chip (newest first).
 */
export function useSearch() {
  const [q, setQ] = useState("");
  const [starred, setStarred] = useState(false);
  const [unnamed, setUnnamed] = useState(false);
  const [person, setPerson] = useState("");
  const [decade, setDecade] = useState("");
  const [people, setPeople] = useState<PersonRow[]>([]);
  useEffect(() => {
    api<PersonRow[]>("GET", "/api/people").then((r) => setPeople(r.filter((p) => p.confirmed_count > 0))).catch(() => {});
  }, []);
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    const t = q.trim();
    const qs = new URLSearchParams();
    if (t) qs.set("q", t);
    if (starred) qs.set("starred", "1");
    if (unnamed) qs.set("unnamed", "1");
    if (person) qs.set("person", person);
    if (decade) qs.set("decade", decade);
    if (!qs.toString()) { setHits(null); setError(""); return; }
    let live = true;
    const timer = setTimeout(() => {
      api<{ photos: Hit[]; total: number }>("GET", `/api/search?${qs}`)
        .then((r) => { if (live) { setHits(r.photos); setTotal(r.total); setError(""); } })
        .catch((e) => live && setError(`Search failed (${e.message})`));
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [q, starred, unnamed, person, decade]);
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
      <div className="chips fchips">
        <button className={"chip" + (starred ? " on" : "")} aria-pressed={starred} onClick={() => setStarred(!starred)}>★ Starred</button>
        <button className={"chip" + (unnamed ? " on" : "")} aria-pressed={unnamed} onClick={() => setUnnamed(!unnamed)}>Faces to name</button>
        {people.length > 0 && (
          <select className={"chip" + (person ? " on" : "")} aria-label="Only photos of" value={person} onChange={(e) => setPerson(e.target.value)}>
            <option value="">Person ▾</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.display_name}</option>)}
          </select>
        )}
        <select className={"chip" + (decade ? " on" : "")} aria-label="Only photos from" value={decade} onChange={(e) => setDecade(e.target.value)}>
          <option value="">Decade ▾</option>
          {DECADES.map((d) => <option key={d} value={d}>{d}s</option>)}
        </select>
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
  return { q, hits, total, box, searching: hits !== null };
}
