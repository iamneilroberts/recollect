// #26 bulk apply: one date range, place, event, description or person to many selected photos at once.
// A bulk value is a person's edit (source user, locked), written like PATCH /api/photos/:id/fields. It replaces an
// empty, AI or batch value. A photo that shows a different value a person confirmed is left alone and listed as a
// conflict, unless the caller names it in `overwrite`.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { logEdits, logFaces } from "./activity";
import { audit } from "./egress";
import { FIELDS } from "./enrich";
import { recountPhotos } from "./faces";
import { validDate } from "./priors";
import { getEvent, getPlace, ID_RE, Linker } from "./records";
import { markStale, shownValues, type Shown } from "./shown";
import { newId } from "./ulid";
import { isSensitive, unseenIds } from "./visibility";

const MAX_IDS = 500;
const KEYS = ["photo_ids", "date_earliest", "date_latest", "place", "place_id", "event", "event_id", "description", "person_id", "overwrite"];
/** A person tagged somewhere in a photo, with no face picked, is a placed face covering the whole picture. */
export const WHOLE_PHOTO = { x: 0, y: 0, w: 1, h: 1 };

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const idList = (v: unknown, max: number): string[] | null =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && ID_RE.test(x)) ? [...new Set(v as string[])] : null;
const inIds = "subject_type = 'photo' AND subject_id IN (SELECT value FROM json_each(?1)) AND field = ?2";

/** Before a person's value is written to these photos' field: their earlier values and any change waiting for it go. */
const supersede = (db: D1Database, field: string, list: string) => [
  db.prepare(`UPDATE assertions SET status = 'superseded' WHERE ${inIds} AND source = 'user' AND status != 'superseded'`).bind(list, field),
  db.prepare(`UPDATE assertions SET status = 'superseded', pending = 0 WHERE ${inIds} AND pending = 1`).bind(list, field),
];
const INSERT_USER = "INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_by, created_at, ref_id)";

/** A person's value (JSON) for one field of these photos (source user, locked). */
const personWrites = (db: D1Database, field: string, ids: string[], value: string, ref: string | null, email: string, now: number) => {
  const list = JSON.stringify(ids);
  return [
    ...supersede(db, field, list),
    db.prepare(`${INSERT_USER} SELECT 'photo', value, ?2, ?3, 'user', NULL, '[]', 'accepted', 1, ?4, ?5, ?6 FROM json_each(?1)`)
      .bind(list, field, value, email, now, ref),
  ];
};
/** The same with each photo's own value: pairs [photo_id, value JSON], for a date shift. Three statements whatever the
 * count; the insert, the third, returns the new rows' id and subject_id. The evidence marks them as shifted, not typed
 * (the family's week and badges leave them out). */
export const SHIFTED = JSON.stringify(["shifted with other photos"]);
const personWritesEach = (db: D1Database, field: string, pairs: [string, string][], email: string, now: number) => [
  ...supersede(db, field, JSON.stringify(pairs.map(([id]) => id))),
  db.prepare(
    `${INSERT_USER} SELECT 'photo', json_extract(value, '$[0]'), ?2, json_extract(value, '$[1]'), 'user', NULL, ?5, 'accepted', 1, ?3, ?4, NULL
     FROM json_each(?1) RETURNING id, subject_id`,
  ).bind(JSON.stringify(pairs), field, email, now, SHIFTED),
];

export const bulkApi = new Hono<HEnv>();

/**
 * {photo_ids, date_earliest + date_latest?, place | place_id?, event | event_id?, description?, person_id?, overwrite?}
 * -> {applied: {date, place, event, description, person}, unchanged, conflicts: [{photo_id, field, current, photo}], missing}
 */
bulkApi.post("/photos/bulk", async (c) => {
  const r = await bulkApply(c.env.DB, c.get("email"), c.get("role"), await c.req.json().catch(() => null));
  return "error" in r ? c.json(r, 400) : c.json(r);
});

