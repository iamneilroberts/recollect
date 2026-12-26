// "This year in the family": one year's photos, who is in them (and how old they were), places and events. Photos
// whose dates only overlap the year are marked "maybe" and come after the sure ones.
import { useEffect, useState } from "react";
import { api, imgUrl, plural, setPhotoList, type ImgInfo, type ListMeta } from "./api";
import { Capped } from "./Capped";
import { TileBody } from "./Details";
import { Blur } from "./Sensitive";
import { ViewTabs } from "./Timeline";

type Row = { id: string; name: string; n: number };
export type YearData = {
  year: number; prev: number | null; next: number | null; years: { year: number; n: number }[]; total: number;
  photos: (ImgInfo & ListMeta & { maybe: boolean })[]; people: (Row & { age: number | null })[]; places: Row[]; events: Row[];
};

export function YearPage({ year }: { year: number | null }) {
  const [d, setD] = useState<YearData | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<YearData>("GET", `/api/year${year ? `/${year}` : ""}`).then(setD).catch((e) => setError(`Could not load that year (${e.message})`));
  }, [year]);
  if (error) return <main className="page"><ViewTabs cur="year" /><p className="error">{error}</p></main>;
  if (!d) return <main className="page"><ViewTabs cur="year" /><p className="empty">Loading…</p></main>;

  const go = (y: number | null) => y !== null && (location.hash = `#/year/${y}`);
  const all = d.photos.map((p) => p.id);
  const exploreDecade = `#/explore?decade=${Math.floor(d.year / 10) * 10}`;
  return (
    <main className="page yearpage">
      <ViewTabs cur="year" />
      <div className="yearnav">
        <button className="chip" disabled={d.prev === null} onClick={() => go(d.prev)} aria-label={d.prev === null ? "No earlier year" : `Go to ${d.prev}`}>‹ {d.prev ?? ""}</button>
        <h2>{d.year}</h2>
        <button className="chip" disabled={d.next === null} onClick={() => go(d.next)} aria-label={d.next === null ? "No later year" : `Go to ${d.next}`}>{d.next ?? ""} ›</button>
      </div>
      <p className="sub">{d.total ? plural(d.total, "photo") : "No photos from this year yet."} <a href={exploreDecade}>Explore the {Math.floor(d.year / 10) * 10}s</a></p>

      {d.people.length > 0 && (
        <section>
          <h3>Who was there</h3>
          <div className="chips">
            <Capped items={d.people.map((p) => <a key={p.id} className="chip" href={`#/people/${p.id}`}>{p.name}{p.age !== null && <span className="sub"> · age {p.age}</span>} <span className="n">{p.n}</span></a>)} />
          </div>
        </section>
      )}
      {d.places.length > 0 && (
        <section>
          <h3>Where</h3>
          <div className="chips"><Capped items={d.places.map((p) => <a key={p.id} className="chip" href={`#/places/${p.id}`}>{p.name} <span className="n">{p.n}</span></a>)} /></div>
        </section>
      )}
      {d.events.length > 0 && (
        <section>
          <h3>Events</h3>
          <div className="chips"><Capped items={d.events.map((e) => <a key={e.id} className="chip" href={`#/events/${e.id}`}>{e.name} <span className="n">{e.n}</span></a>)} /></div>
        </section>
      )}
      {d.photos.length > 0 && (
        <section>
          <h3>Photos</h3>
          <div className="grid strip">
            {d.photos.map((p) => (
              <button key={p.id} className="cell cap" onClick={() => { setPhotoList(all); location.hash = `#/photo/${p.id}`; }} aria-label={p.maybe ? "Open photo (maybe from this year)" : "Open photo"}>
                <TileBody p={p}>{p.maybe && <span className="badge">maybe</span>}</TileBody>
              </button>
            ))}
          </div>
        </section>
      )}
      {d.total > d.photos.length && <p className="hint">Showing {d.photos.length.toLocaleString()} of {d.total.toLocaleString()}.</p>}
    </main>
  );
}

/** Home card: a random year that has photos (a new one on each load), a few thumbnails and a link. */
export function YearCard() {
  const [d, setD] = useState<YearData | null>(null);
  useEffect(() => { api<YearData>("GET", "/api/year?pick=random&limit=6").then(setD).catch(() => {}); }, []);
  if (!d || !d.photos.length) return null;
  return (
    <section className="card yearcard" aria-label="This year in the family">
      <h3>This year in the family: {d.year}</h3>
      <div className="hstrip">
        {d.photos.slice(0, 6).map((p) => (
          <a key={p.id} className="cell" href={`#/photo/${p.id}`} aria-label="Open photo" onClick={() => setPhotoList(d.photos.map((x) => x.id))}>
            <Blur on={p.sensitive}><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" /></Blur>
          </a>
        ))}
      </div>
      <p className="sub"><a href={`#/year/${d.year}`}>See all {plural(d.total, "photo")} from {d.year}</a></p>
    </section>
  );
}
