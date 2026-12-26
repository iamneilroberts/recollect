// Explore: a cloud of the people, decades, places, events, tags and batches in the photos, sized by how many photos
// each is in. Tapping one narrows the photos to those matching every pick (kept in the URL) and the counts follow.
// Phones get one scrolling row per kind instead of the cloud.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, plural, setPhotoList, type ImgInfo, type ListMeta } from "./api";
import { TileBody } from "./Details";
import { ViewTabs } from "./Timeline";

type Kind = "person" | "decade" | "place" | "event" | "tag" | "batch";
type Facet = { id: string; name: string; n: number };
type Res = { facets: Record<Kind, Facet[]>; photos: (ImgInfo & ListMeta)[]; total: number; groups?: { key: string | null; label: string; photo_ids: string[] }[] };

const KINDS: [Kind, string][] = [["person", "People"], ["decade", "Decades"], ["place", "Places"], ["event", "Events"], ["tag", "Tags"], ["batch", "Batches"]];
const GROUPS = ["", "decade", "person", "place", "event"];
const ROW = 20; // chips in a phone row before "More…"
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

/** Tiles glide from where they were to where they are now (FLIP); new ones fade in. Off for reduced motion. */
function useFlip(box: React.RefObject<HTMLElement | null>, dep: unknown) {
  const last = useRef(new Map<string, DOMRect>());
  useLayoutEffect(() => {
    const els = [...(box.current?.querySelectorAll<HTMLElement>("[data-id]") ?? [])];
    const next = new Map(els.map((el) => [el.dataset.id!, el.getBoundingClientRect()]));
    if (last.current.size && !matchMedia("(prefers-reduced-motion: reduce)").matches)
      for (const el of els) {
        const a = last.current.get(el.dataset.id!), b = next.get(el.dataset.id!)!;
        if (!a) el.animate([{ opacity: 0 }, { opacity: 1 }], 250);
        else if (a.left !== b.left || a.top !== b.top)
          el.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: "none" }], { duration: 300, easing: "ease-out" });
      }
    last.current = next;
  }, [dep]);
}

export function Explore({ query }: { query: string }) {
  const [d, setD] = useState<Res | null>(null);
  const [error, setError] = useState("");
  const [more, setMore] = useState<Kind[]>([]);
  const narrow = useNarrow();
  const box = useRef<HTMLDivElement>(null);
  useFlip(box, d);
  useEffect(() => {
    let live = true;
    api<Res>("GET", `/api/explore?${query}`).then((r) => { if (live) { setD(r); setError(""); } }).catch((e) => live && setError(`Could not load (${e.message})`));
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
  const picked = KINDS.flatMap(([k]) => params.getAll(k).map((v) => ({ k, v, name: d?.facets[k]?.find((f) => f.id === v)?.name ?? v })));
  const open = (k: Kind) => d!.facets[k].filter((f) => f.n > 0 && !params.getAll(k).includes(f.id));
  const max = d ? Math.max(2, ...KINDS.flatMap(([k]) => d.facets[k].map((f) => f.n))) : 2;
  const size = (n: number) => Math.min(4, 1 + Math.floor((3 * Math.log(n)) / Math.log(max)));

  const byId = new Map(d?.photos.map((p) => [p.id, p]));
  const sections = d?.groups ? d.groups.map((g) => ({ key: g.key ?? "", label: g.label, ps: g.photo_ids.map((i) => byId.get(i)!) })) : [{ key: "", label: null, ps: d?.photos ?? [] }];
  const order = sections.flatMap((s) => s.ps.map((p) => p.id));
  const cols = !narrow && d?.groups && d.groups.length <= 6;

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
      {!d ? <p className="empty">Loading…</p> : (
        <>
          <div className={narrow ? "erows" : "ecloud"}>
            {KINDS.map(([k, label]) => {
              const fs = open(k);
              if (!fs.length) return null;
              const all = !narrow || more.includes(k);
              return (
                <div key={k} className={"ekind" + (all ? " all" : "")}>
                  <span className="eklabel">{label}</span>
                  <div className="echips">
                    {(all ? fs : fs.slice(0, ROW)).map((f) => (
                      <button key={f.id} className={`chip ec s${size(f.n)}`} onClick={() => toggle(k, f.id)} aria-label={`${f.name}, ${plural(f.n, "photo")}`}>
                        {f.name} <span className="n">{f.n}</span>
                      </button>
                    ))}
                    {!all && fs.length > ROW && <button className="chip ec" onClick={() => setMore([...more, k])}>More…</button>}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="etools">
            <span className="sub">{d.total > d.photos.length ? `Showing ${d.photos.length.toLocaleString()} of ${d.total.toLocaleString()} — narrow it down` : plural(d.total, "photo")}</span>
            {narrow ? (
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
        </>
      )}
    </main>
  );
}
