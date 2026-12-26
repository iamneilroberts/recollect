// Explore: a cloud of the people, decades, places, events, tags and batches in the photos, sized by how many photos
// each is in. Tapping one narrows the photos to those matching every pick (kept in the URL) and the counts follow.
// Phones get one scrolling row per kind instead of the cloud.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, displayNames, plural, setPhotoList, useMe, type ImgInfo, type ListMeta } from "./api";
import { Capped } from "./Capped";
import { TileBody } from "./Details";
import { ViewTabs } from "./Timeline";

type Kind = "person" | "decade" | "place" | "event" | "tag" | "batch";
type Facet = { id: string; name: string; n: number; birth_year?: number | null; relation_to_me?: string | null };
type Res = { facets: Record<Kind, Facet[]>; photos: (ImgInfo & ListMeta)[]; total: number; groups?: { key: string | null; label: string; photo_ids: string[] }[] };

const KINDS: [Kind, string][] = [["person", "People"], ["decade", "Decades"], ["place", "Places"], ["event", "Events"], ["tag", "Tags"], ["batch", "Batches"]];
const FIRST: Kind[] = ["person", "decade"]; // phones show these; the rest wait behind "More filters" (#16)
const GROUPS = ["", "decade", "person", "place", "event"];
const ROW = 20; // chips per kind before "+ N more"
const PHONE = "(max-width: 699px)";

