// #26 bulk apply: one date range, place, event, description or person to many selected photos at once.
// A bulk value is a person's edit (source user, locked), written like PATCH /api/photos/:id/fields. It replaces an
// empty, AI or batch value. A photo that shows a different value a person confirmed is left alone and listed as a
// conflict, unless the caller names it in `overwrite`.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { FIELDS } from "./enrich";
import { recountPhotos } from "./faces";
import { validDate } from "./priors";
import { getEvent, getPlace, ID_RE, Linker } from "./records";
import { markStale, shownValues, type Shown } from "./shown";
import { newId } from "./ulid";

const MAX_IDS = 500;
const KEYS = ["photo_ids", "date_earliest", "date_latest", "place", "place_id", "event", "event_id", "description", "person_id", "overwrite"];
/** A person tagged somewhere in a photo, with no face picked, is a placed face covering the whole picture. */
export const WHOLE_PHOTO = { x: 0, y: 0, w: 1, h: 1 };

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const idList = (v: unknown, max: number): string[] | null =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && ID_RE.test(x)) ? [...new Set(v as string[])] : null;
const inIds = "subject_type = 'photo' AND subject_id IN (SELECT value FROM json_each(?1)) AND field = ?2";

export const bulkApi = new Hono<HEnv>();

/**
 * {photo_ids, date_earliest + date_latest?, place | place_id?, event | event_id?, description?, person_id?, overwrite?}
 * -> {applied: {date, place, event, description, person}, unchanged, conflicts: [{photo_id, field, current, photo}], missing}
 */
bulkApi.post("/photos/bulk", async (c) => {
  const db = c.env.DB;
  const b: any = await c.req.json().catch(() => null);
  const bad = (error = "invalid body") => c.json({ error }, 400);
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

  const { results: photos } = await db.prepare(
    "SELECT id, batch_id, copies_v, rotation FROM photos WHERE id IN (SELECT value FROM json_each(?)) AND status = 'ready' AND discarded = 0",
  ).bind(JSON.stringify(ids)).all<{ id: string; batch_id: string; copies_v: number; rotation: number }>();
  const shown = await shownValues(db, photos.map((p) => p.id), ["date_earliest", "date_latest", "place", "event", "description"]);
  const email = c.get("email"), now = Date.now();
  const link = new Linker(db, email, true);
  const groups = new Map<string, { field: string; value: string; ref: string | null; ids: string[] }>();
  const write = (field: string, value: unknown, ref: string | null, id: string) => {
    const k = JSON.stringify([field, value, ref]);
    if (!groups.has(k)) groups.set(k, { field, value: JSON.stringify(value), ref, ids: [] });
    groups.get(k)!.ids.push(id);
  };
  const applied = { date: 0, place: 0, event: 0, description: 0, person: 0 };
  const conflicts: { photo_id: string; field: string; current: unknown; photo: { id: string; copies_v: number; rotation: number } }[] = [];
  let unchanged = 0;
  /** Whether to write: not when the photo already shows it, nor over a different value a person confirmed (a conflict). */
  const decide = (p: (typeof photos)[number], field: keyof typeof applied, same: boolean, locked: boolean, current: unknown) => {
    if (same) { unchanged++; return false; }
    if (locked && !overwrite.has(p.id)) { conflicts.push({ photo_id: p.id, field, current, photo: { id: p.id, copies_v: p.copies_v, rotation: p.rotation } }); return false; }
    applied[field]++;
    return true;
  };

  for (const p of photos) {
    const s: Record<string, Shown> = shown.get(p.id) ?? {};
    const lo = dates ? b.date_earliest : (s.date_earliest?.value as string | undefined), hi = dates ? b.date_latest : (s.date_latest?.value as string | undefined);
    const where = { batch: p.batch_id, lo, hi };
    if (dates && decide(p, "date", s.date_earliest?.value === lo && s.date_latest?.value === hi, !!(s.date_earliest?.locked || s.date_latest?.locked),
        [s.date_earliest?.value ?? null, s.date_latest?.value ?? null])) {
      write("date_earliest", lo, null, p.id);
      write("date_latest", hi, null, p.id);
    }
    if (doPlace) {
      const ref = placeRec ? placeRec.id : await link.place(place as any, where);
      const value = placeRec ? { name: placeRec.name, city: placeRec.city, state: placeRec.state, country: placeRec.country } : place;
      if (decide(p, "place", !!ref && s.place?.ref_id === ref, !!s.place?.locked, s.place?.value ?? null)) write("place", value, ref, p.id);
    }
    if (doEvent) {
      const ref = eventRec ? eventRec.id : await link.event(event, where);
      if (decide(p, "event", !!ref && s.event?.ref_id === ref, !!s.event?.locked, s.event?.value ?? null)) write("event", eventRec ? eventRec.name : event, ref, p.id);
    }
    if (description !== undefined && decide(p, "description", s.description?.value === description, !!s.description?.locked, s.description?.value ?? null))
      write("description", description, null, p.id);
  }

  const stmts: D1PreparedStatement[] = [];
  for (const g of groups.values()) {
    const list = JSON.stringify(g.ids);
    stmts.push(
      db.prepare(`UPDATE assertions SET status = 'superseded' WHERE ${inIds} AND source = 'user' AND status != 'superseded'`).bind(list, g.field),
      db.prepare(`UPDATE assertions SET status = 'superseded', pending = 0 WHERE ${inIds} AND pending = 1`).bind(list, g.field),
      db.prepare(
        `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_by, created_at, ref_id)
         SELECT 'photo', value, ?2, ?3, 'user', NULL, '[]', 'accepted', 1, ?4, ?5, ?6 FROM json_each(?1)`,
      ).bind(list, g.field, g.value, email, now, g.ref),
    );
  }
  // records are made or confirmed only when a value of theirs is written
  if (applied.place || applied.event) stmts.push(...link.stmts);
  if (applied.place && placeRec) stmts.push(db.prepare("UPDATE places SET status = 'confirmed' WHERE id = ?").bind(placeRec.id));
  if (applied.event && eventRec) stmts.push(db.prepare("UPDATE events SET status = 'confirmed' WHERE id = ?").bind(eventRec.id));

  if (personId !== undefined && photos.length) {
    const { results: have } = await db.prepare(
      "SELECT DISTINCT photo_id FROM faces WHERE person_id = ? AND status = 'confirmed' AND photo_id IN (SELECT value FROM json_each(?))",
    ).bind(personId, JSON.stringify(photos.map((p) => p.id))).all<{ photo_id: string }>();
    const tagged = new Set(have.map((r) => r.photo_id));
    const add = photos.filter((p) => !tagged.has(p.id)).map((p) => p.id);
    unchanged += tagged.size;
    applied.person = add.length;
    if (add.length) {
      const { x, y, w, h } = WHOLE_PHOTO;
      stmts.push(
        db.prepare(
          `INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, manual, confirmed_by, confirmed_at, created_at, updated_at)
           SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?2, ?3, ?4, ?5, 0, 'confirmed', ?6, 1, ?7, ?8, ?8, ?8 FROM json_each(?1)`,
        ).bind(JSON.stringify(add.map((id) => [newId(now), id])), x, y, w, h, personId, email, now),
        recountPhotos(db, add),
        markStale(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(add)),
      );
    }
  }
  if (stmts.length) await db.batch(stmts);
  return c.json({ applied, unchanged, conflicts, missing: ids.length - photos.length });
});
