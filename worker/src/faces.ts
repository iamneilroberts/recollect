import { Hono } from "hono";
import type { HEnv } from "./batches";
import { audit, canDecide, egressFields, myRequests, personEgress } from "./egress";
import { type AssertionRow, liveAssertions, markStale, resolve } from "./shown";
import { newId } from "./ulid";
import { forgetGedcom } from "./gedcom";
import { logFaces } from "./activity";
import { FACES_TO_NAME, isSensitive, notHidden, toNameFront } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;

// ---- helpers shared with jobs.ts, batches.ts and index.ts ----

/** Queue a faces job for a photo unless one for that photo is already queued. */
export const queueFaces = (db: D1Database, photoId: string) => {
  const now = Date.now();
  return db.prepare(
    `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
     SELECT ?1, 'faces', 'queued', json_object('photo_id', ?2), ?3, ?3
     WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'faces' AND status = 'queued' AND json_extract(payload, '$.photo_id') = ?2)`,
  ).bind(newId(now), photoId, now);
};

/** Queue a match job unless one is already queued. */
export const queueMatch = (db: D1Database) => {
  const now = Date.now();
  return db.prepare(
    `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
     SELECT ?1, 'match', 'queued', '{}', ?2, ?2
     WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'match' AND status = 'queued')`,
  ).bind(newId(now), now);
};

/**
 * Queue a match job that starts from these photos (M5 level 2): their batch first, then the same place and period,
 * then the rest (/agent/faces/labels?focus=). A match job already queued takes the photos into its focus.
 */
export const queueMatchFocus = (db: D1Database, photoIds: string[]) => {
  const now = Date.now(), focus = JSON.stringify([...new Set(photoIds)]);
  return [
    // the new photos first, then the older focus not among them, at most 100
    db.prepare(
      `UPDATE jobs SET updated_at = ?2, payload = json_object('focus', json((SELECT json_group_array(value ORDER BY g, k) FROM (
         SELECT value, g, k FROM (SELECT value, 0 AS g, key AS k FROM json_each(?1)
                                  UNION ALL SELECT value, 1, key FROM json_each(COALESCE(json_extract(jobs.payload, '$.focus'), '[]'))
                                    WHERE value NOT IN (SELECT value FROM json_each(?1)))
         ORDER BY g, k LIMIT 100))))
       WHERE kind = 'match' AND status = 'queued'`,
    ).bind(focus, now),
    db.prepare(
      `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
       SELECT ?1, 'match', 'queued', json_object('focus', json(?2)), ?3, ?3
       WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'match' AND status = 'queued')`,
    ).bind(newId(now), focus, now),
  ];
};

const COUNTS = `faces_total = (SELECT COUNT(*) FROM faces f WHERE f.photo_id = photos.id),
  identified_count = (SELECT COUNT(*) FROM faces f WHERE f.photo_id = photos.id AND f.status = 'confirmed'),
  unidentified_count = (SELECT COUNT(*) FROM faces f WHERE f.photo_id = photos.id AND f.status IN ('unknown','suggested')),
  auto_count = (SELECT COUNT(*) FROM faces f WHERE f.photo_id = photos.id AND f.status = 'auto'),
  ignored_count = (SELECT COUNT(*) FROM faces f WHERE f.photo_id = photos.id AND f.status = 'ignored')`;

/**
 * Auto-tags: a suggestion becomes 'auto' when its score reaches the level the user chose (settings
 * 'auto_tag_threshold'; absent = off), it clearly beats the next person (margin from the homelab), and
 * the person has enough confirmed detected faces to be matched against. Anything else stays 'suggested'.
 * Run after every match or faces result and after the level changes; it also recounts the photos.
 */
export const AUTO_MIN_SAMPLES = 3;
export const AUTO_MIN_MARGIN = 0.05;
export const autoStatusStatements = (db: D1Database) => [
  db.prepare(
    `UPDATE faces SET status = CASE WHEN
         match_score >= (SELECT CAST(value AS REAL) FROM settings WHERE key = 'auto_tag_threshold')
         AND COALESCE(json_extract(match_basis, '$.margin'), 0) >= ?1
         AND (SELECT COUNT(*) FROM faces c WHERE c.person_id = faces.person_id AND c.status = 'confirmed' AND c.manual = 0) >= ?2
       THEN 'auto' ELSE 'suggested' END
     WHERE status IN ('suggested','auto')`,
  ).bind(AUTO_MIN_MARGIN, AUTO_MIN_SAMPLES),
  db.prepare(`UPDATE photos SET ${COUNTS} WHERE id IN (SELECT photo_id FROM faces WHERE status IN ('suggested','auto'))`),
];