function useNarrow() {
  const [on, set] = useState(() => matchMedia(PHONE).matches);
  useEffect(() => {
    const m = matchMedia(PHONE), f = () => set(m.matches);
    m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, []);
  return on;
}

/**
 * Tiles glide from where they were to where they are now (FLIP); new ones fade in. Positions are on the page, not the
 * screen, so scrolling between two renders doesn't count as moving. Off for reduced motion and when `layout` changed.
 */
function useFlip(box: React.RefObject<HTMLElement | null>, dep: unknown, layout: string) {
  const last = useRef({ layout, at: new Map<string, { x: number; y: number }>() });
  useLayoutEffect(() => {
    const els = [...(box.current?.querySelectorAll<HTMLElement>("[data-id]") ?? [])];
    const at = new Map(els.map((el) => { const r = el.getBoundingClientRect(); return [el.dataset.id!, { x: r.left + scrollX, y: r.top + scrollY }]; }));
    if (last.current.at.size && last.current.layout === layout && !matchMedia("(prefers-reduced-motion: reduce)").matches)
      for (const el of els) {
        const a = last.current.at.get(el.dataset.id!), b = at.get(el.dataset.id!)!;
        if (!a) el.animate([{ opacity: 0 }, { opacity: 1 }], 250);
        else if (a.x !== b.x || a.y !== b.y)
          el.animate([{ transform: `translate(${a.x - b.x}px, ${a.y - b.y}px)` }, { transform: "none" }], { duration: 300, easing: "ease-out" });
      }
    last.current = { layout, at };
  }, [dep]);
}

export function Explore({ query }: { query: string }) {
  const [d, setD] = useState<(Res & { q: string }) | null>(null); // q: the query these results answer
  const names = useRef(new Map<string, string>()); // "kind:id" -> label, from every answer so far
  const who = useRef(new Map<string, Facet>()); // every person seen so far, to tell two with one name apart (#8)
  const admin = useMe()?.role === "admin";
  const [moreKinds, setMoreKinds] = useState(false);
  const [error, setError] = useState("");
  const [more, setMore] = useState<Kind[]>([]); // kinds shown in full (wrapped, on a phone)
  const narrow = useNarrow();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    setError("");
    api<Res>("GET", `/api/explore?${query}`).then((r) => {
      if (!live) return;
      for (const [k] of KINDS) for (const f of r.facets[k]) names.current.set(`${k}:${f.id}`, f.name);
      for (const f of r.facets.person) if (f.n || !who.current.has(f.id)) who.current.set(f.id, f);
      setD({ ...r, q: query });
    }).catch((e) => live && setError(`Could not load (${e.message})`));
    return () => { live = false; };
  }, [query]);

  const params = new URLSearchParams(query);
  const group = params.get("group") ?? "";
  const go = (p: URLSearchParams) => { const s = p.toString(); location.hash = `#/explore${s ? `?${s}` : ""}`; };
  const toggle = (k: Kind, v: string) => {
    const p = new URLSearchParams(query), had = p.getAll(k);
    p.delete(k);
    for (const x of had.includes(v) ? had.filter((x) => x !== v) : [...had, v]) p.append(k, x);
    go(p);
  };
  const setGroup = (g: string) => { const p = new URLSearchParams(query); if (g) p.set("group", g); else p.delete("group"); go(p); };
  const label = displayNames([...who.current.values()].map((f) => ({ ...f, display_name: f.name })));
  const nameOf = (k: Kind, id: string) => (k === "person" && label.get(id)) || names.current.get(`${k}:${id}`) || id;
  const picked = KINDS.flatMap(([k]) => params.getAll(k).map((v) => ({ k, v, name: nameOf(k, v) })));
  // members: no Batches or Group by (#16); phones: People and Decades until "More filters"
  const kinds = KINDS.filter(([k]) => (k !== "batch" || admin) && (!narrow || moreKinds || FIRST.includes(k)));
  const hidden = narrow && !moreKinds && KINDS.some(([k]) => !FIRST.includes(k) && (k !== "batch" || admin) && d?.facets[k].some((f) => f.n > 0));
  const open = (k: Kind) => d!.facets[k].filter((f) => f.n > 0 && !params.getAll(k).includes(f.id));
  const max = d ? Math.max(2, ...KINDS.flatMap(([k]) => d.facets[k].map((f) => f.n))) : 2;
  const size = (n: number) => Math.min(4, 1 + Math.floor((3 * Math.log(n)) / Math.log(max)));

  const byId = new Map(d?.photos.map((p) => [p.id, p]));
  const sections = d?.groups ? d.groups.map((g) => ({ key: g.key ?? "", label: g.label, ps: g.photo_ids.map((i) => byId.get(i)!) })) : [{ key: "", label: null, ps: d?.photos ?? [] }];
  const order = sections.flatMap((s) => s.ps.map((p) => p.id));
  const cols = !narrow && !!d?.groups && d.groups.length <= 6;
  const stale = !!d && d.q !== query; // new picks, answer not back yet: the old results stay, dimmed
  useFlip(box, d, `${narrow}/${cols && d!.groups!.length}`);

  return (
    <main className="page explore">
      <ViewTabs cur="explore" />
      {picked.length > 0 && (
        <div className="chips epicked" aria-label="Showing photos with">
          {picked.map(({ k, v, name }) => <button key={k + v} className="chip on" onClick={() => toggle(k, v)} aria-label={`Remove ${name}`}>{name} ✕</button>)}
          {picked.length > 1 && <button className="chip" onClick={() => go(new URLSearchParams(group ? { group } : {}))}>Clear all</button>}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {error ? null : !d ? <p className="empty">Loading…</p> : (
        <div className={stale ? "stale" : undefined} aria-busy={stale}>
          <div className={narrow ? "erows" : "ecloud"}>
            {kinds.map(([k, kl]) => {
              const fs = open(k);
              if (!fs.length) return null;
              const all = more.includes(k);
              return (
                <div key={k} className={"ekind" + (all ? " all" : "")}>
                  <span className="eklabel">{kl}</span>
                  <div className="echips">
                    <Capped limit={ROW} btn="chip ec" onToggle={(o) => setMore(o ? [...more, k] : more.filter((x) => x !== k))} items={fs.map((f) => (
                      <button key={f.id} className={"chip ec" + (narrow ? "" : ` s${size(f.n)}`)} onClick={() => toggle(k, f.id)} aria-label={`${nameOf(k, f.id)}, ${plural(f.n, "photo")}`}>
                        {nameOf(k, f.id)} <span className="n">{f.n}</span>
                      </button>
                    ))} />
                  </div>
                </div>
              );
            })}
            {(hidden || (narrow && moreKinds)) && <button className="chip emore" aria-expanded={moreKinds} onClick={() => setMoreKinds(!moreKinds)}>{moreKinds ? "Fewer filters" : "More filters"}</button>}
          </div>
          <div className="etools">
            <span className="sub">{stale ? "Loading…" : d.total > d.photos.length ? `Showing ${d.photos.length.toLocaleString()} of ${d.total.toLocaleString()} — narrow it down` : plural(d.total, "photo")}</span>
            {!admin ? null : narrow ? (
              <select className={"chip" + (group ? " on" : "")} aria-label="Group by" value={group} onChange={(e) => setGroup(e.target.value)}>
                {GROUPS.map((g) => <option key={g} value={g}>Group by: {g || "none"}</option>)}
              </select>
            ) : (
              <div className="chips" role="group" aria-label="Group by">
                <span className="sub">Group by:</span>
                {GROUPS.map((g) => <button key={g} className={"chip" + (group === g ? " on" : "")} aria-pressed={group === g} onClick={() => setGroup(g)}>{g || "none"}</button>)}
              </div>
            )}
          </div>
          {!d.total && <p className="empty">No photos have all of these.</p>}
          <div ref={box} className={cols ? "ecols" : undefined} style={cols ? { gridTemplateColumns: `repeat(${d.groups!.length}, minmax(0, 1fr))` } : undefined}>
            {sections.map((s) => (
              <section key={s.key}>
                {s.label && <h3>{s.label} <span className="sub">· {plural(s.ps.length, "photo")}</span></h3>}
                <div className="grid strip">
                  {s.ps.map((p) => (
                    <button key={p.id} data-id={`${s.key}/${p.id}`} className="cell cap" onClick={() => { setPhotoList(order); location.hash = `#/photo/${p.id}`; }} aria-label="Open photo">
                      <TileBody p={p} />
                    </button>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}
    </main>
  );
}
