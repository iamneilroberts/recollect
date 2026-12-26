// M5 place and event records (docs/summaries/m5-plan.md §3): linking place and event values to records, and the
// browser routes. A photo's place or event assertion points at its record through assertions.ref_id, and its shown
// value is read from the record (shown.ts), so a record edit shows on every linked photo at once.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { audit } from "./egress";
import { validDate } from "./priors";
import { liveAssertions, markStale, resolve, withListFields } from "./shown";
import { newId } from "./ulid";
import { notHidden } from "./visibility";

export const ID_RE = /^[0-9A-Z]{26}$/;
const norm = (s: unknown) => (typeof s === "string" ? s.trim().toLowerCase() : "");
const clean = (s: unknown) => (typeof s === "string" && s.trim() ? s.trim() : null);
export const parseList = (s: string | null | undefined): string[] => {
  try { const v = JSON.parse(s ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
};

// ---- linking ----

export type PlaceParts = { name?: string | null; city?: string | null; state?: string | null; country?: string | null };
type PlaceRec = { id: string; name: string | null; aliases: string; city: string | null; state: string | null; status: string };
type EventRec = { id: string; name: string; aliases: string; date_earliest: string | null; date_latest: string | null; status: string };
/** Where a value is going: the photo's (or batch's) batch, and its date range when known. */
export type Where = { batch: string | null; lo?: string | null; hi?: string | null };

const namesOf = (r: { name: string | null; aliases: string }) => [r.name, ...parseList(r.aliases)].map(norm).filter(Boolean);

/** A place value can be linked when it has a name or a city. */
export const linkablePlace = (v: PlaceParts | null | undefined): v is PlaceParts => !!v && (!!norm(v.name) || !!norm(v.city));

/**
 * The name (or an alias) and the city and the state all agree, case-insensitive and trimmed; an empty part only
 * agrees with an empty part (a value without a name matches a nameless record). Country is not compared.
 */
export function placeMatches(r: { name: string | null; aliases: string; city: string | null; state: string | null }, v: PlaceParts): boolean {
  const n = norm(v.name);
  return (n ? namesOf(r).includes(n) : !norm(r.name)) && norm(r.city) === norm(v.city) && norm(r.state) === norm(v.state);
}

/** Two date ranges overlap; each needs at least one end, a missing end is open. */
const overlaps = (a: [unknown, unknown], b: [unknown, unknown]) => {
  const [alo, ahi] = a.map((x) => (typeof x === "string" ? x : null)), [blo, bhi] = b.map((x) => (typeof x === "string" ? x : null));
  return !!(alo || ahi) && !!(blo || bhi) && (!alo || !bhi || alo <= bhi) && (!blo || !ahi || blo <= ahi);
};

/**
 * Links place and event values to records, else makes a new record. A place links when name (or alias), city and
 * state all agree (placeMatches); a value with only a name ("Home") also needs the record to be linked already in
 * the same batch (or named by `hint`). An event links on name or alias when the record is already linked in the same
 * batch, or both it and the value have dates and they overlap. `person`: a person typed the value, so a new record is
 * confirmed and a proposed record it links to becomes confirmed; otherwise (Claude) a new record is proposed.
 * Writes go into `stmts` for the caller's D1 batch; `guard` is an SQL condition (with its args) every write needs.
 */
export class Linker {
  stmts: D1PreparedStatement[] = [];
  private places?: PlaceRec[];
  private events?: EventRec[];
  private batches: Record<string, Map<string, Set<string>>> = {};
  constructor(private db: D1Database, private creator: string, private person: boolean,
              private guard: { sql: string; args: unknown[] } = { sql: "1", args: [] }) {}

  /** Make a record written earlier in the same batch known (it is not in the database yet). */
  async seedPlace(r: PlaceRec) { (await this.loadPlaces()).push(r); }

  private async loadPlaces() {
    return (this.places ??= (await this.db.prepare("SELECT id, name, aliases, city, state, status FROM places").all<PlaceRec>()).results);
  }

  /** record id -> batches of the photos with a live, shown-eligible assertion linked to it */
  private async batchesOf(field: "place" | "event") {
    if (!this.batches[field]) {
      const { results } = await this.db.prepare(
        `SELECT DISTINCT a.ref_id AS id, p.batch_id FROM assertions a JOIN photos p ON p.id = a.subject_id
         WHERE a.subject_type = 'photo' AND a.field = ? AND a.ref_id IS NOT NULL AND a.status NOT IN ('superseded','rejected') AND a.pending = 0`,
      ).bind(field).all<{ id: string; batch_id: string }>();
      const m = new Map<string, Set<string>>();
      for (const r of results) m.set(r.id, (m.get(r.id) ?? new Set()).add(r.batch_id));
      this.batches[field] = m;
    }
    return this.batches[field];
  }

  private async linked(field: "place" | "event", id: string, where: Where) {
    const b = await this.batchesOf(field);
    if (where.batch) b.set(id, (b.get(id) ?? new Set()).add(where.batch)); // later values of this batch follow it
    return id;
  }

  /** The record id for a place value (null when it has neither name nor city). `hint` (the batch priors' record) wins. */
  async place(v: PlaceParts | null | undefined, where: Where, hint?: string | null): Promise<string | null> {
    if (!linkablePlace(v)) return null;
    const all = await this.loadPlaces();
    const nameOnly = !norm(v.city) && !norm(v.state);
    const inBatch = await this.batchesOf("place");
    const hits = all.filter((r) => placeMatches(r, v) && (!nameOnly || r.id === hint || (!!where.batch && !!inBatch.get(r.id)?.has(where.batch))))
      .sort((a, b) => +(b.id === hint) - +(a.id === hint) || +(b.status === "confirmed") - +(a.status === "confirmed") || (a.id < b.id ? -1 : 1));
    if (hits.length) return this.linked("place", this.touch("places", hits[0]), where);
    const now = Date.now();
    const r: PlaceRec = { id: newId(now), name: clean(v.name), aliases: "[]", city: clean(v.city), state: clean(v.state), status: this.person ? "confirmed" : "proposed" };
    all.push(r);
    this.stmts.push(this.db.prepare(
      `INSERT INTO places (id, name, city, state, country, status, created_by, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${this.guard.sql}`,
    ).bind(r.id, r.name, r.city, r.state, clean(v.country), r.status, this.creator, now, now, ...this.guard.args));
    return this.linked("place", r.id, where);
  }

  /** The record id for an event value (null for anything but a non-empty string). */
  async event(v: unknown, where: Where): Promise<string | null> {
    const n = norm(v);
    if (!n) return null;
    const all = (this.events ??= (await this.db.prepare("SELECT id, name, aliases, date_earliest, date_latest, status FROM events").all<EventRec>()).results);
    const inBatch = await this.batchesOf("event");
    const hits = all.filter((r) => namesOf(r).includes(n) &&
      ((!!where.batch && !!inBatch.get(r.id)?.has(where.batch)) || overlaps([r.date_earliest, r.date_latest], [where.lo, where.hi])))
      .sort((a, b) => +(norm(b.name) === n) - +(norm(a.name) === n) || +(b.status === "confirmed") - +(a.status === "confirmed") || (a.id < b.id ? -1 : 1));
    if (hits.length) return this.linked("event", this.touch("events", hits[0]), where);
    const now = Date.now();
    const r: EventRec = { id: newId(now), name: (v as string).trim(), aliases: "[]", date_earliest: null, date_latest: null, status: this.person ? "confirmed" : "proposed" };
    all.push(r);
    this.stmts.push(this.db.prepare(
      `INSERT INTO events (id, name, status, created_by, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE ${this.guard.sql}`,
    ).bind(r.id, r.name, r.status, this.creator, now, now, ...this.guard.args));
    return this.linked("event", r.id, where);
  }

  /** The record for a place or event field value. */
  ref(field: string, value: unknown, where: Where, hint?: string | null) {
    return field === "place" ? this.place(value as PlaceParts, where, hint) : field === "event" ? this.event(value, where) : Promise.resolve(null);
  }

  private touch(table: "places" | "events", r: { id: string; status: string }) {
    if (this.person && r.status === "proposed") {
      r.status = "confirmed";
      this.stmts.push(this.db.prepare(`UPDATE ${table} SET status = 'confirmed', updated_at = ? WHERE id = ? AND status = 'proposed'`).bind(Date.now(), r.id));
    }
    return r.id;
  }
}

/** Where a photo's values go: its batch, and the given dates or else its shown dates. */
export async function whereOf(db: D1Database, photoId: string, lo?: string | null, hi?: string | null): Promise<Where> {
  const p = await db.prepare("SELECT batch_id FROM photos WHERE id = ?").bind(photoId).first<{ batch_id: string }>();
  if (lo || hi) return { batch: p?.batch_id ?? null, lo, hi };
  const s = (await liveAssertions(db, [photoId], ["date_earliest", "date_latest"]).then(resolve)).get(photoId);
  return { batch: p?.batch_id ?? null, lo: s?.date_earliest?.value as string | null, hi: s?.date_latest?.value as string | null };
}

/**
 * Batch priors keep their place's current parts, so later photos of the batch (and moves into it) still match the
 * record after it is edited or merged. Run after the record's own update.
 */
export const syncPriors = (db: D1Database, placeId: string) =>
  db.prepare(
    `UPDATE batches SET priors = json_set(priors,
       '$.place.name', (SELECT name FROM places WHERE id = ?1), '$.place.city', (SELECT city FROM places WHERE id = ?1),
       '$.place.state', (SELECT state FROM places WHERE id = ?1), '$.place.country', (SELECT country FROM places WHERE id = ?1))
     WHERE json_extract(priors, '$.place.place_id') = ?1 AND EXISTS (SELECT 1 FROM places WHERE id = ?1)`,
  ).bind(placeId);

/** A person accepted these assertions: the records they link to are no longer proposals. */
export const confirmRefsOf = (db: D1Database, assertionIds: number[]) =>
  (["place", "event"] as const).map((f) => db.prepare(
    `UPDATE ${f === "place" ? "places" : "events"} SET status = 'confirmed', updated_at = ?1
     WHERE status = 'proposed' AND id IN (SELECT ref_id FROM assertions WHERE id IN (SELECT value FROM json_each(?2)) AND field = '${f}')`,
  ).bind(Date.now(), JSON.stringify(assertionIds)));

/**
 * Ready, kept front photos whose shown place (or event) is read through each record: record id -> photo ids.
 * `ids` limits it to some records.
 */
export async function shownLinks(db: D1Database, field: "place" | "event", ids?: string[]): Promise<Map<string, string[]>> {
  const only = ids ? " AND a.ref_id IN (SELECT value FROM json_each(?2))" : "";
  const { results } = await db.prepare(
    `SELECT DISTINCT a.subject_id AS id FROM assertions a JOIN photos p ON p.id = a.subject_id
     WHERE a.subject_type = 'photo' AND a.field = ?1 AND a.ref_id IS NOT NULL AND a.status NOT IN ('superseded','rejected') AND a.pending = 0
       AND p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notHidden("p")}${only}`,
  ).bind(field, ...(ids ? [JSON.stringify(ids)] : [])).all<{ id: string }>();
  const out = new Map<string, string[]>();
  for (const [photo, s] of resolve(await liveAssertions(db, results.map((r) => r.id), [field]))) {
    const ref = s[field]?.ref_id;
    if (ref && (!ids || ids.includes(ref))) out.set(ref, [...(out.get(ref) ?? []), photo]);
  }
  return out;
}

// ---- field rules (routes and note proposals) ----

export const BAD = Symbol("bad");
export type Rule = (v: unknown) => unknown; // normalized value (null = cleared) or BAD
const text = (max: number): Rule => (v) => (v === null ? null : typeof v === "string" && v.length <= max ? v.trim() || null : BAD);
const list = (n: number, max: number): Rule => (v) => {
  if (v === null) return [];
  if (!Array.isArray(v) || v.length > n || !v.every((s) => typeof s === "string" && s.length <= max)) return BAD;
  const out: string[] = [];
  for (const s of v as string[]) if (s.trim() && !out.some((o) => norm(o) === norm(s))) out.push(s.trim());
  return out;
};
const date: Rule = (v) => (v === null ? null : validDate(v) ? v : BAD);
const id: Rule = (v) => (v === null ? null : typeof v === "string" && ID_RE.test(v) ? v : BAD);

export const PLACE_RULES: Record<string, Rule> = {
  name: text(200), aliases: list(20, 200), address: text(300), city: text(200), state: text(200), country: text(200), notes: text(2000),
};
export const EVENT_RULES: Record<string, Rule> = {
  name: text(200), aliases: list(20, 200), date_earliest: date, date_latest: date, place_id: id, notes: text(2000),
};

/** The fields of `b` under `rules` (all optional); null when a key is unknown or a value is bad. */
export function pick(b: unknown, rules: Record<string, Rule>): Record<string, unknown> | null {
  if (typeof b !== "object" || b === null || Array.isArray(b)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(b)) {
    if (!rules[k] || v === undefined) return null;
    const x = rules[k](v);
    if (x === BAD) return null;
    out[k] = x;
  }
  return out;
}

/** Problems with a record after edits are applied: the reason, or null. */
export function recordProblem(type: "place" | "event", r: Record<string, unknown>): string | null {
  if (type === "place") return r.name || r.city ? null : "a place needs a name or a city";
  if (!r.name) return "an event needs a name";
  return r.date_earliest && r.date_latest && (r.date_earliest as string) > (r.date_latest as string) ? "date_earliest is after date_latest" : null;
}

/** On a rename the old name becomes an alias, so values that used it keep linking. */
export function renamed(cur: { name: string | null; aliases: string }, next: Record<string, unknown>) {
  if (next.name === undefined || !cur.name || norm(next.name) === norm(cur.name)) return;
  const aliases = (next.aliases as string[] | undefined) ?? parseList(cur.aliases);
  if (!aliases.some((a) => norm(a) === norm(cur.name))) next.aliases = [...aliases, cur.name];
}

/** Column values for an UPDATE (aliases as JSON). */
export const columns = (v: Record<string, unknown>) =>
  Object.entries(v).map(([k, x]) => [k, k === "aliases" ? JSON.stringify(x ?? []) : x] as const);

// ---- output ----

const placeOut = (r: any, photo_count: number) => ({
  id: r.id, name: r.name, aliases: parseList(r.aliases), address: r.address, city: r.city, state: r.state, country: r.country,
  notes: r.notes, status: r.status, created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at, photo_count,
});
const eventOut = (r: any, photo_count: number) => ({
  id: r.id, name: r.name, aliases: parseList(r.aliases), date_earliest: r.date_earliest, date_latest: r.date_latest,
  place_id: r.place_id, place: r.place_id && r.p_id ? { id: r.p_id, name: r.p_name, city: r.p_city, state: r.p_state } : null,
  notes: r.notes, status: r.status, created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at, photo_count,
});
const EVENT_SELECT = `SELECT e.*, p.id AS p_id, p.name AS p_name, p.city AS p_city, p.state AS p_state FROM events e LEFT JOIN places p ON p.id = e.place_id`;

/** List items for photos (as the gallery gives them), newest first. */
export async function photoItems(db: D1Database, ids: string[]) {
  if (!ids.length) return [];
  const { results } = await db.prepare(
    `SELECT id, ready_at, width, height, rotation, copies_v, batch_id, faces_total, identified_count, unidentified_count, ignored_count, enrich_status
     FROM photos WHERE id IN (SELECT value FROM json_each(?)) AND status = 'ready' AND discarded = 0 AND ${notHidden("photos")}
     ORDER BY ready_at DESC, id DESC LIMIT 500`,
  ).bind(JSON.stringify(ids)).all<{ id: string }>();
  return withListFields(db, results);
}

export const getPlace = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare("SELECT * FROM places WHERE id = ?").bind(id).first<any>() : Promise.resolve(null);
export const getEvent = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare(`${EVENT_SELECT} WHERE e.id = ?`).bind(id).first<any>() : Promise.resolve(null);

async function placeDetail(db: D1Database, id: string) {
  const r = await getPlace(db, id);
  if (!r) return null;
  const photos = (await shownLinks(db, "place", [id])).get(id) ?? [];
  const { results: events } = await db.prepare("SELECT id, name, date_earliest, date_latest FROM events WHERE place_id = ? ORDER BY date_earliest, name COLLATE NOCASE")
    .bind(id).all();
  return { ...placeOut(r, photos.length), lat: r.lat ?? null, lon: r.lon ?? null, events, photos: await photoItems(db, photos) }; // position: set on this page (#17)
}

async function eventDetail(db: D1Database, id: string) {
  const r = await getEvent(db, id);
  if (!r) return null;
  const photos = (await shownLinks(db, "event", [id])).get(id) ?? [];
  return { ...eventOut(r, photos.length), photos: await photoItems(db, photos) };
}

// ---- routes ----

export const recordsApi = new Hono<HEnv>();
const body = (c: any) => c.req.json().catch(() => null);
const now = () => Date.now();

recordsApi.get("/places", async (c) => {
  const db = c.env.DB;
  const [{ results }, links] = await Promise.all([
    db.prepare("SELECT * FROM places ORDER BY name IS NULL, name COLLATE NOCASE, city COLLATE NOCASE, id").all<any>(),
    shownLinks(db, "place"),
  ]);
  return c.json({ places: results.map((r) => placeOut(r, links.get(r.id)?.length ?? 0)) });
});

recordsApi.get("/places/:id", async (c) => {
  const d = await placeDetail(c.env.DB, c.req.param("id"));
  return d ? c.json(d) : c.json({ error: "not found" }, 404);
});

recordsApi.post("/places", async (c) => {
  const v = pick(await body(c), PLACE_RULES);
  if (!v) return c.json({ error: "invalid body" }, 400);
  const problem = recordProblem("place", v);
  if (problem) return c.json({ error: problem }, 400);
  const id = newId(), t = now();
  await c.env.DB.prepare(
    `INSERT INTO places (id, name, aliases, address, city, state, country, notes, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)`,
  ).bind(id, v.name ?? null, JSON.stringify(v.aliases ?? []), v.address ?? null, v.city ?? null, v.state ?? null, v.country ?? null,
    v.notes ?? null, c.get("email"), t, t).run();
  return c.json(await placeDetail(c.env.DB, id));
});

recordsApi.patch("/places/:id", async (c) => {
  const db = c.env.DB;
  const cur = await getPlace(db, c.req.param("id"));
  if (!cur) return c.json({ error: "not found" }, 404);
  const v = pick(await body(c), PLACE_RULES);
  if (!v) return c.json({ error: "invalid body" }, 400);
  const problem = recordProblem("place", { ...cur, ...v });
  if (problem) return c.json({ error: problem }, 400);
  renamed(cur, v);
  const cols = columns(v);
  const photos = (await shownLinks(db, "place", [cur.id])).get(cur.id) ?? [];
  await db.batch([
    db.prepare(`UPDATE places SET ${cols.map(([k]) => `${k} = ?`).concat("status = 'confirmed'", "updated_at = ?").join(", ")} WHERE id = ?`)
      .bind(...cols.map(([, x]) => x), now(), cur.id),
    syncPriors(db, cur.id),
    markStale(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(photos)),
  ]);
  return c.json(await placeDetail(db, cur.id));
});

recordsApi.get("/events", async (c) => {
  const db = c.env.DB;
  const [{ results }, links] = await Promise.all([
    db.prepare(`${EVENT_SELECT} ORDER BY e.date_earliest IS NULL, e.date_earliest, e.name COLLATE NOCASE, e.id`).all<any>(),
    shownLinks(db, "event"),
  ]);
  return c.json({ events: results.map((r) => eventOut(r, links.get(r.id)?.length ?? 0)) });
});

recordsApi.get("/events/:id", async (c) => {
  const d = await eventDetail(c.env.DB, c.req.param("id"));
  return d ? c.json(d) : c.json({ error: "not found" }, 404);
});

const placeExists = async (db: D1Database, v: Record<string, unknown>) => !v.place_id || !!(await getPlace(db, v.place_id as string));

recordsApi.post("/events", async (c) => {
  const db = c.env.DB;
  const v = pick(await body(c), EVENT_RULES);
  if (!v) return c.json({ error: "invalid body" }, 400);
  const problem = recordProblem("event", v);
  if (problem) return c.json({ error: problem }, 400);
  if (!(await placeExists(db, v))) return c.json({ error: "unknown place" }, 400);
  const id = newId(), t = now();
  await db.prepare(
    `INSERT INTO events (id, name, aliases, date_earliest, date_latest, place_id, notes, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)`,
  ).bind(id, v.name, JSON.stringify(v.aliases ?? []), v.date_earliest ?? null, v.date_latest ?? null, v.place_id ?? null, v.notes ?? null,
    c.get("email"), t, t).run();
  return c.json(await eventDetail(db, id));
});

recordsApi.patch("/events/:id", async (c) => {
  const db = c.env.DB;
  const cur = await getEvent(db, c.req.param("id"));
  if (!cur) return c.json({ error: "not found" }, 404);
  const v = pick(await body(c), EVENT_RULES);
  if (!v) return c.json({ error: "invalid body" }, 400);
  const problem = recordProblem("event", { ...cur, ...v });
  if (problem) return c.json({ error: problem }, 400);
  if (!(await placeExists(db, v))) return c.json({ error: "unknown place" }, 400);
  renamed(cur, v);
  const cols = columns(v);
  const photos = (await shownLinks(db, "event", [cur.id])).get(cur.id) ?? [];
  await db.batch([
    db.prepare(`UPDATE events SET ${cols.map(([k]) => `${k} = ?`).concat("status = 'confirmed'", "updated_at = ?").join(", ")} WHERE id = ?`)
      .bind(...cols.map(([, x]) => x), now(), cur.id),
    markStale(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(photos)),
  ]);
  return c.json(await eventDetail(db, cur.id));
});

/**
 * Merge a record into another: its photos, notes (and for a place, its events and batch priors) move to `into`, its
 * name and aliases become aliases of `into`, and empty parts of `into` are filled from it. Then it is deleted.
 */
async function merge(c: any, type: "place" | "event") {
  const db: D1Database = c.env.DB;
  const get = type === "place" ? getPlace : getEvent;
  const from = await get(db, c.req.param("id"));
  if (!from) return c.json({ error: "not found" }, 404);
  const b: any = await body(c);
  if (!b || typeof b.into !== "string" || Object.keys(b).length !== 1) return c.json({ error: "invalid body" }, 400);
  const into = b.into === from.id ? null : await get(db, b.into);
  if (!into) return c.json({ error: "into must be another existing " + type }, 400);
  const table = type === "place" ? "places" : "events";
  const fill = type === "place" ? ["address", "city", "state", "country", "notes"] : ["date_earliest", "date_latest", "place_id", "notes"];
  const aliases: string[] = [];
  for (const a of [...parseList(into.aliases), from.name, ...parseList(from.aliases)])
    if (a && norm(a) !== norm(into.name) && !aliases.some((x) => norm(x) === norm(a))) aliases.push(a);
  const sets: [string, unknown][] = [["aliases", JSON.stringify(aliases.slice(0, 50))]];
  for (const k of fill) if (into[k] === null && from[k] !== null) sets.push([k, from[k]]);
  if (type === "event") {
    const lo = sets.find(([k]) => k === "date_earliest")?.[1] ?? into.date_earliest, hi = sets.find(([k]) => k === "date_latest")?.[1] ?? into.date_latest;
    if (lo && hi && lo > hi) return c.json({ error: "the merged dates would be reversed" }, 400);
  }
  const moved = [...(await shownLinks(db, type, [from.id, into.id])).values()].flat();
  const t = now();
  await db.batch([
    db.prepare(`UPDATE assertions SET ref_id = ?1 WHERE field = ?3 AND ref_id = ?2`).bind(into.id, from.id, type),
    db.prepare("UPDATE notes SET target_id = ?1, updated_at = ?3 WHERE target_type = ?4 AND target_id = ?2").bind(into.id, from.id, t, type),
    ...(type === "place" ? [
      db.prepare("UPDATE events SET place_id = ?1, updated_at = ?3 WHERE place_id = ?2").bind(into.id, from.id, t),
      db.prepare("UPDATE batches SET priors = json_set(priors, '$.place.place_id', ?1) WHERE json_extract(priors, '$.place.place_id') = ?2").bind(into.id, from.id),
    ] : []),
    db.prepare(`UPDATE ${table} SET ${sets.map(([k]) => `${k} = ?`).join(", ")}, status = 'confirmed', updated_at = ? WHERE id = ?`)
      .bind(...sets.map(([, x]) => x), t, into.id),
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(from.id),
    ...(type === "place" ? [syncPriors(db, into.id)] : []),
    markStale(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(moved)),
    audit(db, c.get("email"), `${type}_merge`, type, into.id, { from: from.id, name: from.name }),
  ]);
  return c.json(type === "place" ? await placeDetail(db, into.id) : await eventDetail(db, into.id));
}

recordsApi.post("/places/:id/merge", (c) => merge(c, "place"));
recordsApi.post("/events/:id/merge", (c) => merge(c, "event"));
