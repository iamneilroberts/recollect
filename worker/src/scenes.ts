// Look-alike photos across batches (#12). A `scenes` job on the homelab fingerprints each photo's whole scene (no faces,
// no AI) and posts pairs of photos from different batches that show the same spot. Pairs become suggestions to copy a
// place or event from one photo to the other; a person confirms each one. Nothing is applied on its own.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { logEdits } from "./activity";
import { dropPending } from "./enrich";
import { getEvent, getPlace, Linker, whereOf } from "./records";
import { type Shown, shownValues } from "./shown";
import { notFlagged } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
const FRONT = "status = 'ready' AND discarded = 0 AND back_of IS NULL";
// hidden and sensitive photos (#17, #20) take no part: not fingerprinted, paired or suggested
const usable = (t: string) => `${t}.status = 'ready' AND ${t}.discarded = 0 AND ${t}.back_of IS NULL AND ${notFlagged(t)}`;
const MAX_PAIRS = 2000;
const MAX_SUGGESTIONS = 200;
export const SCENES_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const FIELDS = ["place", "event"] as const;

/** Queue a scenes job unless one is waiting, running or finished within the cooldown, and only with 2+ batches. */
export const queueScenes = (db: D1Database, now: number) => db.prepare(
  `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
   SELECT 'scenes-' || ?1 || '-' || lower(hex(randomblob(4))), 'scenes', 'queued', '{}', ?1, ?1
   WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'scenes' AND (status IN ('queued','running') OR updated_at > ?2))
     AND (SELECT COUNT(DISTINCT batch_id) FROM photos WHERE ${FRONT}) >= 2`,
).bind(now, now - SCENES_COOLDOWN_MS);

export type Pair = { a: string; b: string; score: number };

/** {pairs} replaces the pairs; {unchanged: true} (no photo was fingerprinted since the last run) keeps them. */
export function validateScenesResult(r: unknown): { ok: true; value: Pair[] | null } | { ok: false; error: string } {
  if (typeof r === "object" && r !== null && Object.keys(r).length === 1 && (r as any).unchanged === true) return { ok: true, value: null };
  const pairs = (r as any)?.pairs;
  if (typeof r !== "object" || r === null || Object.keys(r).length !== 1 || !Array.isArray(pairs) || pairs.length > MAX_PAIRS)
    return { ok: false, error: `result must be {pairs} with at most ${MAX_PAIRS}` };
  for (const p of pairs)
    if (typeof p !== "object" || p === null || Object.keys(p).length !== 3 || !ID_RE.test(p.a) || !ID_RE.test(p.b) || !(p.a < p.b) ||
        typeof p.score !== "number" || !(p.score >= 0 && p.score <= 1)) return { ok: false, error: "pair must be {a, b, score} with a < b" };
  return { ok: true, value: pairs };
}

/** Replace the pairs; a pair of photos no longer shown or in one batch is left out. */
export const applyScenesResult = (db: D1Database, pairs: Pair[]) => db.batch([
  db.prepare("DELETE FROM scene_pairs"),
  db.prepare(
    `INSERT OR IGNORE INTO scene_pairs (a, b, score)
     SELECT json_extract(j.value, '$.a'), json_extract(j.value, '$.b'), json_extract(j.value, '$.score') FROM json_each(?) j
     JOIN photos pa ON pa.id = json_extract(j.value, '$.a') JOIN photos pb ON pb.id = json_extract(j.value, '$.b')
     WHERE pa.batch_id IS NOT pb.batch_id AND ${usable("pa")} AND ${usable("pb")}`,
  ).bind(JSON.stringify(pairs)),
]);

export const sceneAgent = new Hono<HEnv>();

