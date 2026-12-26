import { useEffect, useId, useState } from "react";
import { api, type ImgInfo, type ListMeta, type PersonRow } from "./api";
import { saveGallery } from "./Galleries";

export type Hit = ImgInfo & ListMeta & { ready_at: number; unidentified_count?: number };

const DECADES = Array.from({ length: 11 }, (_, i) => 1920 + i * 10);
/** Search by main colour (issue #1, mockup search): the colour filter's names, labels and circles. */
const COLOURS: [string, string, string][] = [
  ["red", "Red", "#b8463a"], ["orange", "Orange", "#d9822b"], ["yellow", "Yellow", "#e3c14d"], ["green", "Green", "#5f8a4e"], ["blue", "Blue", "#4f86a8"],
  ["purple", "Purple", "#7b5c93"], ["pink", "Pink", "#d78fa6"], ["brown", "Brown", "#7a573b"], ["sepia", "Sepia", "#c49a6c"],
  ["bw", "Black & white", "linear-gradient(90deg, #2a2420 50%, #f1ebe2 50%)"],
];

type Sug = { kind: "place" | "event" | "person" | "tag"; id?: string; label: string; match?: string; count: number };
const KIND = { place: "Place", event: "Event", person: "Person", tag: "Tag", all: "" };
const ICON: Record<keyof typeof KIND, React.ReactNode> = {
  place: <><path d="M12 21s-7-6.2-7-12a7 7 0 0 1 14 0c0 5.8-7 12-7 12z" /><circle cx="12" cy="9" r="2.5" /></>,
  event: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></>,
  person: <><circle cx="12" cy="8" r="4" /><path d="M4 21v-1a8 8 0 0 1 16 0v1" /></>,
  tag: <><path d="M3 12V4h8l10 10-8 8z" /><circle cx="7.5" cy="8.5" r="1.5" /></>,
  all: <><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></>,
};
/** `text` with the first case-blind match of `q` in bold. */
const bold = (text: string, q: string) => {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  return i < 0 ? text : <>{text.slice(0, i)}<b>{text.slice(i, i + q.length)}</b>{text.slice(i + q.length)}</>;
};

/**
 * A search box with filter chips (Starred, Unnamed faces, a person, a decade, a place, event or tag picked from the
 * suggestions, or a main colour). `hits` is null while the box is empty
 * and no chip is on, else the photos matching every word and every chip (newest first).
 */
/** `browse`: the main Gallery, which also offers the Timeline and Map views, saving a search as a gallery (#14, #30) and,
 * while typing, suggested places, events, people and tags with their photo counts (issue #1 step 4), and while the box
 * has focus, main colour circles under them (issue #1). */