/** Recompute the four counts of the given photos. */
export const recountPhotos = (db: D1Database, photoIds: string[]) =>
  db.prepare(`UPDATE photos SET ${COUNTS} WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(photoIds));

/** Recompute the counts of every photo that has one of the given faces. */
export const recountOfFaces = (db: D1Database, faceIds: string[]) =>
  db.prepare(
    `UPDATE photos SET ${COUNTS} WHERE id IN (SELECT photo_id FROM faces WHERE id IN (SELECT value FROM json_each(?)))`,
  ).bind(JSON.stringify(faceIds));

export type PhotoYears = { year_lo: number | null; year_hi: number | null; date_locked: boolean };
const NO_YEARS: PhotoYears = { year_lo: null, year_hi: null, date_locked: false };

const yearOf = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isInteger(v)) return v;
  const m = typeof v === "string" ? /^(\d{4})/.exec(v) : null;
  return m ? Number(m[1]) : null;
};

/**
 * Current best date range per photo, in years: the shown date range (`resolve` in shown.ts, which takes both ends
 * from one source so the range is never reversed); pending values are left out.
 * With only one of the two fields, it gives both ends. `photoIds` null = every photo that has a face.
 */
export async function photoYears(db: D1Database, photoIds: string[] | null): Promise<Map<string, PhotoYears>> {
  const scope = photoIds ? "IN (SELECT value FROM json_each(?))" : "IN (SELECT DISTINCT photo_id FROM faces)";
  const stmt = db.prepare(
    `SELECT id, subject_id, field, value, source, confidence, evidence, locked FROM assertions
     WHERE subject_type = 'photo' AND field IN ('date_earliest','date_latest') AND status NOT IN ('superseded','rejected')
       AND pending = 0 AND subject_id ${scope}`,
  );
  const { results } = await (photoIds ? stmt.bind(JSON.stringify(photoIds)) : stmt).all<AssertionRow>();
  const out = new Map<string, PhotoYears>();
  for (const [id, s] of resolve(results)) {
    const lo = yearOf(s.date_earliest?.value) ?? yearOf(s.date_latest?.value);
    const hi = yearOf(s.date_latest?.value) ?? lo;
    if (lo === null || hi === null) continue;
    out.set(id, { year_lo: lo, year_hi: hi, date_locked: !!(s.date_earliest?.locked || s.date_latest?.locked) });
  }
  return out;
}

// ---- agent routes ----

export const faceAgent = new Hono<HEnv>();

faceAgent.get("/photos/:id", async (c) => {
  const id = c.req.param("id");
  if (!ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  const p = await c.env.DB.prepare("SELECT id, rotation, rotation_source, copies_v FROM photos WHERE id = ?").bind(id).first();
  if (!p) return c.json({ error: "not found" }, 404);
  const y = (await photoYears(c.env.DB, [id])).get(id) ?? NO_YEARS;
  return c.json({ ...p, ...y });
});

faceAgent.get("/photos/:id/web", async (c) => {
  const id = c.req.param("id");
  if (!ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  // with a kept restoration (#7), face finding and the AI read the saved plain copy, not added colors or upscaling;
  // shown=1 (the colour backfill, #31) reads the copy the family sees
  const plain = c.req.query("shown") === "1" ? null : await c.env.BUCKET.get(`plain/web/${id}.webp`);
  const obj = plain ?? (await c.env.BUCKET.get(`web/${id}.webp`));
  if (!obj) return c.json({ error: "not found" }, 404);
  return new Response(obj.body, { headers: { "Content-Type": "image/webp", "Content-Length": String(obj.size) } });
});

faceAgent.get("/faces/labels", async (c) => {
  const db = c.env.DB;
  const focus = [...new Set((c.req.query("focus") ?? "").split(",").filter(Boolean))];
  if (focus.length > 100 || !focus.every((x) => ID_RE.test(x))) return c.json({ error: "focus must be up to 100 photo ids" }, 400);
  const [people, confirmed, rejected, open, years] = await Promise.all([
    db.prepare("SELECT id, birth_year, death_year FROM people ORDER BY id").all(),
    db.prepare("SELECT id AS face_id, person_id, photo_id FROM faces WHERE status = 'confirmed' AND manual = 0 ORDER BY id").all<any>(),
    db.prepare("SELECT face_id, person_id FROM face_rejections ORDER BY face_id, person_id").all(),
    db.prepare(
      `SELECT f.id AS face_id, f.photo_id FROM faces f JOIN photos p ON p.id = f.photo_id
       WHERE f.status IN ('unknown','suggested','auto') AND p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL ORDER BY f.id`,
    ).all<any>(),
    photoYears(db, null),
  ]);
  const yr = (photoId: string) => years.get(photoId) ?? NO_YEARS;
  const tier = focus.length ? await focusTiers(db, focus, open.results.map((f) => f.photo_id as string), years) : null;
  const openOut = open.results.map((f) => ({ face_id: f.face_id, year_lo: yr(f.photo_id).year_lo, year_hi: yr(f.photo_id).year_hi, date_locked: yr(f.photo_id).date_locked,
    ...(tier ? { tier: tier(f.photo_id) } : {}) }));
  if (tier) openOut.sort((a: any, b: any) => a.tier - b.tier); // stable: face id order within a tier
  return c.json({
    people: people.results,
    confirmed: confirmed.results.map((f) => ({ face_id: f.face_id, person_id: f.person_id, year_lo: yr(f.photo_id).year_lo, year_hi: yr(f.photo_id).year_hi })),
    rejected: rejected.results,
    open: openOut,
  });
});

/**
 * The match order around the focus photos: 0 = the same batch as one of them, 1 = the same shown place record as one
 * of them and an overlapping period (a photo without dates overlaps any), 2 = the rest.
 */
async function focusTiers(db: D1Database, focus: string[], photoIds: string[], years: Map<string, PhotoYears>) {
  const all = [...new Set([...focus, ...photoIds])];
  const [{ results }, places] = await Promise.all([
    db.prepare("SELECT id, batch_id FROM photos WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(all)).all<{ id: string; batch_id: string }>(),
    liveAssertions(db, all, ["place"]).then(resolve),
  ]);
  const batchOf = new Map(results.map((r) => [r.id, r.batch_id]));
  const placeOf = (id: string) => places.get(id)?.place?.ref_id ?? null;
  const overlap = (a?: PhotoYears, b?: PhotoYears) => !a || !b || (a.year_lo! <= b.year_hi! && b.year_lo! <= a.year_hi!);
  const batches = new Set(focus.map((id) => batchOf.get(id)));
  const spots = focus.filter((id) => placeOf(id)).map((id) => ({ place: placeOf(id), years: years.get(id) }));
  return (photoId: string) =>
    batches.has(batchOf.get(photoId)) ? 0 : spots.some((s) => s.place === placeOf(photoId) && overlap(s.years, years.get(photoId))) ? 1 : 2;
}

// ---- browser routes ----

export const faceApi = new Hono<HEnv>();

const isStr = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
const isYear = (v: unknown) => Number.isInteger(v) && (v as number) >= 1800 && (v as number) <= 2100;
const orNull = (v: unknown, ok: (x: unknown) => boolean) => v === null || ok(v);

type PersonIn = {
  display_name?: string; full_name?: string | null; nicknames?: string[] | null; relation_to_me?: string | null;
  birth_year?: number | null; death_year?: number | null; notes?: string | null;
};

/** Validates the person fields present in `b` (all of them optional when `partial`). Returns the picked fields or an error. */
export function validatePerson(b: any, partial: boolean): { ok: true; value: PersonIn } | { ok: false } {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false };
  const v: PersonIn = {};
  const has = (k: string) => b[k] !== undefined;
  if (has("display_name")) {
    if (typeof b.display_name !== "string" || !b.display_name.trim() || b.display_name.trim().length > 100) return { ok: false };
    v.display_name = b.display_name.trim();
  } else if (!partial) return { ok: false };
  for (const [k, max] of [["full_name", 200], ["relation_to_me", 100], ["notes", 2000]] as const) {
    if (!has(k)) continue;
    if (!orNull(b[k], (x) => isStr(x, max))) return { ok: false };
    (v as any)[k] = b[k];
  }
  if (has("nicknames")) {
    const n = b.nicknames;
    if (!orNull(n, (x) => Array.isArray(x) && x.length <= 10 && x.every((s) => isStr(s, 100)))) return { ok: false };
    v.nicknames = n;
  }
  for (const k of ["birth_year", "death_year"] as const) {
    if (!has(k)) continue;
    if (!orNull(b[k], isYear)) return { ok: false };
    v[k] = b[k];
  }
  return { ok: true, value: v };
}

const personOut = (p: any) => ({ ...p, nicknames: p.nicknames ? JSON.parse(p.nicknames) : null });

export function insertPerson(db: D1Database, v: PersonIn, email: string) {
  const id = newId();
  const now = Date.now();
  return {
    id,
    stmt: db.prepare(
      `INSERT INTO people (id, display_name, full_name, nicknames, relation_to_me, birth_year, death_year, notes, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, v.display_name, v.full_name ?? null, v.nicknames ? JSON.stringify(v.nicknames) : null, v.relation_to_me ?? null,
      v.birth_year ?? null, v.death_year ?? null, v.notes ?? null, email, now, now),
  };
}

