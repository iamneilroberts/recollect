// Keyword search over what the app knows about each photo (SPEC §10 override 2026-12-22).
// Every word must match: captions, descriptions, places, events, tags and text read from the print,
// people tagged in it (confirmed, auto or suggested), the batch title and the photo's note.
// A four-digit year ("1985") or a decade ("1980s") matches photos whose date range overlaps it.
// Filter chips (#37) narrow the same search and work with or without words: starred=1 (this user's stars),
// unnamed=1 (a face still to name), person=<id> (a confirmed or auto-tagged face), decade=1980 (date range overlaps),
// place=<id> / event=<id> (the shown place or event is that record), tag=<word> (a shown tag, any case),
// colour=<name> (one of the photo's main colours, colours.ts; bw and sepia match only those photos).
// GET /api/search/suggest (issue #1 step 4) offers places, events, people and tags as you type, each with the count of
// photos its filter shows.
// Plain-language queries (#15, parsed here with simple rules, no AI): "kids at the lake in the 70s" drops filler words,
// turns "70s"/"seventies" into the decade filter, and lets each word match its everyday variants (kids: child, boy,
// toddler...; grandma: grandmother...). A person's relation ("my mother") counts as text of the photos they are in.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { liveAssertions, resolve, withListFields } from "./shown";
import { notHidden } from "./visibility";
import { shownLinks } from "./records";
import { COLOURS } from "./colours";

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
export type Filters = { q?: string; starred?: boolean; unnamed?: boolean; person?: string | null; decade?: string | null; place?: string | null; event?: string | null; tag?: string | null; colour?: string | null };
const tagsOf = (v: unknown) => (Array.isArray(v) ? v.filter((t): t is string => typeof t === "string").map((t) => t.trim().toLowerCase()) : []);

