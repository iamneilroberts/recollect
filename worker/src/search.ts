// Keyword search over what the app knows about each photo (SPEC §10 override 2026-12-22).
// Every word must match: captions, descriptions, places, events, tags and text read from the print,
// people tagged in it (confirmed, auto or suggested), the batch title and the photo's note.
// A four-digit year ("1985") or a decade ("1980s") matches photos whose date range overlaps it.
// Filter chips (#37) narrow the same search and work with or without words: starred=1 (this user's stars),
// unnamed=1 (a face still to name), person=<id> (a confirmed or auto-tagged face), decade=1980 (date range overlaps).
// Plain-language queries (#15, parsed here with simple rules, no AI): "kids at the lake in the 70s" drops filler words,
// turns "70s"/"seventies" into the decade filter, and lets each word match its everyday variants (kids: child, boy,
// toddler...; grandma: grandmother...). A person's relation ("my mother") counts as text of the photos they are in.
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

const STOP = new Set("a an and the at in on of with from to by for during around near about some all any show find me my our us their his her photo photos picture pictures pic pics image images".split(" "));
const DECADE_WORDS: Record<string, number> = { twenties: 1920, thirties: 1930, forties: 1940, fifties: 1950, sixties: 1960, seventies: 1970, eighties: 1980, nineties: 1990 };
const SYNONYMS = [
  ["kid", "kids", "child", "children", "boy", "boys", "girl", "girls", "toddler", "daughter"],
  ["baby", "babies", "infant", "newborn"],
  ["mom", "mother", "mum", "mama"],
  ["dad", "father", "papa"],
  ["grandma", "grandmother", "nana", "granny", "grandmom"],
  ["grandpa", "grandfather", "granddad", "grandad", "papaw"],
  ["christmas", "xmas"],
  ["birthday", "bday"],
  ["dog", "dogs", "puppy"],
  ["cat", "cats", "kitten"],
  ["house", "home"],
  ["beach", "shore", "seaside"],
];
const variantsOf = (w: string) => {
  const out = new Set([w]);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) out.add(w.slice(0, -1));
  for (const g of SYNONYMS) if (g.some((x) => out.has(x))) for (const x of g) out.add(x);
  return [...out];
};

/** Query words -> a decade (from "70s", "1970s", "seventies") and the words left, each with its variants. */
export function parseQuery(q: string) {
  const raw = q.toLowerCase().replace(/[^\p{L}\p{N}'\s-]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 10);
  let decade: number | null = null;
  const words: string[] = [];
  for (const w of raw) {
    const d2 = /^'?(\d)0'?s$/.exec(w), d4 = /^(\d{3})0'?s$/.exec(w);
    const d = d4 ? Number(d4[1]) * 10 : d2 ? (Number(d2[1]) >= 2 ? 1900 : 2000) + Number(d2[1]) * 10 : DECADE_WORDS[w] ?? null;
    if (d !== null && decade === null) decade = d;
    else if (!STOP.has(w)) words.push(w);
  }
  // a query made only of filler words still searches for them
  const kept = words.length || decade !== null ? words : raw;
  return { decade, words: kept, groups: kept.map(variantsOf) };
}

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
  const parsed = parseQuery(f.q ?? "");
  const { starred, unnamed } = f;
  const person = f.person || null;
  const decade = f.decade ? Number(f.decade) : null;
  if (!parsed.words.length && parsed.decade === null && !starred && !unnamed && !person && decade === null) return null;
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
    `SELECT f.photo_id, pe.display_name, pe.full_name, pe.nicknames, pe.relation_to_me FROM faces f JOIN people pe ON pe.id = f.person_id
      WHERE f.status IN ('confirmed','auto','suggested') AND f.photo_id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(ids)).all<{ photo_id: string; display_name: string; full_name: string | null; nicknames: string | null; relation_to_me: string | null }>();
  const people = new Map<string, string[]>();
  for (const n of names) {
    const l = people.get(n.photo_id) ?? [];
    l.push(n.display_name, n.full_name ?? "", n.relation_to_me ?? "", flatten((() => { try { return JSON.parse(n.nicknames ?? "null"); } catch { return null; } })()));
    people.set(n.photo_id, l);
  }
  const hits = photos.filter((p) => {
    const s = shown.get(p.id) ?? {};
    const text = [p.note ?? "", p.batch_title ?? "", ...(people.get(p.id) ?? []), ...TEXT_FIELDS.map((f) => flatten(s[f]?.value))].join(" ").toLowerCase();
    const lo = yearOf(s.date_earliest?.value) ?? yearOf(s.date_latest?.value);
    const hi = yearOf(s.date_latest?.value) ?? lo;
    for (const dec of [decade, parsed.decade])
      if (dec !== null && (lo === null || hi === null || lo > dec + 9 || hi < dec)) return false;
    return parsed.groups.every((g) => {
      const y = /^(\d{4})$/.exec(g[0]);
      if (y && lo !== null && hi !== null && lo <= Number(y[1]) && hi >= Number(y[1])) return true;
      return g.some((w) => text.includes(w));
    });
  });
  hits.sort((a, b) => b.ready_at - a.ready_at);
  return hits.map(({ note, batch_title, ...p }) => p as typeof p & { id: string });
}

search.get("/search", async (c) => {
  const f = parseFilters(c.req.query());
  if (!f) return c.json({ error: "bad filter" }, 400);
  const { decade, words } = parseQuery(f.q ?? "");
  const understood = { decade, words };
  const hits = await findPhotos(c.env.DB, f, c.get("email"));
  if (!hits) return c.json({ photos: [], understood });
  return c.json({ photos: await withListFields(c.env.DB, hits.slice(0, 500)), total: hits.length, understood });
});