/** The bulk apply itself, for the route and for "same print scanned twice?" (duplicates.ts). {error} for a bad body. */
export async function bulkApply(db: D1Database, email: string, role: string, b: any) {
  const bad = (error = "invalid body") => ({ error });
  if (!isObj(b) || !Object.keys(b).every((k) => KEYS.includes(k))) return bad();
  const ids = idList(b.photo_ids, MAX_IDS), overwrite = new Set(b.overwrite === undefined ? [] : idList(b.overwrite, MAX_IDS) ?? ["bad"]);
  if (!ids?.length || overwrite.has("bad")) return bad();
  if ((b.place !== undefined && b.place_id !== undefined) || (b.event !== undefined && b.event_id !== undefined)) return bad();

  const dates = b.date_earliest !== undefined || b.date_latest !== undefined;
  if (dates && !(validDate(b.date_earliest) && validDate(b.date_latest) && b.date_earliest <= b.date_latest))
    return bad("a date range needs date_earliest and date_latest, in order");
  const placeRec = b.place_id === undefined ? null : typeof b.place_id === "string" ? await getPlace(db, b.place_id) : null;
  if (b.place_id !== undefined && !placeRec) return bad("unknown place");
  const place = b.place === undefined ? undefined : FIELDS.place(b.place);
  if (b.place !== undefined && !isObj(place)) return bad("bad place");
  const eventRec = b.event_id === undefined ? null : typeof b.event_id === "string" ? await getEvent(db, b.event_id) : null;
  if (b.event_id !== undefined && !eventRec) return bad("unknown event");
  const event = b.event === undefined ? undefined : FIELDS.event(b.event);
  if (b.event !== undefined && typeof event !== "string") return bad("bad event");
  const description = b.description === undefined ? undefined : FIELDS.description(b.description);
  if (b.description !== undefined && typeof description !== "string") return bad("bad description");
  const personId = b.person_id;
  if (personId !== undefined && !(typeof personId === "string" && ID_RE.test(personId) &&
      (await db.prepare("SELECT 1 AS x FROM people WHERE id = ?").bind(personId).first()))) return bad("unknown person");
  const doPlace = !!placeRec || place !== undefined, doEvent = !!eventRec || event !== undefined;
  if (!dates && !doPlace && !doEvent && description === undefined && personId === undefined) return bad("nothing to apply");

  const unseen = await unseenIds(db, ids, email, role); // hidden from this user: as if unknown
  const { results: photos } = await db.prepare(
    `SELECT id, batch_id, copies_v, rotation, ${isSensitive("photos")} AS sensitive FROM photos WHERE id IN (SELECT value FROM json_each(?)) AND status = 'ready' AND discarded = 0`,
  ).bind(JSON.stringify(ids.filter((x) => !unseen.has(x)))).all<{ id: string; batch_id: string; copies_v: number; rotation: number; sensitive: number }>();
  const shown = await shownValues(db, photos.map((p) => p.id), ["date_earliest", "date_latest", "place", "event", "description"]);
  const now = Date.now();
  const link = new Linker(db, email, true);
  const groups = new Map<string, { field: string; value: string; ref: string | null; ids: string[] }>();
  const write = (field: string, value: unknown, ref: string | null, id: string) => {
    const k = JSON.stringify([field, value, ref]);
    if (!groups.has(k)) groups.set(k, { field, value: JSON.stringify(value), ref, ids: [] });
    groups.get(k)!.ids.push(id);
  };
  const applied = { date: 0, place: 0, event: 0, description: 0, person: 0 };
  const conflicts: { photo_id: string; field: string; current: unknown; photo: { id: string; copies_v: number; rotation: number; sensitive: boolean } }[] = [];
  let unchanged = 0;
  /**
   * Whether to write: not when a person already confirmed this same value (`done`), nor over a different value a person
   * confirmed (a conflict). The same value from the AI or the batch is written, so it becomes a person's and locked.
   */
  const decide = (p: (typeof photos)[number], field: keyof typeof applied, equal: boolean, done: boolean, locked: boolean, current: unknown) => {
    if (done) { unchanged++; return false; }
    if (!equal && locked && !overwrite.has(p.id)) { conflicts.push({ photo_id: p.id, field, current, photo: { id: p.id, copies_v: p.copies_v, rotation: p.rotation, sensitive: !!p.sensitive } }); return false; }
    applied[field]++;
    return true;
  };

  for (const p of photos) {
    const s: Record<string, Shown> = shown.get(p.id) ?? {};
    const lo = dates ? b.date_earliest : (s.date_earliest?.value as string | undefined), hi = dates ? b.date_latest : (s.date_latest?.value as string | undefined);
    const where = { batch: p.batch_id, lo, hi };
    const dl = s.date_earliest, dh = s.date_latest, dEqual = dl?.value === lo && dh?.value === hi;
    if (dates && decide(p, "date", dEqual, dEqual && !!dl?.locked && !!dh?.locked, !!(dl?.locked || dh?.locked), [dl?.value ?? null, dh?.value ?? null])) {
      write("date_earliest", lo, null, p.id);
      write("date_latest", hi, null, p.id);
    }
    if (doPlace) {
      const ref = placeRec ? placeRec.id : await link.place(place as any, where);
      const value = placeRec ? { name: placeRec.name, city: placeRec.city, state: placeRec.state, country: placeRec.country } : place;
      const eq = !!ref && s.place?.ref_id === ref;
      if (decide(p, "place", eq, eq && !!s.place?.locked, !!s.place?.locked, s.place?.value ?? null)) write("place", value, ref, p.id);
    }
    if (doEvent) {
      const ref = eventRec ? eventRec.id : await link.event(event, where);
      const eq = !!ref && s.event?.ref_id === ref;
      if (decide(p, "event", eq, eq && !!s.event?.locked, !!s.event?.locked, s.event?.value ?? null)) write("event", eventRec ? eventRec.name : event, ref, p.id);
    }
    const deq = s.description?.value === description;
    if (description !== undefined && decide(p, "description", deq, deq && !!s.description?.locked, !!s.description?.locked, s.description?.value ?? null))
      write("description", description, null, p.id);
  }

  const stmts: D1PreparedStatement[] = [];
  for (const g of groups.values()) stmts.push(...personWrites(db, g.field, g.ids, g.value, g.ref, email, now), ...logEdits(db, email, g.field, g.ids, now));
  // records are made or confirmed only when a value of theirs is written
  if (applied.place || applied.event) stmts.push(...link.stmts);
  if (applied.place && placeRec) stmts.push(db.prepare("UPDATE places SET status = 'confirmed' WHERE id = ?").bind(placeRec.id));
  if (applied.event && eventRec) stmts.push(db.prepare("UPDATE events SET status = 'confirmed' WHERE id = ?").bind(eventRec.id));

  if (personId !== undefined && photos.length) {
    const { results: have } = await db.prepare(
      `SELECT id, photo_id, status FROM faces WHERE person_id = ? AND status IN ('confirmed','suggested','auto')
         AND photo_id IN (SELECT value FROM json_each(?)) ORDER BY status = 'confirmed' DESC, match_score DESC, id`,
    ).bind(personId, JSON.stringify(photos.map((p) => p.id))).all<{ id: string; photo_id: string; status: string }>();
    // per photo: already confirmed, or the face the matcher already put them on (a person now says they are there)
    const best = new Map<string, { id: string; status: string }>();
    for (const f of have) if (!best.has(f.photo_id)) best.set(f.photo_id, f);
    const confirm = [...best.values()].filter((f) => f.status !== "confirmed").map((f) => f.id);
    const add = photos.filter((p) => !best.has(p.id)).map((p) => p.id);
    unchanged += best.size - confirm.length;
    applied.person = add.length + confirm.length;
    const touched = photos.filter((p) => !best.has(p.id) || confirm.includes(best.get(p.id)!.id)).map((p) => p.id);
    if (confirm.length)
      stmts.push(db.prepare("UPDATE faces SET status = 'confirmed', unprompted = 0, confirmed_by = ?, confirmed_at = ?, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))")
        .bind(email, now, now, JSON.stringify(confirm)));
    const added = add.map((id) => [newId(now), id]);
    if (add.length) {
      const { x, y, w, h } = WHOLE_PHOTO;
      stmts.push(
        db.prepare(
          `INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, manual, unprompted, confirmed_by, confirmed_at, created_at, updated_at)
           SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?2, ?3, ?4, ?5, 0, 'confirmed', ?6, 1, key = 0, ?7, ?8, ?8, ?8 FROM json_each(?1)`,
        ).bind(JSON.stringify(added), x, y, w, h, personId, email, now),
      );
    }
    if (touched.length) stmts.push(logFaces(db, email, [...confirm, ...added.map(([f]) => f)], now));
    if (touched.length) stmts.push(recountPhotos(db, touched), markStale(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(touched)));
  }
  if (stmts.length) await db.batch(stmts);
  return { applied, unchanged, conflicts, missing: ids.length - photos.length };
}