export function useSearch({ browse = false } = {}) {
  const [q, setQ] = useState("");
  const [starred, setStarred] = useState(false);
  const [unnamed, setUnnamed] = useState(false);
  const [person, setPerson] = useState("");
  const [decade, setDecade] = useState("");
  const [place, setPlace] = useState("");
  const [event, setEvent] = useState("");
  const [tag, setTag] = useState("");
  const [colour, setColour] = useState("");
  const [named, setNamed] = useState<Record<string, string>>({}); // labels of picked suggestions, by id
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
    if (place) qs.set("place", place);
    if (event) qs.set("event", event);
    if (tag) qs.set("tag", tag);
    if (colour) qs.set("colour", colour);
    if (!qs.toString()) { setHits(null); setError(""); return; }
    let live = true;
    const timer = setTimeout(() => {
      api<{ photos: Hit[]; total: number; understood?: { decade: number | null; words: string[] } }>("GET", `/api/search?${qs}`)
        .then((r) => { if (live) { setHits(r.photos); setTotal(r.total); setUnderstood(r.understood ?? null); setError(""); } })
        .catch((e) => live && setError(`Search failed (${e.message})`));
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [q, starred, unnamed, person, decade, place, event, tag, colour]);
  // suggestions while typing: null while closed; `hi` is the highlighted row (the last row searches every photo)
  const [sugs, setSugs] = useState<Sug[] | null>(null);
  const [hi, setHi] = useState(-1);
  const listId = useId();
  const typed = q.trim();
  useEffect(() => {
    if (!browse || typed.length < 2) { setSugs(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      api<{ suggestions: Sug[] }>("GET", `/api/search/suggest?q=${encodeURIComponent(typed)}`)
        .then((r) => { if (live) setSugs((s) => (s === null ? null : r.suggestions)); }) // closed (Esc, a pick) stays closed
        .catch(() => {});
    }, 150);
    return () => { live = false; clearTimeout(timer); };
  }, [browse, typed]);
  const rows: (Omit<Sug, "kind"> & { kind: keyof typeof KIND })[] = sugs ? [...sugs, { kind: "all", label: `Search every photo for “${typed}”`, count: 0 }] : [];
  const closeList = () => { setSugs(null); setHi(-1); };
  const [pop, setPop] = useState(false); // the colour circles: shown while the box has focus
  const [nColour, setNColour] = useState<Record<string, number> | null>(null); // photos per main colour; null until known
  useEffect(() => {
    if (pop && !nColour) api<{ counts: Record<string, number> }>("GET", "/api/colours/counts").then((r) => setNColour(r.counts)).catch(() => {});
  }, [pop, nColour]);
  const closePop = () => { closeList(); setPop(false); };
  const pickColour = (c: string) => { setColour(colour === c ? "" : c); closePop(); (document.activeElement as HTMLElement | null)?.blur(); };
  const pick = (r: (typeof rows)[number]) => {
    if (r.kind !== "all") {
      const set = { place: setPlace, event: setEvent, person: setPerson, tag: setTag }[r.kind];
      set(r.id ?? r.label);
      if (r.id) setNamed((m) => ({ ...m, [r.id!]: r.label }));
      setQ("");
    }
    closePop();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && (rows.length || pop)) { e.preventDefault(); closePop(); return; }
    if (!rows.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setHi((h) => (e.key === "ArrowDown" ? (h + 1) % rows.length : h <= 0 ? rows.length - 1 : h - 1));
    } else if (e.key === "Enter") { e.preventDefault(); pick(rows[hi] ?? rows[rows.length - 1]); }
  };
  const [open, setOpen] = useState(false);
  const personName = people.find((p) => p.id === person)?.display_name ?? named[person] ?? "Person";
  // the filters that are on, each with a way to turn it off (shown as a summary while the filter row is closed)
  const active = [
    starred && { label: "★ Starred", off: () => setStarred(false) },
    unnamed && { label: "Faces to name", off: () => setUnnamed(false) },
    person && { label: personName, off: () => setPerson("") },
    decade && { label: `${decade}s`, off: () => setDecade("") },
    place && { label: named[place] ?? "Place", off: () => setPlace(""), picked: true },
    event && { label: named[event] ?? "Event", off: () => setEvent(""), picked: true },
    tag && { label: tag, off: () => setTag(""), picked: true },
    colour && { label: COLOURS.find((c) => c[0] === colour)![1], off: () => setColour(""), picked: true },
  ].filter((a): a is { label: string; off: () => void; picked?: boolean } => !!a);
  /** One row: the search field (with an optional small match count), a Filters button, then `extra` (e.g. Select).
   * Below it, the filter chips in one scrolling row while open, or the filters that are on while closed. */
  const bar = (extra?: React.ReactNode, count?: string) => (
    <div className="searchbox">
      <div className="sbar">
        <div className="sfield" onBlur={browse ? (e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) closePop(); } : undefined}>
          <input
            type="search"
            aria-label="Search photos"
            placeholder="Search: kids at the lake in the 70s"
            value={q}
            onChange={(e) => { setQ(e.target.value); setHi(-1); if (browse) setPop(true); if (browse && e.target.value.trim().length >= 2) setSugs((s) => s ?? []); }}
            enterKeyHint="search"
            {...(browse && {
              role: "combobox", "aria-autocomplete": "list" as const, "aria-expanded": rows.length > 0, "aria-controls": listId,
              "aria-activedescendant": rows[hi] ? `${listId}-${hi}` : undefined, onKeyDown: onKey, onFocus: () => setPop(true),
            })}
          />
          {(rows.length > 0 || pop) && <div className="spop" onMouseDown={(e) => e.preventDefault()}>
          {rows.length > 0 && (
            <ul className="sugs" id={listId} role="listbox" aria-label="Suggestions">
              {rows.map((r, i) => (
                <li key={r.kind + (r.id ?? r.label)} id={`${listId}-${i}`} role="option" aria-selected={i === hi} className={(i === hi ? "hl" : "") + (r.kind === "all" ? " all" : "")}
                  onClick={() => pick(r)} onMouseMove={() => i !== hi && setHi(i)}>
                  <span className="ic"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ICON[r.kind]}</svg></span>
                  <span className="t">
                    <span className="w">{r.kind === "all" ? r.label : bold(r.label, typed)}</span>
                    <span className="k">{r.kind === "all" ? "Names, places, notes and the backs of prints"
                      : <>{KIND[r.kind]} · {r.match && <>“{bold(r.match, typed)}” · </>}{r.count} {r.count === 1 ? "photo" : "photos"}</>}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {pop && (
            <section className="scolours" aria-labelledby={`${listId}-c`}>
              <h2 id={`${listId}-c`}>Or search by main colour</h2>
              <div className="sw">
                {COLOURS.map(([c, label, bg]) => (
                  <button key={c} type="button" aria-pressed={colour === c} disabled={nColour?.[c] === 0 && colour !== c} onClick={() => pickColour(c)}>
                    <i style={{ background: bg }} />{label}{nColour && <small>{nColour[c] ?? 0}</small>}
                  </button>
                ))}
              </div>
            </section>
          )}
          </div>}
          {count && <span className="hitcount" aria-live="polite">{count}</span>}
          {q && <button className="sclear" onClick={() => { setQ(""); closeList(); }} aria-label="Clear search">✕</button>}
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
          {browse && <a className="chip" href="#/explore">Explore</a>}
          <button className={"chip" + (starred ? " on" : "")} aria-pressed={starred} onClick={() => setStarred(!starred)}>★ Starred</button>
          <button className={"chip" + (unnamed ? " on" : "")} aria-pressed={unnamed} onClick={() => setUnnamed(!unnamed)}>Faces to name</button>
          {people.length > 0 && (
            <select className={"chip" + (person ? " on" : "")} aria-label="Only photos of" value={person} onChange={(e) => setPerson(e.target.value)}>
              <option value="">Person ▾</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.display_name}</option>)}
            </select>
          )}
          {active.filter((a) => a.picked).map((a) => <button key={a.label} className="chip on" onClick={a.off} aria-label={`Turn off filter: ${a.label}`}>{a.label} ✕</button>)}
          <select className={"chip" + (decade ? " on" : "")} aria-label="Only photos from" value={decade} onChange={(e) => setDecade(e.target.value)}>
            <option value="">Decade ▾</option>
            {DECADES.map((d) => <option key={d} value={d}>{d}s</option>)}
          </select>
          {browse && hits !== null && (
            <button className="chip" onClick={() => saveGallery({ q: q.trim() || undefined, starred: starred || undefined, unnamed: unnamed || undefined, person: person || undefined, decade: decade || undefined,
              place: place || undefined, event: event || undefined, tag: tag || undefined, colour: colour || undefined }, setError)}>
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