sceneAgent.get("/scenes/photos", async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT p.id, p.batch_id, p.rotation, p.copies_v FROM photos p WHERE ${usable("p")} ORDER BY p.id LIMIT 20000`).all();
  return c.json({ photos: results });
});

// ---- suggestions (browser) ----

const label = (field: string, v: unknown) =>
  field === "place" && v && typeof v === "object"
    ? ["name", "city", "state", "country"].map((k) => (v as any)[k]).filter((x) => typeof x === "string" && x).join(", ")
    : String(v ?? "");
const sameValue = (field: string, s: Shown, d: Shown) =>
  (s.ref_id && s.ref_id === d.ref_id) || label(field, s.value).toLowerCase() === label(field, d.value).toLowerCase();

type Img = { id: string; copies_v: number; rotation: number };
type Suggestion = { photo: Img; from: Img; field: string; value: unknown; label: string; current: string | null; score: number; locked: boolean };

/**
 * One suggestion per photo and field: a look-alike photo from another batch shows a value, and this photo shows none,
 * or (when the look-alike's value was confirmed by a person) a different one nobody confirmed. Best score first.
 */
async function suggestions(db: D1Database): Promise<Suggestion[]> {
  const { results: pairs } = await db.prepare(
    `SELECT sp.a, sp.b, sp.score, pa.copies_v AS av, pa.rotation AS ar, pb.copies_v AS bv, pb.rotation AS br
     FROM scene_pairs sp JOIN photos pa ON pa.id = sp.a JOIN photos pb ON pb.id = sp.b
     WHERE ${usable("pa")} AND ${usable("pb")}
     ORDER BY sp.score DESC, sp.a, sp.b LIMIT ${MAX_PAIRS}`,
  ).all<any>();
  if (!pairs.length) return [];
  const img = new Map<string, Img>();
  for (const p of pairs) { img.set(p.a, { id: p.a, copies_v: p.av, rotation: p.ar }); img.set(p.b, { id: p.b, copies_v: p.bv, rotation: p.br }); }
  const [shown, dis] = await Promise.all([
    shownValues(db, [...img.keys()], [...FIELDS]),
    db.prepare("SELECT photo_id, from_id, field FROM scene_dismissed").all<any>(),
  ]);
  const dismissed = new Set(dis.results.map((d) => `${d.photo_id}|${d.from_id}|${d.field}`));
  const best = new Map<string, Suggestion>();
  for (const p of pairs)
    for (const [src, dst] of [[p.a, p.b], [p.b, p.a]])
      for (const field of FIELDS) {
        const s = shown.get(src)?.[field], d = shown.get(dst)?.[field];
        if (!s || d?.locked || (d && (!s.locked || sameValue(field, s, d))) || dismissed.has(`${dst}|${src}|${field}`)) continue;
        const k = `${dst}|${field}`, cur = best.get(k);
        if (cur && (cur.locked || !s.locked)) continue; // pairs come best score first; a confirmed value beats a guess
        best.set(k, { photo: img.get(dst)!, from: img.get(src)!, field, value: s.value, label: label(field, s.value), current: d ? label(field, d.value) : null, score: p.score, locked: s.locked });
      }
  return [...best.values()].sort((x, y) => y.score - x.score);
}

export const sceneApi = new Hono<HEnv>();

sceneApi.get("/scenes", async (c) => {
  const all = await suggestions(c.env.DB);
  return c.json({ suggestions: all.slice(0, MAX_SUGGESTIONS).map(({ locked, ...s }) => s), total: all.length });
});

sceneApi.get("/scenes/count", async (c) => c.json({ count: (await suggestions(c.env.DB)).length }));

async function body(c: any): Promise<{ photo_id: string; from_id: string; field: "place" | "event" } | null> {
  const b: any = await c.req.json().catch(() => null);
  if (!b || Object.keys(b).length !== 3 || !ID_RE.test(b.photo_id) || !ID_RE.test(b.from_id) || !FIELDS.includes(b.field)) return null;
  const [a, z] = [b.photo_id, b.from_id].sort();
  const pair = await c.env.DB.prepare(
    `SELECT 1 AS x FROM scene_pairs sp JOIN photos pa ON pa.id = sp.a JOIN photos pb ON pb.id = sp.b WHERE sp.a = ? AND sp.b = ? AND ${usable("pa")} AND ${usable("pb")}`,
  ).bind(a, z).first();
  return pair ? b : null;
}

sceneApi.post("/scenes/dismiss", async (c) => {
  const b = await body(c);
  if (!b) return c.json({ error: "not a look-alike pair" }, 400);
  await c.env.DB.prepare("INSERT OR IGNORE INTO scene_dismissed (photo_id, from_id, field, created_by, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(b.photo_id, b.from_id, b.field, c.get("email"), Date.now()).run();
  return c.json({ ok: true });
});

/** "Yes": the look-alike's value becomes this person's edit of the photo (the same writes as PATCH /photos/:id/fields). */
sceneApi.post("/scenes/accept", async (c) => {
  const b = await body(c);
  if (!b) return c.json({ error: "not a look-alike pair" }, 400);
  const db = c.env.DB, email = c.get("email"), { field } = b;
  const shown = await shownValues(db, [b.photo_id, b.from_id], [field]);
  const s = shown.get(b.from_id)?.[field];
  if (!s) return c.json({ error: "the other photo has nothing to copy" }, 409);
  if (shown.get(b.photo_id)?.[field]?.locked) return c.json({ error: "a person already set this" }, 409);
  const link = new Linker(db, email, true);
  let value: unknown, ref: string | null = null;
  if (s.ref_id) {
    const rec = await (field === "place" ? getPlace : getEvent)(db, s.ref_id);
    if (!rec) return c.json({ error: `unknown ${field}` }, 409);
    value = field === "place" ? { name: rec.name, city: rec.city, state: rec.state, country: rec.country } : rec.name;
    ref = rec.id;
    link.stmts.push(db.prepare(`UPDATE ${field === "place" ? "places" : "events"} SET status = 'confirmed' WHERE id = ?`).bind(ref));
  } else {
    value = s.value;
    ref = await link.ref(field, value, await whereOf(db, b.photo_id));
  }
  await db.batch([
    db.prepare("UPDATE assertions SET status = 'superseded' WHERE subject_type = 'photo' AND subject_id = ? AND field = ? AND source = 'user' AND status != 'superseded'")
      .bind(b.photo_id, field),
    dropPending(db, b.photo_id, field),
    db.prepare(
      `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_by, created_at, ref_id, accepted_by, accepted_at)
       VALUES ('photo', ?1, ?2, ?3, 'user', NULL, ?4, 'accepted', 1, ?5, ?6, ?7, ?5, ?6)`,
    ).bind(b.photo_id, field, JSON.stringify(value), JSON.stringify(["looks like the same spot as another photo"]), email, Date.now(), ref),
    ...link.stmts,
    ...logEdits(db, email, field, [b.photo_id]),
  ]);
  return c.json({ ok: true });
});
