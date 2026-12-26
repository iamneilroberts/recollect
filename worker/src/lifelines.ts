// Lifelines: one bar per person, with their photos placed by year. A photo counts for a person only through a confirmed
// face, and only if it is listed (ready front, not hidden), like Connections. Sensitive photos are flagged (blurred in the app).
import { Hono } from "hono";
import { FRONT } from "./albums";
import type { HEnv } from "./batches";
import { photoYears } from "./faces";
import { isSensitive } from "./visibility";

export const lifelinesApi = new Hono<HEnv>();

lifelinesApi.get("/lifelines", async (c) => {
  const db = c.env.DB;
  const [people, seen] = await Promise.all([
    db.prepare("SELECT id, display_name AS name, birth_year, death_year FROM people").all<any>(),
    db.prepare(
      `SELECT DISTINCT f.person_id, p.id AS photo_id, p.copies_v, p.rotation, ${isSensitive("p")} AS sens
       FROM faces f JOIN photos p ON p.id = f.photo_id
       WHERE f.status = 'confirmed' AND f.person_id IS NOT NULL AND ${FRONT}`,
    ).all<any>(),
  ]);
  const years = await photoYears(db, [...new Set(seen.results.map((r) => r.photo_id as string))]);
  const photos = new Map<string, { id: string; copies_v: number; rotation: number; sensitive: boolean; year_lo: number; year_hi: number; person_ids: string[] }>();
  for (const r of seen.results) {
    const y = years.get(r.photo_id);
    if (y?.year_lo == null || y.year_hi == null) continue;
    const p = photos.get(r.photo_id) ?? { id: r.photo_id, copies_v: r.copies_v, rotation: r.rotation, sensitive: !!r.sens, year_lo: y.year_lo, year_hi: y.year_hi, person_ids: [] as string[] };
    p.person_ids.push(r.person_id);
    photos.set(r.photo_id, p);
  }
  const dated = new Set([...photos.values()].flatMap((p) => p.person_ids));
  // people with no birth year and no dated photo have nothing to draw: counted, not listed
  const shown = people.results.filter((p) => p.birth_year != null || dated.has(p.id));
  return c.json({
    people: shown.map((p) => ({ id: p.id, name: p.name, birth_year: p.birth_year, death_year: p.death_year })),
    photos: [...photos.values()],
    not_shown: people.results.length - shown.length,
  });
});
