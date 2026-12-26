// #14 timeline and map. The map draws only the family's own places as dots (SVG, no map tiles), so no map
// company learns which places the family has; positions are typed in by a person, never looked up.
import { useEffect, useRef, useState } from "react";
import { api, displayNames, imgUrl, placeName, plural, setPhotoList, useMe, type ImgInfo, type ListMeta } from "./api";
import { TileBody } from "./Details";
import { Blur } from "./Sensitive";

type TPhoto = ImgInfo & ListMeta & { year_lo: number; year_hi: number };

const mid = (p: TPhoto) => (p.year_lo + p.year_hi) / 2;
const decadeOf = (p: TPhoto) => Math.floor(mid(p) / 10) * 10;

const VIEWS: [string, string, string][] = [["recent", "#/photos", "Recent"], ["timeline", "#/timeline", "Timeline"], ["map", "#/map", "Map"], ["year", "#/year", "By year"], ["explore", "#/explore", "Explore"]];

/** #7: every Photos view in one row, on all five pages. */
export function ViewTabs({ cur }: { cur: "recent" | "timeline" | "map" | "explore" | "year" }) {
  return (
    <nav className="seg viewtabs" aria-label="Ways to see the photos">
      {VIEWS.map(([k, href, label]) => <a key={k} className={cur === k ? "on" : undefined} href={href} aria-current={cur === k ? "page" : undefined}>{label}</a>)}
    </nav>
  );
}

export function Timeline() {
  const [d, setD] = useState<{ photos: TPhoto[]; undated: number } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<{ photos: TPhoto[]; undated: number }>("GET", "/api/timeline").then(setD).catch((e) => setError(`Could not load the timeline (${e.message})`));
  }, []);
  if (error) return <main className="page"><ViewTabs cur="timeline" /><p className="error">{error}</p></main>;
  if (!d) return <main className="page"><ViewTabs cur="timeline" /><p className="empty">Loading…</p></main>;

  // one grid per decade, in date order; a range sits at its middle and its tile shows the range
  const decades = new Map<number, TPhoto[]>();
  for (const p of d.photos) decades.set(decadeOf(p), [...(decades.get(decadeOf(p)) ?? []), p]);
  const all = d.photos.map((p) => p.id);
  return (
    <main className="page tline">
      <ViewTabs cur="timeline" />
      {decades.size > 1 && (
        <nav className="chips decades" aria-label="Jump to a decade">
          {[...decades.keys()].map((y) => <a key={y} className="chip" href={`#/timeline`} onClick={(e) => { e.preventDefault(); document.getElementById(`dec-${y}`)?.scrollIntoView({ behavior: "smooth" }); }}>{y}s</a>)}
        </nav>
      )}
      {!d.photos.length && <p className="empty">No dated photos yet.</p>}
      {[...decades].map(([y, ps]) => (
        <section key={y} id={`dec-${y}`}>
          <h3>{y}s <span className="sub">· {plural(ps.length, "photo")}</span></h3>
          <div className="grid strip">
            {ps.map((p) => (
              <button key={p.id} className="cell cap" onClick={() => { setPhotoList(all); location.hash = `#/photo/${p.id}`; }} aria-label="Open photo">
                <TileBody p={p} />
              </button>
            ))}
          </div>
        </section>
      ))}
      {d.undated > 0 && <p className="hint">{plural(d.undated, "photo")} with no date yet {d.undated === 1 ? "isn't" : "aren't"} on the timeline.</p>}
    </main>
  );
}

type MapPlace = { id: string; name: string | null; city: string | null; state: string | null; country: string | null; lat: number | null; lon: number | null; photo_count: number; cover: (ImgInfo & { sensitive?: boolean | number }) | null };

/** "30.55, -88.17" (or with a space) as numbers; null when it doesn't read as a position. */
function parsePos(s: string): { lat: number; lon: number } | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s);
  if (!m) return null;
  const lat = Number(m[1]), lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

