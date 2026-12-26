// "This year in the family": the photos dated in or overlapping one year, who is in them (with their age that year),
// where and which events. Only listed photos (FRONT: ready, not discarded, not a back, not hidden) are read, so a
// hidden photo is never in a count, a name or the photos. A photo whose dates span more than the year is "maybe";
// one whose span is wider than MAX_MAYBE_SPAN years (a broad batch guess) is left out, so it doesn't flood every year.
import { Hono } from "hono";
import { FRONT } from "./albums";
import type { HEnv } from "./batches";
import { liveAssertions, resolve, withListFields } from "./shown";

export const MAX_YEAR_PHOTOS = 600;
export const MAX_MAYBE_SPAN = 10;
const yearOf = (v: unknown) => (typeof v === "string" && /^\d{4}/.test(v) ? Number(v.slice(0, 4)) : null);

export const yearApi = new Hono<HEnv>();

/** `pick=random` or `pick=top` (default) chooses the year when none is in the path. */
async function yearPage(c: any, wanted: number | null) {
  const db = c.env.DB as D1Database;
  const { results: rows } = await db.prepare(
    `SELECT p.id, p.ready_at, p.rotation, p.copies_v FROM photos p WHERE ${FRONT}`,
  ).all<{ id: string; ready_at: number; rotation: number; copies_v: number }>();
  const [shown, faces] = await Promise.all([
    liveAssertions(db, rows.map((r) => r.id), ["date_earliest", "date_latest", "place", "event"]).then(resolve),
    db.prepare(
      `SELECT DISTINCT f.photo_id, f.person_id, pe.display_name, pe.birth_year, pe.death_year FROM faces f JOIN people pe ON pe.id = f.person_id JOIN photos p ON p.id = f.photo_id
        WHERE f.status = 'confirmed' AND ${FRONT}`,
    ).all<{ photo_id: string; person_id: string; display_name: string; birth_year: number | null; death_year: number | null }>(),
  ]);
  const dated = rows.flatMap((r) => {
    const s = shown.get(r.id) ?? {};
    const lo = yearOf(s.date_earliest?.value) ?? yearOf(s.date_latest?.value);
    const hi = yearOf(s.date_latest?.value) ?? lo;
    if (lo === null || hi === null || Math.abs(hi - lo) > MAX_MAYBE_SPAN) return [];
    return [{ row: r, lo: Math.min(lo, hi), hi: Math.max(lo, hi), date: String(s.date_earliest?.value ?? ""), place: s.place?.ref_id as string | undefined, event: s.event?.ref_id as string | undefined }];
  });
  // every year with photos, for the picker and prev/next; the default and random pick prefer years with exactly dated photos
  const perYear = new Map<number, number>(), exact = new Set<number>();
  for (const p of dated) {
    for (let y = p.lo; y <= p.hi; y++) perYear.set(y, (perYear.get(y) ?? 0) + 1);
    if (p.lo === p.hi) exact.add(p.lo);
  }
  const years = [...perYear].map(([year, n]) => ({ year, n })).sort((a, b) => a.year - b.year);
  const pool = exact.size ? years.filter((y) => exact.has(y.year)) : years;
  const pick = c.req.query("pick");
  const year = wanted ?? (pool.length ? (pick === "random" ? pool[Math.floor(Math.random() * pool.length)].year : [...pool].sort((a, b) => b.n - a.n || b.year - a.year)[0].year) : new Date().getUTCFullYear());
  const prev = [...years].reverse().find((y) => y.year < year)?.year ?? null;
  const next = years.find((y) => y.year > year)?.year ?? null;

  const hits = dated.filter((p) => p.lo <= year && year <= p.hi)
    .map((p) => ({ ...p, maybe: !(p.lo === year && p.hi === year) }))
    .sort((a, b) => Number(a.maybe) - Number(b.maybe) || a.date.localeCompare(b.date) || a.row.ready_at - b.row.ready_at);
  const inYear = new Set(hits.map((h) => h.row.id));

  const tally = (ids: (string | undefined)[]) => { const n = new Map<string, number>(); for (const i of ids) if (i) n.set(i, (n.get(i) ?? 0) + 1); return n; };
  const ppl = new Map<string, { id: string; name: string; birth_year: number | null; death_year: number | null; n: number }>();
  for (const f of faces.results) if (inYear.has(f.photo_id)) {
    const cur = ppl.get(f.person_id) ?? { id: f.person_id, name: f.display_name, birth_year: f.birth_year, death_year: f.death_year, n: 0 };
    cur.n++; ppl.set(f.person_id, cur);
  }
  const placeN = tally(hits.map((h) => h.place)), eventN = tally(hits.map((h) => h.event));
  const [places, events] = await Promise.all([
    db.prepare("SELECT id, COALESCE(name, city) AS name FROM places WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify([...placeN.keys()])).all<{ id: string; name: string | null }>(),
    db.prepare("SELECT id, name FROM events WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify([...eventN.keys()])).all<{ id: string; name: string }>(),
  ]);
  const byN = (a: { n: number; name: string }, b: { n: number; name: string }) => b.n - a.n || a.name.localeCompare(b.name);
  const limit = Number(c.req.query("limit")) || MAX_YEAR_PHOTOS;
  const shownHits = hits.slice(0, Math.min(Math.max(1, limit), MAX_YEAR_PHOTOS));
  const maybe = new Map(shownHits.map((h) => [h.row.id, h.maybe]));
  const photos = (await withListFields(db, shownHits.map((h) => h.row))).map((p) => ({ ...p, maybe: maybe.get(p.id)! }));
  return c.json({
    year, prev, next, years, total: hits.length, photos,
    people: [...ppl.values()].map(({ birth_year, death_year, ...p }) => ({ ...p, age: birth_year !== null && year >= birth_year && (death_year === null || year <= death_year) ? year - birth_year : null })).sort(byN),
    places: places.results.filter((p) => p.name).map((p) => ({ id: p.id, name: p.name!, n: placeN.get(p.id)! })).sort(byN),
    events: events.results.map((e) => ({ ...e, n: eventN.get(e.id)! })).sort(byN),
  });
}

yearApi.get("/year", (c) => yearPage(c, null));
yearApi.get("/year/:y", (c) => {
  const y = c.req.param("y");
  return /^\d{4}$/.test(y) ? yearPage(c, Number(y)) : c.json({ error: "bad year" }, 400);
});