const VISIBLE = `photo_id IN (SELECT id FROM photos WHERE status = 'ready' AND discarded = 0 AND ${notHidden("photos")})`;

/** Choose the face shot shown for a person: `{face_id}` (one of their confirmed faces), or `{face_id: null}` to let the app choose. */
faceApi.put("/people/:id/cover", async (c) => {
  const db = c.env.DB, id = c.req.param("id");
  const b: any = await c.req.json().catch(() => null);
  if (!ID_RE.test(id) || !b || !(b.face_id === null || (typeof b.face_id === "string" && ID_RE.test(b.face_id)))) return c.json({ error: "invalid body" }, 400);
  if (b.face_id && !(await db.prepare("SELECT 1 AS x FROM faces WHERE id = ? AND person_id = ? AND status = 'confirmed'").bind(b.face_id, id).first()))
    return c.json({ error: "that face isn't confirmed as this person" }, 400);
  const r = await db.prepare("UPDATE people SET cover_face_id = ?, updated_at = ? WHERE id = ?").bind(b.face_id, Date.now(), id).run();
  if (!r.meta.changes) return c.json({ error: "not found" }, 404);
  return c.json({ cover_face_id: b.face_id });
});

faceApi.get("/people", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT pe.id, pe.display_name, pe.relation_to_me, pe.birth_year,
            (SELECT COUNT(*) FROM faces f WHERE f.person_id = pe.id AND f.status = 'confirmed' AND f.${VISIBLE}) AS confirmed_count,
            (SELECT COUNT(*) FROM faces f WHERE f.person_id = pe.id AND f.status = 'suggested' AND f.${VISIBLE}) AS suggested_count,
            (SELECT COUNT(*) FROM faces f WHERE f.person_id = pe.id AND f.status = 'auto' AND f.${VISIBLE}) AS auto_count,
            cf.photo_id AS c_photo, cp.copies_v AS c_v, cp.rotation AS c_rot, cf.x AS c_x, cf.y AS c_y, cf.w AS c_w, cf.h AS c_h, ${isSensitive("cp")} AS c_sens
     FROM people pe
     LEFT JOIN faces cf ON cf.id = (SELECT f.id FROM faces f WHERE f.person_id = pe.id AND f.status = 'confirmed' AND f.${VISIBLE}
                                    ORDER BY f.id IS pe.cover_face_id DESC, f.w * f.h >= 1, f.w * f.h DESC, f.id LIMIT 1)
     LEFT JOIN photos cp ON cp.id = cf.photo_id
     ORDER BY pe.display_name COLLATE NOCASE, pe.id`,
  ).all<any>();
  return c.json(results.map((r) => ({
    id: r.id, display_name: r.display_name, relation_to_me: r.relation_to_me, birth_year: r.birth_year,
    confirmed_count: r.confirmed_count, suggested_count: r.suggested_count, auto_count: r.auto_count,
    cover: r.c_photo ? { photo_id: r.c_photo, copies_v: r.c_v, rotation: r.c_rot, x: r.c_x, y: r.c_y, w: r.c_w, h: r.c_h, sensitive: !!r.c_sens } : null,
  })));
});

faceApi.post("/people", async (c) => {
  const v = validatePerson(await c.req.json().catch(() => null), false);
  if (!v.ok) return c.json({ error: "invalid body" }, 400);
  const { id, stmt } = insertPerson(c.env.DB, v.value, c.get("email"));
  await stmt.run();
  return c.json(personOut(await c.env.DB.prepare("SELECT * FROM people WHERE id = ?").bind(id).first()));
});

faceApi.patch("/people/:id", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const cur = ID_RE.test(id) ? await db.prepare("SELECT * FROM people WHERE id = ?").bind(id).first<any>() : null;
  if (!cur) return c.json({ error: "not found" }, 404);
  const raw = await c.req.json().catch(() => null);
  const v = validatePerson(raw, true);
  const eg = egressFields(raw);
  if (!v.ok || !eg) return c.json({ error: "invalid body" }, 400);
  const email = c.get("email");
  // the sharing preference and steward: only the linked user, the steward, or an admin
  if (Object.keys(eg).length) {
    if (!(await canDecide(db, id, email, c.get("role")))) return c.json({ error: "forbidden" }, 403);
    if (eg.steward_email && !(await db.prepare("SELECT 1 AS x FROM users WHERE email = ?").bind(eg.steward_email).first()))
      return c.json({ error: "steward must be a member" }, 400);
  }
  const val = v.value as Record<string, unknown>;
  const birth = val.birth_year !== undefined ? val.birth_year : cur.birth_year;
  const death = val.death_year !== undefined ? val.death_year : cur.death_year;
  if (typeof birth === "number" && typeof death === "number" && death < birth) return c.json({ error: "death_year is before birth_year" }, 400);
  const keys = Object.keys(val);
  const stmts: D1PreparedStatement[] = [];
  if (keys.length) {
    const args = keys.map((k) => (k === "nicknames" && val[k] ? JSON.stringify(val[k]) : val[k]));
    // a person's save: a field a family tree file filled is theirs now (#11)
    stmts.push(db.prepare(`UPDATE people SET ${keys.map((k) => `${k} = ?`).join(", ")}${forgetGedcom(keys)}, updated_at = ? WHERE id = ?`).bind(...args, Date.now(), id));
    if (birth !== cur.birth_year || death !== cur.death_year) stmts.push(queueMatch(db));
    if (birth !== cur.birth_year || death !== cur.death_year || (val.display_name !== undefined && val.display_name !== cur.display_name))
      stmts.push(markStale(db, "id IN (SELECT photo_id FROM faces WHERE person_id = ? AND status = 'confirmed')", id));
  }
  const egKeys = Object.keys(eg) as (keyof typeof eg)[];
  if (egKeys.length) {
    stmts.push(
      db.prepare(`UPDATE people SET ${egKeys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).bind(...egKeys.map((k) => eg[k]), Date.now(), id),
      audit(db, email, "egress_pref", "person", id, Object.fromEntries(egKeys.map((k) => [k, { from: cur[k], to: eg[k] }]))),
    );
  }
  if (stmts.length) await db.batch(stmts);
  const out = await db.prepare("SELECT * FROM people WHERE id = ?").bind(id).first<any>();
  return c.json({ ...personOut(out), ...(await personEgress(db, out, email, c.get("role"))) });
});