/** #17: a place's map position, typed in by hand on the place's page (never looked up, so addresses don't go to a map company). */
export function PositionEditor({ id, lat, lon, onSaved }: { id: string; lat: number | null; lon: number | null; onSaved: () => void }) {
  const [pos, setPos] = useState<string | null>(null); // null: not editing
  const [error, setError] = useState("");
  async function save(clear = false) {
    const p = clear ? { lat: null, lon: null } : parsePos(pos ?? "");
    if (!p) return setError("Type the position as two numbers, like 30.55, -88.17");
    try {
      await api("PUT", `/api/places/${id}/position`, p);
      setPos(null);
      setError("");
      onSaved();
    } catch (e) {
      setError(`Could not save (${(e as Error).message})`);
    }
  }
  return pos === null ? (
    <button className="big" onClick={() => setPos(lat !== null ? `${lat}, ${lon}` : "")}>{lat !== null ? "Move on the map" : "Put on the map"}</button>
  ) : (
    <>
      <p className="hint">In a maps app, press and hold the spot and copy its two numbers.</p>
      <div className="row">
        <input aria-label="Position" placeholder="30.55, -88.17" value={pos} onChange={(e) => setPos(e.target.value)} autoFocus />
        <button className="big primary" onClick={() => save()}>Save</button>
        {lat !== null && <button className="big" onClick={() => save(true)}>Remove</button>}
        <button className="big" onClick={() => { setPos(null); setError(""); }}>Cancel</button>
      </div>
      {error && <p className="error">{error}</p>}
    </>
  );
}

const W = 360, H = 300, PAD = 28;

