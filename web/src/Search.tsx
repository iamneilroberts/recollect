import { useEffect, useState } from "react";
import { api, type ImgInfo, type ListMeta, type PersonRow } from "./api";
import { saveGallery } from "./Galleries";

export type Hit = ImgInfo & ListMeta & { ready_at: number; unidentified_count?: number };

const DECADES = Array.from({ length: 11 }, (_, i) => 1920 + i * 10);

/**
 * A search box with filter chips (Starred, Unnamed faces, a person, a decade). `hits` is null while the box is empty
 * and no chip is on, else the photos matching every word and every chip (newest first).
 */
/** `browse`: the main Gallery, which also offers the Timeline and Map views and saving a search as a gallery (#14, #30). */
export function useSearch({ browse = false } = {}) {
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
  const [understood, setUnderstood] = useState<{ decade: number | null; words: string[] } | null>(null);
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
      api<{ photos: Hit[]; total: number; understood?: { decade: number | null; words: string[] } }>("GET", `/api/search?${qs}`)
        .then((r) => { if (live) { setHits(r.photos); setTotal(r.total); setUnderstood(r.understood ?? null); setError(""); } })
        .catch((e) => live && setError(`Search failed (${e.message})`));
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [q, starred, unnamed, person, decade]);
  const [open, setOpen] = useState(false);
  const personName = people.find((p) => p.id === person)?.display_name ?? "Person";
  // the filters that are on, each with a way to turn it off (shown as a summary while the filter row is closed)
  const active = [
    starred && { label: "★ Starred", off: () => setStarred(false) },
    unnamed && { label: "Faces to name", off: () => setUnnamed(false) },
    person && { label: personName, off: () => setPerson("") },
    decade && { label: `${decade}s`, off: () => setDecade("") },
  ].filter((a): a is { label: string; off: () => void } => !!a);
  /** One row: the search field (with an optional small match count), a Filters button, then `extra` (e.g. Select).
   * Below it, the filter chips in one scrolling row while open, or the filters that are on while closed. */
  const bar = (extra?: React.ReactNode, count?: string) => (
    <div className="searchbox">
      <div className="sbar">
        <div className="sfield">
          <input
            type="search"
            aria-label="Search photos"
            placeholder="Search: kids at the lake in the 70s"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            enterKeyHint="search"
          />
          {count && <span className="hitcount" aria-live="polite">{count}</span>}
          {q && <button className="sclear" onClick={() => setQ("")} aria-label="Clear search">✕</button>}
        </div>
        <button className={"filterbtn" + (open ? " on" : "")} aria-expanded={open} aria-label={active.length ? `Filters (${active.length} on)` : "Filters"} onClick={() => setOpen(!open)}>
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M4 6h16M7 12h10M10 18h4" />
          </svg>
          {active.length > 0 && <span className="fcount">{active.length}</span>}
        </button>
        {extra}
      </div>
      {open ? (
        <div className="chips fchips">
          {browse && <a className="chip" href="#/timeline">Timeline</a>}
          {browse && <a className="chip" href="#/map">Map</a>}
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
          {browse && hits !== null && (
            <button className="chip" onClick={() => saveGallery({ q: q.trim() || undefined, starred: starred || undefined, unnamed: unnamed || undefined, person: person || undefined, decade: decade || undefined }, setError)}>
              Save as gallery
            </button>
          )}
        </div>
      ) : active.length > 0 && (
        <div className="chips fchips">
          {active.map((a) => <button key={a.label} className="chip on" onClick={a.off} aria-label={`Turn off filter: ${a.label}`}>{a.label} ✕</button>)}
        </div>
      )}
      {q.trim() && understood && (understood.decade != null || understood.words.length > 0) && (
        <p className="sub">Looking for: {[...(understood.decade != null ? [`${understood.decade}s`] : []), ...understood.words].join(" · ")}</p>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
  return { q, hits, total, bar, box: bar(), searching: hits !== null };
}