faceApi.get("/people/:id", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const person = ID_RE.test(id) ? await db.prepare("SELECT * FROM people WHERE id = ?").bind(id).first<any>() : null;
  if (!person) return c.json({ error: "not found" }, 404);
  const { results } = await db.prepare(
    `SELECT f.id AS face_id, f.photo_id, p.copies_v, p.rotation, f.x, f.y, f.w, f.h, f.status, f.match_score, f.match_basis,
            ${isSensitive("p")} AS sensitive
     FROM faces f JOIN photos p ON p.id = f.photo_id
     WHERE f.person_id = ? AND f.status IN ('confirmed','suggested','auto') AND p.status = 'ready' AND p.discarded = 0 AND ${notHidden("p")}`,
  ).bind(id).all<any>();
  const years = await photoYears(db, [...new Set(results.map((r) => r.photo_id as string))]);
  const withYears = results.map((r) => {
    const y = years.get(r.photo_id) ?? NO_YEARS;
    const { status, match_score, match_basis, ...face } = r;
    return { status, face: { ...face, sensitive: !!face.sensitive, year_lo: y.year_lo, year_hi: y.year_hi }, match_score, match_basis };
  });
  const t = (f: { year_lo: number | null; year_hi: number | null }) => (f.year_lo === null ? Infinity : (f.year_lo + (f.year_hi as number)) / 2);
  const confirmed = withYears.filter((r) => r.status === "confirmed").map((r) => r.face)
    .sort((a, b) => t(a) - t(b) || (a.photo_id < b.photo_id ? -1 : a.photo_id > b.photo_id ? 1 : a.face_id < b.face_id ? -1 : 1));
  const open = (status: string) => withYears.filter((r) => r.status === status)
    .sort((a, b) => b.match_score - a.match_score || (a.face.face_id < b.face.face_id ? -1 : 1)).slice(0, 500)
    .map((r) => ({ ...r.face, match_score: r.match_score, match_basis: r.match_basis ? JSON.parse(r.match_basis) : null }));
  return c.json({
    ...personOut(person), ...(await personEgress(db, person, c.get("email"), c.get("role"))),
    confirmed, suggested: open("suggested"), auto: open("auto"),
  });
});

