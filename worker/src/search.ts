// Keyword search over what the app knows about each photo (SPEC §10 override 2026-12-22).
// Every word must match: captions, descriptions, places, events, tags and text read from the print,
// people tagged in it (confirmed, auto or suggested), the batch title and the photo's note.
// A four-digit year ("1985") or a decade ("1980s") matches photos whose date range overlaps it.
// Filter chips (#37) narrow the same search and work with or without words: starred=1 (this user's stars),
// unnamed=1 (a face still to name), person=<id> (a confirmed or auto-tagged face), decade=1980 (date range overlaps).
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { liveAssertions, resolve, withListFields } from "./shown";
import { notHidden } from "./visibility";

const TEXT_FIELDS = ["caption", "description", "place", "event", "occasion", "scene", "setting", "tags", "visible_text", "back_text", "category"];
const MAX_Q = 200;
const ID_RE = /^[0-9A-Z]{26}$/;

const flatten = (v: unknown): string =>
  v == null ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.map(flatten).join(" ") : typeof v === "object" ? Object.values(v as object).map(flatten).join(" ") : String(v);
const yearOf = (v: unknown) => (typeof v === "string" && /^\d{4}/.test(v) ? Number(v.slice(0, 4)) : null);

export const search = new Hono<HEnv>();

/** Search filters as the query string gives them (also a smart gallery's saved filters, #30). */
export type Filters = { q?: string; starred?: boolean; unnamed?: boolean; person?: string | null; decade?: string | null };

/** The filters from a query string or a saved object; null when a filter is bad. */
export function parseFilters(f: Record<string, unknown>): Filters | null {
  const q = typeof f.q === "string" ? f.q.trim().slice(0, MAX_Q) : "";
  const person = typeof f.person === "string" && f.person ? f.person : null;
  const decade = f.decade == null || f.decade === "" ? null : String(f.decade);
  if ((person && !ID_RE.test(person)) || (decade && !/^\d{3}0$/.test(decade))) return null;
  const on = (v: unknown) => v === true || v === "1";
  return { q, starred: on(f.starred), unnamed: on(f.unnamed), person, decade };
}

/**
 * Front photos matching every filter, newest first (stars are `email`'s); null when there are no filters at all.
 * `only` limits the search to these ids (a gallery checking one photo needs no library scan).
 */
export async function findPhotos(db: D1Database, f: Filters, email: string, only?: string[]) {
  const words = (f.q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10);
  const { starred, unnamed } = f;
  const person = f.person || null;
  const decade = f.decade ? Number(f.decade) : null;
  if (!words.length && !starred && !unnamed && !person && decade === null) return null;
  let where = "";
  const args: string[] = [];
  if (starred) { where += " AND p.id IN (SELECT photo_id FROM stars WHERE email = ?)"; args.push(email); }
  if (unnamed) where += " AND p.unidentified_count > 0";
  if (person) { where += " AND p.id IN (SELECT photo_id FROM faces WHERE person_id = ? AND status IN ('confirmed','auto'))"; args.push(person); }
  if (only) { where += " AND p.id IN (SELECT value FROM json_each(?))"; args.push(JSON.stringify(only)); }
  const { results: photos } = await db.prepare(
    `SELECT p.id, p.ready_at, p.rotation, p.copies_v, p.batch_id, p.faces_total, p.identified_count, p.unidentified_count, p.ignored_count,
            p.enrich_status, p.note, b.title AS batch_title
       FROM photos p LEFT JOIN batches b ON b.id = p.batch_id
      WHERE p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notHidden("p")}${where}`,
  ).bind(...args).all<{ id: string; ready_at: number; note: string | null; batch_title: string | null; [k: string]: unknown }>();
  const ids = photos.map((p) => p.id);
  const shown = resolve(await liveAssertions(db, ids, [...TEXT_FIELDS, "date_earliest", "date_latest"]));
  const { results: names } = await db.prepare(
    `SELECT f.photo_id, pe.display_name, pe.full_name, pe.nicknames FROM faces f JOIN people pe ON pe.id = f.person_id
      WHERE f.status IN ('confirmed','auto','suggested') AND f.photo_id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(ids)).all<{ photo_id: string; display_name: string; full_name: string | null; nicknames: string | null }>();
  const people = new Map<string, string[]>();
  for (const n of names) {
    const l = people.get(n.photo_id) ?? [];
    l.push(n.display_name, n.full_name ?? "", flatten((() => { try { return JSON.parse(n.nicknames ?? "null"); } catch { return null; } })()));
    people.set(n.photo_id, l);
  }
  const hits = photos.filter((p) => {
    const s = shown.get(p.id) ?? {};
    const text = [p.note ?? "", p.batch_title ?? "", ...(people.get(p.id) ?? []), ...TEXT_FIELDS.map((f) => flatten(s[f]?.value))].join(" ").toLowerCase();
    const lo = yearOf(s.date_earliest?.value) ?? yearOf(s.date_latest?.value);
    const hi = yearOf(s.date_latest?.value) ?? lo;
    if (decade !== null && (lo === null || hi === null || lo > decade + 9 || hi < decade)) return false;
    return words.every((w) => {
      const y = /^(\d{4})$/.exec(w), d = /^(\d{3})0'?s$/.exec(w);
      if ((y || d) && lo !== null && hi !== null) {
        const a = y ? Number(y[1]) : Number(d![1]) * 10, b = y ? a : a + 9;
        if (lo <= b && hi >= a) return true;
      }
      return text.includes(w);
    });
  });
  hits.sort((a, b) => b.ready_at - a.ready_at);
  return hits.map(({ note, batch_title, ...p }) => p as typeof p & { id: string });
}

search.get("/search", async (c) => {
  const f = parseFilters(c.req.query());
  if (!f) return c.json({ error: "bad filter" }, 400);
  const hits = await findPhotos(c.env.DB, f, c.get("email"));
  if (!hits) return c.json({ photos: [] });
  return c.json({ photos: await withListFields(c.env.DB, hits.slice(0, 500)), total: hits.length });
});