export function PlaceMap() {
  const [places, setPlaces] = useState<MapPlace[] | null>(null);
  const [error, setError] = useState("");
  const [pick, setPick] = useState<string | null>(null);
  const admin = useMe()?.role === "admin";
  // #40: year range and person, kept in the hash (#/map?from=1970&to=1979&person=<id>) so the view can be linked
  const q = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const num = (k: string) => (/^\d{4}$/.test(q.get(k) ?? "") ? Number(q.get(k)) : null);
  const [span, setSpan] = useState<{ min: number; max: number } | null>(null);
  const [a0, b0] = [num("from"), num("to")];
  const swap = a0 !== null && b0 !== null && a0 > b0;
  const [from, setFrom] = useState<number | null>(swap ? b0 : a0);
  const [to, setTo] = useState<number | null>(swap ? a0 : b0);
  const [who, setWho] = useState(q.get("person") ?? "");
  const [people, setPeople] = useState<{ id: string; display_name: string; birth_year?: number | null; relation_to_me?: string | null; confirmed_count?: number }[]>([]);
  const lo = Math.max(span?.min ?? 0, from ?? 0), hi = Math.min(span?.max ?? 9999, to ?? 9999);
  const yearsOn = !!span && (lo > span.min || hi < span.max);
  const filtered = !!who || yearsOn;
  const latest = useRef(0);
  const load = () => {
    const p = new URLSearchParams();
    if (from !== null && (!span || from > span.min)) p.set("from", String(from));
    if (to !== null && (!span || to < span.max)) p.set("to", String(to));
    if (who) p.set("person", who);
    const s = p.toString();
    history.replaceState(null, "", `#/map${s ? `?${s}` : ""}`);
    const mine = ++latest.current; // a slower, older response must not overwrite a newer one
    return api<{ places: MapPlace[]; years: { min: number; max: number } | null }>("GET", `/api/map${s ? `?${s}` : ""}`)
      .then((r) => { if (mine === latest.current) { setPlaces(r.places); setSpan(r.years); } }).catch((e) => { if (mine === latest.current) setError(`Could not load the map (${e.message})`); });
  };
  useEffect(() => { api<typeof people>("GET", "/api/people").then(setPeople).catch(() => {}); }, []);
  useEffect(() => { const t = setTimeout(load, 150); return () => clearTimeout(t); }, [from, to, who]);

  const on = (places ?? []).filter((p) => p.lat !== null && p.lon !== null) as (MapPlace & { lat: number; lon: number })[];
  const off = (places ?? []).filter((p) => p.lat === null);
  // equirectangular, longitudes shrunk by the cosine of the middle latitude, fitted to the places shown
  const lats = on.map((p) => p.lat), lons = on.map((p) => p.lon);
  const [la0, la1] = [Math.min(...lats) - 0.05, Math.max(...lats) + 0.05];
  const [lo0, lo1] = [Math.min(...lons) - 0.05, Math.max(...lons) + 0.05];
  const k = Math.cos((((la0 + la1) / 2) * Math.PI) / 180);
  const scale = Math.min((W - 2 * PAD) / ((lo1 - lo0) * k), (H - 2 * PAD) / (la1 - la0));
  const xy = (p: { lat: number; lon: number }) => [W / 2 + (p.lon - (lo0 + lo1) / 2) * k * scale, H / 2 - (p.lat - (la0 + la1) / 2) * scale];
  const picked = on.find((p) => p.id === pick);
  const shown = people.filter((p) => (p.confirmed_count ?? 1) > 0 || p.id === who);
  const label = displayNames(people); // from everyone, not just those listed (#8)

  return (
    <main className="page">
      <ViewTabs cur="map" />
      {error && <p className="error">{error}</p>}
      {!places ? <p className="empty">Loading…</p> : (
        <>
          {on.length > 0 ? (
            <svg className="placemap" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Map of family places">
              {on.map((p) => {
                const [x, y] = xy(p);
                const r = 5 + Math.min(10, Math.sqrt(p.photo_count) * 2);
                return (
                  <g key={p.id} className={"pin" + (p.id === pick ? " on" : "") + (filtered && !p.photo_count ? " dim" : "")} onClick={() => setPick(p.id)} role="button" aria-label={placeName(p)}>
                    <circle cx={x} cy={y} r={r} />
                    <text x={x} y={y - r - 4} textAnchor="middle">{placeName(p)}{filtered ? ` (${p.photo_count})` : ""}</text>
                  </g>
                );
              })}
            </svg>
          ) : <p className="empty">No places on the map yet. Open a place to put it on the map.</p>}
          <div className="mapfilter">
            {span && <>
              <label>From {lo}<input type="range" min={span.min} max={span.max} value={lo} onChange={(e) => { const v = Number(e.target.value); setFrom(v); if (v > hi) setTo(v); }} /></label>
              <label>To {hi}<input type="range" min={span.min} max={span.max} value={hi} onChange={(e) => { const v = Number(e.target.value); setTo(v); if (v < lo) setFrom(v); }} /></label>
            </>}
              <select className={"chip" + (who ? " on" : "")} aria-label="Person" value={who} onChange={(e) => setWho(e.target.value)}>
                <option value="">Everyone</option>
                {shown.map((p) => <option key={p.id} value={p.id}>{label.get(p.id)}</option>)}
            </select>
          </div>
          <p className="hint">Positions are typed in by hand, so family addresses stay private.</p>
          {picked && (
            <div className="card">
              <strong><a href={`#/places/${picked.id}`}>{placeName(picked)}</a></strong>
              <p className="sub">{plural(picked.photo_count, "photo")}</p>
              {filtered && picked.photo_count > 0 && (!yearsOn || Math.floor(lo / 10) === Math.floor(hi / 10)) && <p className="sub"><a href={`#/explore?place=${picked.id}${who ? `&person=${who}` : ""}${yearsOn ? `&decade=${Math.floor(lo / 10) * 10}` : ""}`}>See them in Explore</a></p>}
              {picked.cover && <a href={`#/places/${picked.id}`}><Blur on={!!picked.cover.sensitive} box><img className="mapcover" src={imgUrl("thumb", picked.cover)} alt="" style={{ transform: `rotate(${picked.cover.rotation}deg)` }} /></Blur></a>}
            </div>
          )}
          {admin && off.length > 0 && <>{/* a chore: each place's page has "Put on the map" */}
            <h3>Not on the map yet</h3>
            <ul className="maplist">
              {off.map((p) => (
                <li key={p.id}>
                  <div><a href={`#/places/${p.id}`}>{placeName(p)}</a><span className="sub"> · {[p.city, p.state].filter(Boolean).join(", ")} · {plural(p.photo_count, "photo")}</span></div>
                </li>
              ))}
            </ul>
          </>}
        </>
      )}
    </main>
  );
}