// ---- face actions ----

const clearSuggestion = "person_id = NULL, match_score = NULL, match_basis = NULL, confirmed_by = NULL, confirmed_at = NULL";

faceApi.post("/faces/bulk", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const ids = b?.face_ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 500 || !ids.every((x) => typeof x === "string" && ID_RE.test(x)) ||
      !["confirm", "reject"].includes(b.action)) return c.json({ error: "invalid body" }, 400);
  const sel = JSON.stringify([...new Set(ids)]);
  const db = c.env.DB;
  const now = Date.now();
  const pick = "id IN (SELECT value FROM json_each(?)) AND status IN ('suggested','auto')";
  const act = b.action === "confirm"
    ? db.prepare(`UPDATE faces SET status = 'confirmed', unprompted = 0, confirmed_by = ?, confirmed_at = ?, updated_at = ? WHERE ${pick}`).bind(c.get("email"), now, now, sel)
    : db.prepare(`UPDATE faces SET status = 'unknown', person_id = NULL, match_score = NULL, match_basis = NULL, updated_at = ? WHERE ${pick}`).bind(now, sel);
  const stmts: D1PreparedStatement[] = [];
  if (b.action === "reject")
    stmts.push(db.prepare(`INSERT OR IGNORE INTO face_rejections (face_id, person_id, created_at) SELECT id, person_id, ? FROM faces WHERE ${pick}`).bind(now, sel));
  const focus = b.action === "confirm"
    ? (await db.prepare(`SELECT DISTINCT photo_id FROM faces WHERE ${pick} LIMIT 100`).bind(sel).all<{ photo_id: string }>()).results.map((r) => r.photo_id)
    : [];
  stmts.push(act, recountOfFaces(db, JSON.parse(sel)), ...(focus.length ? queueMatchFocus(db, focus) : [queueMatch(db)]));
  if (b.action === "confirm") stmts.push(markStale(db, "id IN (SELECT photo_id FROM faces WHERE id IN (SELECT value FROM json_each(?)))", sel), logFaces(db, c.get("email"), JSON.parse(sel), now));
  const res = await db.batch(stmts);
  return c.json({ changed: res[b.action === "reject" ? 1 : 0].meta.changes });
});