/** The filters from a query string or a saved object; null when a filter is bad. */
export function parseFilters(f: Record<string, unknown>): Filters | null {
  const q = typeof f.q === "string" ? f.q.trim().slice(0, MAX_Q) : "";
  const person = typeof f.person === "string" && f.person ? f.person : null;
  const decade = f.decade == null || f.decade === "" ? null : String(f.decade);
  const id = (v: unknown) => (typeof v === "string" && v ? v : null);
  const place = id(f.place), event = id(f.event);
  const tag = typeof f.tag === "string" && f.tag.trim() ? f.tag.trim().toLowerCase() : null;
  const colour = id(f.colour);
  if ([person, place, event].some((x) => x && !ID_RE.test(x)) || (decade && !/^\d{3}0$/.test(decade)) || (tag && tag.length > 100) || (colour && !COLOURS.includes(colour))) return null;
  const on = (v: unknown) => v === true || v === "1";
  return { q, starred: on(f.starred), unnamed: on(f.unnamed), person, decade, place, event, tag, colour };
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
  const { place, event, tag, colour } = f;
  if (!parsed.words.length && parsed.decade === null && !starred && !unnamed && !person && decade === null && !place && !event && !tag && !colour) return null;
  let where = "";
  const args: string[] = [];
  if (starred) { where += " AND p.id IN (SELECT photo_id FROM stars WHERE email = ?)"; args.push(email); }
  if (unnamed) where += " AND p.unidentified_count > 0";
  if (person) { where += " AND p.id IN (SELECT photo_id FROM faces WHERE person_id = ? AND status IN ('confirmed','auto'))"; args.push(person); }
  if (colour) { where += " AND p.id IN (SELECT photo_id FROM photo_colours WHERE name = ?)"; args.push(colour); }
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
    if ((place && s.place?.ref_id !== place) || (event && s.event?.ref_id !== event) || (tag && !tagsOf(s.tags?.value).includes(tag))) return false;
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

type Suggestion = { kind: "place" | "event" | "person" | "tag"; id?: string; label: string; match?: string; count: number; rank: number };
const parseList = (s: string | null) => { try { const v = JSON.parse(s ?? "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") as string[] : []; } catch { return []; } };
const wordStart = (t: string, i: number) => i === 0 || !/[\p{L}\p{N}]/u.test(t[i - 1]);

/**
 * Where `q` appears: in the label (rank 0 at a word start, 1 inside a word), or only in the other text (rank 2 or 3,
 * with `match` quoting up to ~40 characters around it). null when it is nowhere.
 */
function matchOf(q: string, label: string, other: (string | null | undefined)[]) {
  const i = label.toLowerCase().indexOf(q);
  if (i >= 0) return { rank: wordStart(label, i) ? 0 : 1 };
  for (const t of other) {
    const j = t ? t.toLowerCase().indexOf(q) : -1;
    if (j < 0) continue;
    const a = Math.max(0, j - 15), b = Math.min(t!.length, j + q.length + 25);
    return { rank: wordStart(t!, j) ? 2 : 3, match: (a > 0 ? "…" : "") + t!.slice(a, b).trim() + (b < t!.length ? "…" : "") };
  }
  return null;
}

/** How many photos each main colour names (the circles under the search box): what colour=<name> shows in /api/search. */
search.get("/colours/counts", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT pc.name, COUNT(DISTINCT p.id) AS n FROM photo_colours pc JOIN photos p ON p.id = pc.photo_id
      WHERE p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notHidden("p")} GROUP BY pc.name`,
  ).all<{ name: string; n: number }>();
  const n = new Map(results.map((r) => [r.name, r.n]));
  return c.json({ counts: Object.fromEntries(COLOURS.map((k) => [k, n.get(k) ?? 0])) });
});

/**
 * Up to 6 places, events, people and tags matching `q` (2+ characters), word starts before the inside of words, then
 * by photos. Each count is what its filter (place, event, person or tag) shows in /api/search, so hidden photos,
 * backs and photos not ready never count.
 */
search.get("/search/suggest", async (c) => {
  const db = c.env.DB;
  const q = (c.req.query("q") ?? "").trim().toLowerCase().slice(0, 100);
  if (q.length < 2) return c.json({ suggestions: [] });
  const [places, events, people] = await Promise.all([
    db.prepare("SELECT id, name, aliases, city FROM places").all<{ id: string; name: string | null; aliases: string; city: string | null }>(),
    db.prepare("SELECT id, name, aliases, date_earliest FROM events").all<{ id: string; name: string; aliases: string; date_earliest: string | null }>(),
    db.prepare("SELECT id, display_name, full_name, nicknames, relation_to_me, notes FROM people")
      .all<{ id: string; display_name: string; full_name: string | null; nicknames: string | null; relation_to_me: string | null; notes: string | null }>(),
  ]);
  const out: Suggestion[] = [];
  const add = (kind: Suggestion["kind"], id: string, label: string, other: (string | null | undefined)[]) => {
    const m = matchOf(q, label, other);
    if (m) out.push({ kind, id, label, ...m, count: 0 });
  };
  for (const p of places.results) add("place", p.id, p.name ?? p.city!, [...parseList(p.aliases), p.name ? p.city : null]);
  for (const e of events.results) {
    const y = e.date_earliest?.slice(0, 4);
    add("event", e.id, y && !e.name.includes(y) ? `${e.name}, ${y}` : e.name, parseList(e.aliases));
  }
  for (const p of people.results) add("person", p.id, p.display_name, [p.full_name, ...parseList(p.nicknames), p.relation_to_me, p.notes]);
  const ids = (kind: string) => out.filter((s) => s.kind === kind).map((s) => s.id!);
  const [placeLinks, eventLinks, faces, tagged] = await Promise.all([
    shownLinks(db, "place", ids("place")),
    shownLinks(db, "event", ids("event")),
    db.prepare(
      `SELECT f.person_id AS id, COUNT(DISTINCT p.id) AS n FROM faces f JOIN photos p ON p.id = f.photo_id
        WHERE f.status IN ('confirmed','auto') AND f.person_id IN (SELECT value FROM json_each(?))
          AND p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notHidden("p")} GROUP BY f.person_id`,
    ).bind(JSON.stringify(ids("person"))).all<{ id: string; n: number }>(),
    db.prepare(
      `SELECT DISTINCT p.id FROM photos p JOIN assertions a ON a.subject_type = 'photo' AND a.subject_id = p.id AND a.field = 'tags'
        WHERE p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notHidden("p")}`,
    ).all<{ id: string }>(),
  ]);
  const personCount = new Map(faces.results.map((r) => [r.id, r.n]));
  for (const s of out) s.count = s.kind === "place" ? placeLinks.get(s.id!)?.length ?? 0 : s.kind === "event" ? eventLinks.get(s.id!)?.length ?? 0 : personCount.get(s.id!) ?? 0;
  const tagCount = new Map<string, number>();
  for (const s of resolve(await liveAssertions(db, tagged.results.map((r) => r.id), ["tags"])).values())
    for (const t of new Set(tagsOf(s.tags?.value))) if (t.includes(q) && t.length <= 100) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
  for (const [t, n] of tagCount) out.push({ kind: "tag", label: t, rank: wordStart(t, t.indexOf(q)) ? 0 : 1, count: n });
  const top = out.filter((s) => s.count > 0).sort((a, b) => a.rank - b.rank || b.count - a.count || a.label.localeCompare(b.label)).slice(0, 6);
  return c.json({ suggestions: top.map(({ rank, ...s }) => s) });
});