// #1 item 4 batch date shift: "all of these are N years later / earlier". Each photo's shown dates move as a pair and
// are written as a person's edit, as above, so the overnight AI leaves them. A photo with either date confirmed by a
// person is left alone, as is one with no date. Applied at once; undone once, by its maker or an admin (date_shifts).
const DATES = ["date_earliest", "date_latest"];
/** The same day N years on; Feb 29 becomes Feb 28 in a year without one. Null outside years 1-9999. */
function shiftDate(d: string, years: number): string | null {
  const y = +d.slice(0, 4) + years;
  if (y < 1 || y > 9999) return null;
  const s = String(y).padStart(4, "0") + d.slice(4);
  const feb28 = `${s.slice(0, 8)}28`;
  return validDate(s) ? s : feb28;
}
type ShiftItem = { photo_id: string; new: number[]; old: [number, string, number][] };

/** {photo_ids, years: +-1..100} -> {shifted, skipped: {locked, undated}, shift_id} (null when nothing moved) */
bulkApi.post("/photos/shift-dates", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const ids = isObj(b) && Object.keys(b).every((k) => k === "photo_ids" || k === "years") ? idList(b.photo_ids, MAX_IDS) : null;
  const years = b?.years;
  if (!ids?.length || !Number.isInteger(years) || years === 0 || Math.abs(years) > 100) return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB, email = c.get("email"), now = Date.now();
  const unseen = await unseenIds(db, ids, email, c.get("role")); // hidden from this user: as if unknown
  const { results: photos } = await db.prepare(
    "SELECT id FROM photos WHERE id IN (SELECT value FROM json_each(?)) AND status = 'ready' AND discarded = 0",
  ).bind(JSON.stringify(ids.filter((x) => !unseen.has(x)))).all<{ id: string }>();
  const shown = await shownValues(db, photos.map((p) => p.id), DATES);
  const skipped = { locked: 0, undated: 0 };
  const pairs: Record<string, [string, string][]> = { date_earliest: [], date_latest: [] }, written = new Set<string>();
  for (const { id } of photos) {
    const s: Record<string, Shown> = shown.get(id) ?? {};
    if (s.date_earliest?.locked || s.date_latest?.locked) { skipped.locked++; continue; }
    const to = DATES.map((f) => s[f] && shiftDate(s[f].value as string, years)); // an open end stays open
    if (!to.some((v) => v) || to.includes(null)) { skipped.undated++; continue; }
    DATES.forEach((f, i) => {
      if (!to[i]) return;
      pairs[f].push([id, JSON.stringify(to[i])]);
      written.add(`${id}|${f}`);
    });
  }
  const moved = [...new Set([...written].map((k) => k.split("|")[0]))];
  if (!moved.length) return c.json({ shifted: 0, skipped, shift_id: null });

  // what the writes will replace (personWrites' two updates), to put back on undo
  const { results: old } = await db.prepare(
    `SELECT id, subject_id, field, status, pending FROM assertions WHERE subject_type = 'photo' AND subject_id IN (SELECT value FROM json_each(?))
       AND field IN ('date_earliest','date_latest') AND ((source = 'user' AND status != 'superseded') OR pending = 1)`,
  ).bind(JSON.stringify(moved)).all<{ id: number; subject_id: string; field: string; status: string; pending: number }>();
  const done = await db.batch(DATES.filter((f) => pairs[f].length).flatMap((f) => personWritesEach(db, f, pairs[f], email, now)));
  const items = new Map<string, ShiftItem>(moved.map((id) => [id, { photo_id: id, new: [], old: [] }]));
  for (const r of done.filter((_, i) => i % 3 === 2).flatMap((d) => d.results as { id: number; subject_id: string }[])) items.get(r.subject_id)!.new.push(r.id);
  for (const o of old) if (written.has(`${o.subject_id}|${o.field}`)) items.get(o.subject_id)!.old.push([o.id, o.status, o.pending]);
  const shiftId = newId(now);
  await db.batch([
    db.prepare("INSERT INTO date_shifts (id, by_email, years, items, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(shiftId, email, years, JSON.stringify([...items.values()]), now),
    audit(db, email, "date_shift", "date_shift", shiftId, { years, shifted: moved.length, skipped }),
    ...logEdits(db, email, "date_earliest", moved, now),
  ]);
  return c.json({ shifted: moved.length, skipped, shift_id: shiftId });
});