faceApi.post("/faces/:id", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const face = ID_RE.test(id) ? await db.prepare("SELECT id, photo_id, status, person_id, match_score, match_basis, manual FROM faces WHERE id = ?").bind(id).first<any>() : null;
  if (!face) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  const now = Date.now();
  const email = c.get("email");
  const stmts: D1PreparedStatement[] = [];
  const confirm = (personId: string) => {
    const keep = face.person_id === personId; // a suggestion for the same person keeps its score and basis
    if (keep && face.status === "confirmed") return; // already this person: who named it and when stay as they were
    // renaming a named face: it is not the old person, so never suggest them for it again
    if (face.status === "confirmed" && !keep)
      stmts.push(db.prepare("INSERT OR IGNORE INTO face_rejections (face_id, person_id, created_at) VALUES (?, ?, ?)").bind(id, face.person_id, now));
    stmts.push(
      db.prepare("DELETE FROM face_rejections WHERE face_id = ? AND person_id = ?").bind(id, personId),
      db.prepare(
        `UPDATE faces SET status = 'confirmed', person_id = ?, match_score = ?, match_basis = ?, unprompted = ?, confirmed_by = ?, confirmed_at = ?, updated_at = ? WHERE id = ?`,
      ).bind(personId, keep ? face.match_score : null, keep ? face.match_basis : null, keep ? 0 : 1, email, now, now, id),
    );
  };

  // `expect` (optional): the status the caller saw. A face someone else changed since is left alone (the help feed's stale cards).
  if (b?.expect !== undefined && b.expect !== face.status) return c.json({ error: "someone just answered this one", status: face.status }, 409);
  // a hand-placed face is always named: it can be renamed or removed, nothing else
  if (face.manual && !["confirm", "new_person", "clear"].includes(b?.action)) return c.json({ error: "not for a placed face" }, 400);
  switch (b?.action) {
    case "confirm": {
      if (typeof b.person_id !== "string" || !ID_RE.test(b.person_id) ||
          !(await db.prepare("SELECT 1 AS x FROM people WHERE id = ?").bind(b.person_id).first())) return c.json({ error: "unknown person" }, 400);
      confirm(b.person_id);
      break;
    }
    case "new_person": {
      const v = validatePerson(b.person, false);
      if (!v.ok) return c.json({ error: "invalid body" }, 400);
      const p = insertPerson(db, { display_name: v.value.display_name, relation_to_me: v.value.relation_to_me, birth_year: v.value.birth_year }, email);
      stmts.push(p.stmt);
      confirm(p.id);
      break;
    }
    case "reject":
      if (face.status !== "suggested" && face.status !== "auto") return c.json({ error: "face has no suggestion" }, 400);
      stmts.push(
        db.prepare("INSERT OR IGNORE INTO face_rejections (face_id, person_id, created_at) VALUES (?, ?, ?)").bind(id, face.person_id, now),
        db.prepare(`UPDATE faces SET status = 'unknown', ${clearSuggestion}, updated_at = ? WHERE id = ?`).bind(now, id),
      );
      break;
    case "ignore":
      stmts.push(db.prepare(`UPDATE faces SET status = 'ignored', ${clearSuggestion}, updated_at = ? WHERE id = ?`).bind(now, id));
      break;
    case "unignore":
      if (face.status !== "ignored") return c.json({ error: "face is not ignored" }, 400);
      stmts.push(db.prepare(`UPDATE faces SET status = 'unknown', updated_at = ? WHERE id = ?`).bind(now, id));
      break;
    case "clear":
      if (face.status !== "confirmed") return c.json({ error: "face is not confirmed" }, 400);
      stmts.push(face.manual
        ? db.prepare("DELETE FROM faces WHERE id = ?").bind(id)
        : db.prepare(`UPDATE faces SET status = 'unknown', ${clearSuggestion}, updated_at = ? WHERE id = ?`).bind(now, id));
      break;
    default:
      return c.json({ error: "invalid body" }, 400);
  }
  // a newly named face starts matching from its own photo's batch, place and period (M5 level 2)
  const named = b.action === "confirm" || b.action === "new_person";
  stmts.push(recountPhotos(db, [face.photo_id]), ...(named ? queueMatchFocus(db, [face.photo_id]) : [queueMatch(db)]));
  if (["confirm", "new_person", "clear"].includes(b.action)) stmts.push(markStale(db, "id = ?", face.photo_id));
  if (named) stmts.push(logFaces(db, email, [id], now)); // nothing when it was already this person
  await db.batch(stmts);
  const out = await db.prepare(
    "SELECT id, photo_id, status, person_id, match_score, match_basis FROM faces WHERE id = ?",
  ).bind(id).first<any>();
  const counts = await db.prepare("SELECT faces_total, identified_count, unidentified_count, ignored_count FROM photos WHERE id = ?").bind(face.photo_id).first();
  return c.json({ face: out ? { ...out, match_basis: out.match_basis ? JSON.parse(out.match_basis) : null } : null, counts });
});

