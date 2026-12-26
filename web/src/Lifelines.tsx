// Lifelines: one bar per person from birth to today (or death), with their photos placed by year. Hover or tap a year
// to see who was alive and how old. A person with no birth year starts at their earliest photo (dashed, "birth year unknown").
import { useEffect, useMemo, useState } from "react";
import { api, imgUrl, plural, setPhotoList } from "./api";
import { PeopleViews } from "./PeopleViews";
import { RecordTabs } from "./Records";
import { Blur } from "./Sensitive";
import "./lifelines.css";

type Person = { id: string; name: string; birth_year: number | null; death_year: number | null };
type Pic = { id: string; copies_v: number; rotation: number; sensitive: boolean; year_lo: number; year_hi: number; person_ids: string[] };
type Data = { people: Person[]; photos: Pic[]; not_shown: number };

const PX = 14; // pixels per year
const LABEL = 120; // width of the sticky name column

export function Lifelines() {
  const [d, setD] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [yr, setYr] = useState<number | null>(null);
  const [peek, setPeek] = useState<string | null>(null); // "person|photo" whose thumbnail is showing
  useEffect(() => { api<Data>("GET", "/api/lifelines").then(setD).catch((e) => setError(String(e.message ?? e))); }, []);

  const rows = useMemo(() => {
    if (!d) return null;
    const now = new Date().getFullYear();
    const mine = new Map<string, Pic[]>();
    for (const p of d.photos) for (const id of p.person_ids) mine.set(id, [...(mine.get(id) ?? []), p]);
    const list = d.people.map((p) => {
      const pics = (mine.get(p.id) ?? []).sort((a, b) => a.year_lo - b.year_lo);
      const first = pics.length ? Math.min(...pics.map((x) => x.year_lo)) : now;
      const start = p.birth_year ?? first;
      const end = Math.max(p.death_year ?? now, start);
      return { p, pics, start, end, known: p.birth_year != null, first };
    });
    list.sort((a, b) => Number(!a.known) - Number(!b.known) || (a.known ? a.p.birth_year! - b.p.birth_year! : a.first - b.first) || a.p.name.localeCompare(b.p.name));
    const lo = Math.min(...list.map((r) => Math.min(r.start, ...r.pics.map((x) => x.year_lo))), now);
    return { list, lo: Math.floor(lo / 10) * 10, hi: now };
  }, [d]);

  if (error) return <main className="page"><p className="error">{error}</p></main>;
  const x = (year: number) => (year - rows!.lo) * PX;
  const width = rows ? (rows.hi - rows.lo + 1) * PX : 0;
  const alive = yr && rows ? rows.list.filter((r) => yr >= r.start && yr <= r.end) : [];
  const ticks = rows ? Array.from({ length: Math.floor((rows.hi - rows.lo) / 10) + 1 }, (_, i) => rows.lo + i * 10) : [];

  return (
    <main className="page">
      <RecordTabs cur="people" />
      <h2>People</h2>
      <PeopleViews cur="lifelines" />
      {!d || !rows ? <p className="sub">Loading…</p> : rows.list.length === 0 ? <p className="empty">No lifelines yet. Name people in photos and add dates to see them here.</p> : (
        <>
          <p className="sub ll-hint" aria-live="polite">
            {yr ? (alive.length ? <><strong>{yr}</strong>: {alive.map((r) => `${r.p.name}${r.known ? ` ${yr - r.p.birth_year!}` : " (age unknown)"}`).join(", ")}</> : <><strong>{yr}</strong>: no one yet</>)
              : "Hover or tap a year to see who was alive and how old."}
            {d.not_shown > 0 && <> · {plural(d.not_shown, "person", "people")} not shown (no birth year or dated photos)</>}
          </p>
          <div className="ll-scroll">
            <div className="ll" style={{ width: LABEL + width }}
              onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const v = Math.floor((e.clientX - r.left - LABEL) / PX) + rows.lo; setYr(v >= rows.lo && v <= rows.hi ? v : null); }}
              onPointerLeave={(e) => { if (e.pointerType === "mouse") setYr(null); }}>
              <div className="ll-row ll-axis">
                <span className="ll-name" />
                <span className="ll-track">{ticks.map((t) => <span key={t} className="ll-tick" style={{ left: x(t) }}>{t}</span>)}</span>
              </div>
              {rows.list.map((r) => (
                <div key={r.p.id} className="ll-row">
                  <a className="ll-name" href={`#/people/${r.p.id}`} title={r.known ? r.p.name : `${r.p.name}: birth year unknown`}>{r.p.name}{!r.known && <small> birth year unknown</small>}</a>
                  <span className="ll-track" style={{ width }}>
                    <span className={"ll-bar" + (r.known ? "" : " unk")} style={{ left: x(r.start), width: (r.end - r.start + 1) * PX }} />
                    {r.pics.map((pic, i) => {
                      const key = `${r.p.id}|${pic.id}`, range = pic.year_hi > pic.year_lo;
                      return (
                        <button key={pic.id} className={"ll-pic" + (range ? " range" : "")}
                          style={range ? { left: x(pic.year_lo), width: (pic.year_hi - pic.year_lo + 1) * PX } : { left: x(pic.year_lo) + PX / 2, top: 6 + (i % 3) * 5 }}
                          title={`${pic.year_lo}${range ? `–${pic.year_hi}` : ""}`} aria-label={`Photo from ${pic.year_lo}${range ? `–${pic.year_hi}` : ""}`}
                          onMouseEnter={() => setPeek(key)} onMouseLeave={() => setPeek(null)} onFocus={() => setPeek(key)} onBlur={() => setPeek(null)}
                          onClick={() => { setPhotoList(r.pics.map((q) => q.id)); location.hash = `#/photo/${pic.id}`; }}>
                          {peek === key && <span className="ll-peek"><Blur on={pic.sensitive}><img src={imgUrl("thumb", pic)} style={{ transform: `rotate(${pic.rotation}deg)` }} alt="" /></Blur></span>}
                        </button>
                      );
                    })}
                  </span>
                </div>
              ))}
              {yr && <span className="ll-cursor" style={{ left: LABEL + x(yr), width: PX }} />}
            </div>
          </div>
        </>
      )}
    </main>
  );
}