/**
 * Withdraws the shift's dates and puts back what they replaced, only on photos where the shift's dates are still the
 * ones showing: a photo whose dates someone changed since keeps them (counted in skipped). Once only.
 */
bulkApi.post("/photos/shift-dates/:id/undo", async (c) => {
  const db = c.env.DB, email = c.get("email"), now = Date.now();
  const s = await db.prepare("SELECT id, by_email, items FROM date_shifts WHERE id = ?").bind(c.req.param("id")).first<{ id: string; by_email: string; items: string }>();
  if (!s) return c.json({ error: "not found" }, 404);
  if (s.by_email !== email && c.get("role") !== "admin") return c.json({ error: "only the person who shifted these dates, or an admin, can undo this" }, 403);
  const claimed = await db.prepare("UPDATE date_shifts SET undone_at = ?, undone_by = ? WHERE id = ? AND undone_at IS NULL").bind(now, email, s.id).run();
  if (!claimed.meta.changes) return c.json({ error: "already undone" }, 409);
  const items: ShiftItem[] = JSON.parse(s.items);
  const shown = await shownValues(db, items.map((i) => i.photo_id), DATES);
  const ids = (i: ShiftItem) => Object.values(shown.get(i.photo_id) ?? {}).map((v) => v.assertion_id).sort().join();
  const go = items.filter((i) => ids(i) === [...i.new].sort().join());
  const skipped = items.length - go.length;
  const back = JSON.stringify(go.flatMap((i) => i.old));
  const prev = (n: number) => `(SELECT json_extract(j.value, '$[${n}]') FROM json_each(?1) j WHERE json_extract(j.value, '$[0]') = assertions.id)`;
  await db.batch([
    db.prepare("UPDATE assertions SET status = 'superseded' WHERE id IN (SELECT value FROM json_each(?)) AND status = 'accepted'")
      .bind(JSON.stringify(go.flatMap((i) => i.new))),
    db.prepare(`UPDATE assertions SET status = ${prev(1)}, pending = ${prev(2)} WHERE status = 'superseded' AND id IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`)
      .bind(back),
    audit(db, email, "date_shift_undo", "date_shift", s.id, { undone: go.length, skipped }),
  ]);
  return c.json({ undone: go.length, skipped });
});