const inUnit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

/** Place a face by hand where none was detected, and name it: {x, y, w, h} (0..1 of the stored image) plus person_id or person. */
faceApi.post("/photos/:id/faces", async (c) => {
  const photoId = c.req.param("id");
  const db = c.env.DB;
  const photo = ID_RE.test(photoId) ? await db.prepare("SELECT id FROM photos WHERE id = ? AND status = 'ready' AND discarded = 0").bind(photoId).first() : null;
  if (!photo) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  const box = b && [b.x, b.y, b.w, b.h].every(inUnit) && b.w >= 0.005 && b.h >= 0.005 && b.x + b.w <= 1.0001 && b.y + b.h <= 1.0001;
  if (!box) return c.json({ error: "invalid box" }, 400);
  const email = c.get("email");
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  let personId: string;
  if (b.person_id !== undefined) {
    if (typeof b.person_id !== "string" || !ID_RE.test(b.person_id) ||
        !(await db.prepare("SELECT 1 AS x FROM people WHERE id = ?").bind(b.person_id).first())) return c.json({ error: "unknown person" }, 400);
    personId = b.person_id;
  } else {
    const v = validatePerson(b.person, false);
    if (!v.ok) return c.json({ error: "invalid body" }, 400);
    const p = insertPerson(db, { display_name: v.value.display_name, relation_to_me: v.value.relation_to_me, birth_year: v.value.birth_year }, email);
    stmts.push(p.stmt);
    personId = p.id;
  }
  const id = newId();
  stmts.push(
    db.prepare(
      `INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, manual, unprompted, confirmed_by, confirmed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'confirmed', ?, 1, 1, ?, ?, ?, ?)`,
    ).bind(id, photoId, b.x, b.y, b.w, b.h, personId, email, now, now, now),
    recountPhotos(db, [photoId]),
    markStale(db, "id = ?", photoId),
    logFaces(db, email, [id], now),
  );
  await db.batch(stmts);
  return c.json({ face: { id, photo_id: photoId, status: "confirmed", person_id: personId, manual: 1 } });
});

faceApi.get("/review", async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "200", 10) || 200, 1), 500);
  const where = `${toNameFront("photos")} AND unidentified_count > 0`; // the photos FACES_TO_NAME counts, so the list adds up to it
  const [list, totals] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, ready_at, width, height, rotation, copies_v, batch_id, faces_total, identified_count, unidentified_count, ignored_count,
              ${isSensitive("photos")} AS sensitive
       FROM photos WHERE ${where} ORDER BY unidentified_count DESC, ready_at DESC, id DESC LIMIT ?`,
    ).bind(limit).all(),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS photos, ${FACES_TO_NAME} AS unidentified,
              (SELECT COALESCE(SUM(auto_count), 0) FROM photos WHERE status = 'ready' AND discarded = 0 AND ${notHidden("photos")}) AS auto
       FROM photos WHERE ${where}`,
    ).first(),
  ]);
  const requests = (await myRequests(c.env.DB, c.get("email"), c.get("role"))).length;
  return c.json({ photos: list.results.map((p: any) => ({ ...p, sensitive: !!p.sensitive })), totals: { ...totals, requests } });
});

// ---- users ----

const userOut = (db: D1Database, email: string) => db.prepare("SELECT email, role, person_id FROM users WHERE email = ?").bind(email).first();

async function linkPerson(c: any, email: string) {
  const b: any = await c.req.json().catch(() => null);
  const pid = b?.person_id;
  if (!b || !(pid === null || (typeof pid === "string" && ID_RE.test(pid)))) return c.json({ error: "invalid body" }, 400);
  if (pid !== null && !(await c.env.DB.prepare("SELECT 1 AS x FROM people WHERE id = ?").bind(pid).first())) return c.json({ error: "unknown person" }, 400);
  // one account per person (a linked account decides whether that person's photos may leave the vault)
  if (pid !== null && (await c.env.DB.prepare("SELECT 1 AS x FROM users WHERE person_id = ? AND email != ?").bind(pid, email).first()))
    return c.json({ error: "person already linked to another account" }, 409);
  await c.env.DB.prepare("UPDATE users SET person_id = ? WHERE email = ?").bind(pid, email).run();
  return c.json(await userOut(c.env.DB, email));
}

faceApi.get("/users/me", async (c) => c.json(await userOut(c.env.DB, c.get("email"))));
// linking makes the account the person's decider for sharing (M4), so only an admin links, themselves included
faceApi.patch("/users/me", (c) => (c.get("role") === "admin" ? linkPerson(c, c.get("email")) : c.json({ error: "forbidden" }, 403)));
faceApi.patch("/users/:email", async (c) => {
  if (c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  const email = decodeURIComponent(c.req.param("email")).toLowerCase();
  if (!(await userOut(c.env.DB, email))) return c.json({ error: "not found" }, 404);
  return linkPerson(c, email);
});

// ---- auto-tags: the level, and the tags to review ----

const ELIGIBLE = `f.status IN ('suggested','auto') AND f.${VISIBLE} AND COALESCE(json_extract(f.match_basis, '$.margin'), 0) >= ?1
  AND (SELECT COUNT(*) FROM faces c WHERE c.person_id = f.person_id AND c.status = 'confirmed' AND c.manual = 0) >= ?2`;

/** The level, the scores of every suggestion that could become an auto-tag (so the slider can count live), and the auto-tags by person. */
faceApi.get("/auto", async (c) => {
  const db = c.env.DB;
  const [level, eligible, tags] = await Promise.all([
    db.prepare("SELECT value FROM settings WHERE key = 'auto_tag_threshold'").first<{ value: string }>(),
    db.prepare(`SELECT f.match_score AS s FROM faces f WHERE ${ELIGIBLE} ORDER BY f.match_score DESC`).bind(AUTO_MIN_MARGIN, AUTO_MIN_SAMPLES).all<{ s: number }>(),
    db.prepare(
      `SELECT f.id AS face_id, f.photo_id, p.copies_v, p.rotation, f.x, f.y, f.w, f.h, f.match_score, f.match_basis,
              pe.id AS person_id, pe.display_name, pe.relation_to_me, ${isSensitive("p")} AS sensitive
       FROM faces f JOIN photos p ON p.id = f.photo_id JOIN people pe ON pe.id = f.person_id
       WHERE f.status = 'auto' AND f.${VISIBLE}
       ORDER BY pe.display_name COLLATE NOCASE, pe.id, f.match_score DESC, f.id LIMIT 2000`,
    ).all<any>(),
  ]);
  const people = new Map<string, any>();
  for (const r of tags.results) {
    const p = people.get(r.person_id) ?? { id: r.person_id, display_name: r.display_name, relation_to_me: r.relation_to_me, faces: [] };
    p.faces.push({ face_id: r.face_id, photo_id: r.photo_id, copies_v: r.copies_v, rotation: r.rotation, x: r.x, y: r.y, w: r.w, h: r.h, sensitive: !!r.sensitive,
      match_score: r.match_score, match_basis: r.match_basis ? JSON.parse(r.match_basis) : null });
    people.set(r.person_id, p);
  }
  return c.json({
    threshold: level ? Number(level.value) : null, min_samples: AUTO_MIN_SAMPLES, min_margin: AUTO_MIN_MARGIN,
    scores: eligible.results.map((r) => r.s), people: [...people.values()],
  });
});

/** Set the level (0.40 to 0.95) or turn auto-tagging off (null). Admin only. Existing suggestions are re-sorted at once. */
faceApi.put("/auto/level", async (c) => {
  if (c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  const b: any = await c.req.json().catch(() => null);
  const t = b?.threshold;
  if (!(t === null || (typeof t === "number" && t >= 0.4 && t <= 0.95))) return c.json({ error: "invalid threshold" }, 400);
  const db = c.env.DB;
  await db.batch([
    t === null
      ? db.prepare("DELETE FROM settings WHERE key = 'auto_tag_threshold'")
      : db.prepare(
        `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('auto_tag_threshold', ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      ).bind(String(t), c.get("email"), Date.now()),
    ...autoStatusStatements(db),
    queueMatch(db), // re-score open faces so every suggestion carries its margin over the next person
  ]);
  const n = await db.prepare("SELECT COUNT(*) AS n FROM faces WHERE status = 'auto'").first<{ n: number }>();
  return c.json({ threshold: t, auto: n?.n ?? 0 });
});
