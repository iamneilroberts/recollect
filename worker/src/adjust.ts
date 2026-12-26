// Photo edits (migration 0041): Auto-adjust, the sliders and crop, from the photo view's "Adjust photo".
// An edit is parameters, never pixels from a browser: the homelab (job kind 'edit') makes the edited copies from the
// original plus the params, and the Worker serves them through the same routes, flags and egress checks as the plain
// copies (editedKey). Every save and revert adds a photo_edits row; none is ever deleted.
// Who may edit or revert: admins; and, once an admin turns on "Let people in a photo adjust it" (settings key
// adjust_by_people, off at first), a member whose linked person is confirmed in the photo. Such a member's crop must keep
// every confirmed face inside it. Not hidden, sensitive, discarded or back-of photos. Share links and upload keys never reach /api.
import { Hono } from "hono";
import { logActivity } from "./activity";
import type { HEnv } from "./batches";
import { audit, checkEgress } from "./egress";
import { canSee, frontFlags } from "./privacy";
import { fromScanner } from "./recopy";
import { captureOf } from "./restore";
import { newId } from "./ulid";
import { photoMeta } from "./viewing";
import { withXmp } from "./xmp";

const ID_RE = /^[0-9A-Z]{26}$/;
const KEY_RE = /^[0-9a-f]{20}$/;
/** The editor's sliders, each a whole number from -100 to 100; the math is web/src/adjust.ts and recollectd/adjust.py. */
export const EDIT_SLIDERS = ["brightness", "contrast", "saturation", "warmth", "tint", "shadows", "highlights"];
const BASES = ["enhanced", "original"];
const MIN_CROP = 0.02;
export const EDITS_PER_HOUR = 20; // per person per photo, saves and reverts together: each can start a homelab job
const HOUR = 3_600_000;
const REPLACED = "a newer edit replaced it"; // the homelab fails a replaced job with these same words (recollectd/edit.py REPLACED)
const MAX_UPLOAD = 40 * 1024 * 1024;
const SETTING = "adjust_by_people";
const byPeople = async (db: D1Database) => (await db.prepare("SELECT value FROM settings WHERE key = ?").bind(SETTING).first<string>("value")) === "1";
const PARTS: Record<string, [string, string]> = { full: ["full.jpg", "image/jpeg"], web: ["web.webp", "image/webp"], thumb: ["thumb.webp", "image/webp"] };
const partKey = (photoId: string, key: string, part: string) => `edit/${photoId}/${key}/${PARTS[part][0]}`;

/** The R2 key for a photo's web or thumb copy: the edited copy when one is shown, unless `base` (face crops need the plain geometry). */
export const editedKey = (id: string, kind: string, editKey: string | null | undefined, base = false) =>
  editKey && !base && (kind === "web" || kind === "thumb") ? partKey(id, editKey, kind) : `${kind}/${id}.webp`;

export type Params = { adjust?: Record<string, number>; crop?: { x: number; y: number; w: number; h: number } };

/** Clamped, rounded params, or an error for anything that is not slider numbers and a crop box. */
export function cleanParams(p: unknown): { params: Params } | { error: string } {
  const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!obj(p) || Object.keys(p).some((k) => k !== "adjust" && k !== "crop")) return { error: "params must be {adjust, crop}" };
  const out: Params = {};
  if (p.adjust !== undefined) {
    if (!obj(p.adjust) || !Object.entries(p.adjust).every(([k, v]) => EDIT_SLIDERS.includes(k) && num(v)))
      return { error: `adjust must hold some of ${EDIT_SLIDERS.join(", ")}, each a number` };
    const a = Object.fromEntries(EDIT_SLIDERS.map((k) => [k, Math.round(Math.max(-100, Math.min(100, (p.adjust as any)[k] ?? 0)))]).filter(([, v]) => v));
    if (Object.keys(a).length) out.adjust = a;
  }
  if (p.crop !== undefined && p.crop !== null) {
    const c = p.crop as Record<string, unknown>;
    if (!obj(c) || Object.keys(c).length !== 4 || !["x", "y", "w", "h"].every((k) => num(c[k])))
      return { error: "crop must be {x, y, w, h}, fractions of the photo" };
    const r4 = (v: number) => Math.round(v * 10000) / 10000;
    const x = Math.min(Math.max(c.x as number, 0), 1 - MIN_CROP), y = Math.min(Math.max(c.y as number, 0), 1 - MIN_CROP);
    const w = Math.min(Math.max(c.w as number, MIN_CROP), 1 - x), h = Math.min(Math.max(c.h as number, MIN_CROP), 1 - y);
    if (!(x === 0 && y === 0 && w === 1 && h === 1)) out.crop = { x: r4(x), y: r4(y), w: r4(w), h: r4(h) };
  }
  return { params: out };
}

type Photo = { id: string; ext: string; restoration_id: string | null; edit_key: string | null; edit_want: string | null; copies_v: number; media: string | null; source_name: string };
const PHOTO = "id, ext, restoration_id, edit_key, edit_want, copies_v, media, source_name";
type EditRow = { id: string; kind: string; params: string | null; base: string; reverts_to: string | null; created_by: string; created_at: number };

/** Whether this user may edit the photo: 'ok', or why not (404 unknown, 409 a photo that can't be edited, 403 not theirs). */
async function access(db: D1Database, id: string, email: string, role: string): Promise<{ photo: Photo } | { status: 403 | 404 | 409; error: string }> {
  const p = ID_RE.test(id)
    ? await db.prepare(
      `SELECT ${PHOTO}, discarded, back_of, hidden_at, sensitive_at FROM photos WHERE id = ? AND status = 'ready'`,
    ).bind(id).first<Photo & { discarded: number; back_of: string | null; hidden_at: number | null; sensitive_at: number | null }>()
    : null;
  if (!p) return { status: 404, error: "not found" };
  if (p.discarded || p.back_of || p.hidden_at !== null || p.sensitive_at !== null)
    return { status: 409, error: "This photo can't be edited (it is hidden, flagged, set aside or the back of a print)." };
  if (role !== "admin") {
    if (!(await byPeople(db))) return { status: 403, error: "For now only admins can adjust photos." };
    const mine = await db.prepare(
      `SELECT 1 AS ok FROM users u JOIN faces f ON f.person_id = u.person_id WHERE u.email = ? AND f.photo_id = ? AND f.status = 'confirmed' LIMIT 1`,
    ).bind(email, id).first();
    if (!mine) return { status: 403, error: "Only the people in this photo and admins can edit it." };
  }
  return { photo: p };
}

const current = (db: D1Database, photoId: string) =>
  db.prepare("SELECT * FROM photo_edits WHERE photo_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").bind(photoId).first<EditRow>();

/** How stage 0 made the photo's gallery copy (recollectd stage0.gallery_copy): the edit's base is made the same way. */
async function made(db: D1Database, p: Photo) {
  const up = await db.prepare(
    `SELECT (SELECT COALESCE(source, '') FROM uploads WHERE photo_id = ?1 LIMIT 1) AS src,
            (SELECT quad FROM uploads WHERE photo_id = ?1 AND source = 'phone' LIMIT 1) AS quad`,
  ).bind(p.id).first<{ src: string | null; quad: string | null }>();
  return { media: p.media ?? "print", scanner: fromScanner(up?.src ?? null, p.source_name), ...(up?.quad ? { quad: JSON.parse(up.quad) } : {}) };
}

/** The key of the copies an edit needs: everything they are made from (how the gallery copy is made, the base, the
 *  kept restoration when on the enhanced copy, the params), so a change to any of them makes new copies. */
async function renderKey(p: Photo, e: EditRow, how: Awaited<ReturnType<typeof made>>) {
  const src = JSON.stringify({ v: 2, ...how, base: e.base, restoration: e.base === "enhanced" ? p.restoration_id : null, params: JSON.parse(e.params!) });
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(src));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 20);
}

/**
 * Makes the photo show its current edit: the edited copies when they exist (or none, for no edit), else the plain copies
 * while a homelab job makes them. Safe to call any time (the photo view's GET does, so an edit made before a new
 * restoration was kept is made again). Returns the bake state of the current edit.
 */
async function settle(env: HEnv["Bindings"], p: Photo): Promise<"ready" | "baking" | "failed" | null> {
  const db = env.DB;
  const e = await current(db, p.id);
  const how = await made(db, p);
  const key = e?.params ? await renderKey(p, e, how) : null;
  const show = async (k: string | null, want: string | null) => {
    if (p.edit_key === k && p.edit_want === want) return;
    await db.batch([
      db.prepare("UPDATE photos SET edit_key = ?, edit_want = ?, copies_v = copies_v + ? WHERE id = ?").bind(k, want, p.edit_key === k ? 0 : 1, p.id),
      // a queued job for another edit of this photo would make copies nobody shows
      db.prepare(`UPDATE jobs SET status = 'failed', error = ?, updated_at = ? WHERE kind = 'edit' AND status = 'queued'
                  AND json_extract(payload, '$.photo_id') = ? AND json_extract(payload, '$.key') IS NOT ?`).bind(REPLACED, Date.now(), p.id, want),
    ]);
  };
  if (!key) { await show(null, null); return null; }
  if (p.edit_key === key) return "ready";
  const heads = await Promise.all(Object.keys(PARTS).map((part) => env.BUCKET.head(partKey(p.id, key, part))));
  if (heads.every(Boolean)) return (await show(key, key), "ready");
  await show(null, key);
  const job = await db.prepare(
    `SELECT status, updated_at FROM jobs WHERE kind = 'edit' AND json_extract(payload, '$.photo_id') = ? AND json_extract(payload, '$.key') = ?
       AND error IS NOT ? ORDER BY created_at DESC LIMIT 1`,
  ).bind(p.id, key, REPLACED).first<{ status: string; updated_at: number }>();
  if (job?.status === "queued" || job?.status === "running") return "baking";
  if (job?.status === "failed" && job.updated_at > Date.now() - HOUR) return "failed"; // not asked again every time someone looks
  const params: Params = JSON.parse(e!.params!);
  const restore = e!.base === "enhanced" && p.restoration_id
    ? await db.prepare("SELECT request FROM restorations WHERE id = ?").bind(p.restoration_id).first<string>("request")
    : null;
  const now = Date.now();
  await db.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'edit', 'queued', ?, ?, ?)").bind(newId(now), JSON.stringify({
    edit_id: e!.id, photo_id: p.id, ext: p.ext, key, base: e!.base, ...how, ...params,
    ...(restore ? { restore: JSON.parse(restore) } : {}), ...(await captureOf(db, p.id)),
  }), now, now).run();
  return "baking";
}

const view = (r: EditRow & { name?: string }) => ({
  id: r.id, kind: r.kind, params: r.params ? JSON.parse(r.params) : null, base: r.base, reverts_to: r.reverts_to,
  by: r.name ?? r.created_by, created_at: r.created_at,
});

/** Activity (edit events) and audit for a new current edit: 'adjust' and/or 'crop' for a save, 'revert' for a revert. */
function logs(db: D1Database, email: string, photoId: string, row: { id: string; kind: string; params: Params | null }) {
  const words = row.kind === "revert" ? ["revert"] : [...(row.params?.adjust ? ["adjust"] : []), ...(row.params?.crop ? ["crop"] : [])];
  return [...words.map((w) => logActivity(db, email, "edit", photoId, w)), audit(db, email, `photo_${row.kind}`, "photo", photoId, { edit_id: row.id, params: row.params })];
}

// ---- browser (/api); photoGuard already answers 404 for a photo this user may not see ----

export const adjustApi = new Hono<HEnv>();

adjustApi.get("/photos/:id/edits", async (c) => {
  const db = c.env.DB;
  const a = await access(db, c.req.param("id"), c.get("email"), c.get("role"));
  if ("status" in a && a.status === 404) return c.json({ error: "not found" }, 404);
  const p = "photo" in a ? a.photo : await db.prepare(`SELECT ${PHOTO} FROM photos WHERE id = ?`).bind(c.req.param("id")).first<Photo>();
  // only someone who may edit makes the photo catch up (and so maybe queue a homelab job); others see where it is
  const bake = "photo" in a ? await settle(c.env, p!) : p!.edit_key ? "ready" : p!.edit_want ? "baking" : null;
  const fresh = await db.prepare("SELECT copies_v, edit_key FROM photos WHERE id = ?").bind(p!.id).first<{ copies_v: number; edit_key: string | null }>();
  const { results } = await db.prepare(
    `SELECT e.*, COALESCE(pe.display_name, substr(e.created_by, 1, instr(e.created_by, '@') - 1)) AS name FROM photo_edits e
     LEFT JOIN users u ON u.email = e.created_by LEFT JOIN people pe ON pe.id = u.person_id
     WHERE e.photo_id = ? ORDER BY e.created_at DESC, e.id DESC LIMIT 50`,
  ).bind(p!.id).all<EditRow & { name: string }>();
  const cur = results[0]?.params ? view(results[0]) : null;
  return c.json({
    can_edit: "photo" in a, why_not: "error" in a ? a.error : null,
    // the editor warns while cropping: faces confirmed in the photo, which a member's crop must keep
    crop_guard: c.get("role") !== "admin", faces: "photo" in a ? await confirmedFaces(db, p!.id) : [],
    current: cur, bake: cur ? bake : null, copies_v: fresh!.copies_v, edited: !!fresh!.edit_key, history: results.map(view),
  });
});

type Face = { x: number; y: number; w: number; h: number; name: string };
const confirmedFaces = async (db: D1Database, photoId: string) => (await db.prepare(
  `SELECT f.x, f.y, f.w, f.h, pe.display_name AS name FROM faces f JOIN people pe ON pe.id = f.person_id WHERE f.photo_id = ? AND f.status = 'confirmed' ORDER BY f.x`,
).bind(photoId).all<Face>()).results;
const EPS = 0.002; // crops are kept to 4 decimals
/** The confirmed faces a crop (stored coordinates, like the faces) would cut, wholly or partly. */
export const cutFaces = (faces: Face[], c: { x: number; y: number; w: number; h: number }) =>
  faces.filter((f) => f.x < c.x - EPS || f.y < c.y - EPS || f.x + f.w > c.x + c.w + EPS || f.y + f.h > c.y + c.h + EPS);
const and = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

async function save(c: any, row: { kind: "edit" | "revert"; params: Params | null; base: string; reverts_to: string | null }, p: Photo) {
  const db = c.env.DB as D1Database, email = c.get("email") as string;
  // a member may not crop someone out of a photo; admins crop freely
  // the crop in place now (an admin's, say) may stay while a member changes the colors
  const now0 = await current(db, p.id);
  const same = !!row.params?.crop && JSON.stringify(row.params.crop) === JSON.stringify(now0?.params ? JSON.parse(now0.params).crop : null);
  if (row.params?.crop && c.get("role") !== "admin" && !same) {
    const cut = cutFaces(await confirmedFaces(db, p.id), row.params.crop);
    if (cut.length) return c.json({ error: `This crop would cut out ${and([...new Set(cut.map((f) => f.name))])}. Ask an admin if it should.` }, 400);
  }
  const recent = await db.prepare("SELECT COUNT(*) AS n FROM photo_edits WHERE created_by = ? AND photo_id = ? AND created_at > ?")
    .bind(email, p.id, Date.now() - HOUR).first<number>("n");
  if ((recent ?? 0) >= EDITS_PER_HOUR) return c.json({ error: `That's ${EDITS_PER_HOUR} changes to this photo in an hour; try again later.` }, 429);
  const now = Date.now(), id = newId(now);
  await db.batch([
    db.prepare("INSERT INTO photo_edits (id, photo_id, kind, params, base, reverts_to, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, p.id, row.kind, row.params ? JSON.stringify(row.params) : null, row.base, row.reverts_to, email, now),
    ...logs(db, email, p.id, { id, kind: row.kind, params: row.params }),
  ]);
  const bake = await settle(c.env, p);
  return c.json({ id, bake: row.params ? bake : null });
}

adjustApi.post("/photos/:id/edits", async (c) => {
  const a = await access(c.env.DB, c.req.param("id"), c.get("email"), c.get("role"));
  if ("status" in a) return c.json({ error: a.error }, a.status);
  const b: any = await c.req.json().catch(() => null);
  const base = b?.base ?? "enhanced";
  if (!BASES.includes(base)) return c.json({ error: "base must be enhanced or original" }, 400);
  const v = cleanParams(b?.params);
  if ("error" in v) return c.json({ error: v.error }, 400);
  if (!v.params.adjust && !v.params.crop) return c.json({ error: "Nothing to save: use Back to the original to undo every change." }, 400);
  return save(c, { kind: "edit", params: v.params, base, reverts_to: null }, a.photo);
});

/** Body {to: an earlier edit's id, or null for the original}. Adds a row repeating that edit's params; nothing is deleted. */
adjustApi.post("/photos/:id/edits/revert", async (c) => {
  const a = await access(c.env.DB, c.req.param("id"), c.get("email"), c.get("role"));
  if ("status" in a) return c.json({ error: a.error }, a.status);
  const b: any = await c.req.json().catch(() => null);
  if (!b || !(b.to === null || (typeof b.to === "string" && ID_RE.test(b.to)))) return c.json({ error: "to must be an edit id or null" }, 400);
  const to = b.to === null ? null
    : await c.env.DB.prepare("SELECT * FROM photo_edits WHERE id = ? AND photo_id = ?").bind(b.to, a.photo.id).first<EditRow>();
  if (b.to !== null && !to) return c.json({ error: "not found" }, 404);
  return save(c, { kind: "revert", params: to?.params ? JSON.parse(to.params) : null, base: to?.base ?? "enhanced", reverts_to: to?.id ?? null }, a.photo);
});

/** The admin switch "Let people in a photo adjust it". */
adjustApi.get("/adjust-setting", async (c) => c.json({ by_people: await byPeople(c.env.DB) }));
adjustApi.put("/adjust-setting", async (c) => {
  if (c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  const b: any = await c.req.json().catch(() => null);
  if (typeof b?.by_people !== "boolean") return c.json({ error: "by_people must be true or false" }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT (key) DO UPDATE SET value = ?2, updated_by = ?3, updated_at = ?4`).bind(SETTING, b.by_people ? "1" : "0", c.get("email"), Date.now()),
    audit(c.env.DB, c.get("email"), "adjust_setting", "settings", SETTING, { by_people: b.by_people }),
  ]);
  return c.json({ by_people: b.by_people });
});

// ---- images (/img): the edited full-size copy as a download; web and thumb go through /img/:kind/:id (editedKey) ----

export const adjustImg = new Hono<HEnv>();

adjustImg.get("/edit/:id/full", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const flags = await frontFlags(db, id);
  const row = flags && (await db.prepare("SELECT edit_key, back_of FROM photos WHERE id = ? AND status = 'ready'").bind(id).first<{ edit_key: string | null; back_of: string | null }>());
  if (!flags || !row?.edit_key || !canSee(flags, c.get("email"), c.get("role"))) return c.notFound();
  // a download leaves the vault: the same check as an original download ("never" and per-photo deny block it)
  const state = (await checkEgress(db, [row.back_of ?? id], "download", { requested_by: c.get("email") })).get(row.back_of ?? id);
  if (state !== "allowed")
    return c.json({ error: state === "blocked" ? "someone in this photo does not allow it to leave" : "waiting for someone in this photo to allow it", state }, 403);
  // the photo's details embedded like an original download (#8)
  const copy = await withXmp(c.env.BUCKET, partKey(id, row.edit_key, "full"), "jpg", await photoMeta(db, id));
  if (!copy) return c.notFound();
  await audit(db, c.get("email"), "download_edited", "photo", id, { key: row.edit_key }).run();
  return new Response(copy.body, { headers: { "Content-Type": "image/jpeg", "Content-Length": String(copy.size), "Cache-Control": "private, no-store" } });
});

// ---- agent (/agent): the homelab puts the copies it made; only for the edit the photo is waiting on ----

export const adjustAgent = new Hono<HEnv>();

adjustAgent.put("/edits/:id/:key/:part", async (c) => {
  const { id, key, part } = c.req.param();
  if (!ID_RE.test(id) || !KEY_RE.test(key) || !(part in PARTS)) return c.json({ error: "not found" }, 404);
  if ((c.req.header("Content-Type") ?? "").split(";")[0].trim() !== PARTS[part][1]) return c.json({ error: `content type must be ${PARTS[part][1]}` }, 415);
  const want = await c.env.DB.prepare("SELECT edit_want FROM photos WHERE id = ?").bind(id).first<string | null>("edit_want");
  if (want !== key) return c.json({ error: "this edit was replaced" }, 409);
  const len = Number(c.req.header("Content-Length"));
  if (!Number.isInteger(len) || len <= 0 || !c.req.raw.body) return c.json({ error: "Content-Length required" }, 411);
  if (len > MAX_UPLOAD) return c.json({ error: `at most ${MAX_UPLOAD} bytes` }, 413);
  const { readable, writable } = new FixedLengthStream(len);
  const pipe = c.req.raw.body.pipeTo(writable);
  await c.env.BUCKET.put(partKey(id, key, part), readable, { httpMetadata: { contentType: PARTS[part][1] } });
  await pipe;
  return c.json({ ok: true });
});

// ---- job results (jobs.ts) ----

/** null when the result can be applied, else why not. */
export async function checkEditResult(env: HEnv["Bindings"], pl: any, result: any): Promise<string | null> {
  const int = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
  if (!result || !int(result.width) || !int(result.height)) return "expected width and height";
  const want = await env.DB.prepare("SELECT edit_want FROM photos WHERE id = ?").bind(pl.photo_id).first<string | null>("edit_want");
  if (want !== pl.key) return null; // replaced meanwhile: finished, nothing applied
  const heads = await Promise.all(Object.keys(PARTS).map((p) => env.BUCKET.head(partKey(pl.photo_id, pl.key, p))));
  return heads.every(Boolean) ? null : "the edited copies were not all uploaded";
}

/** The edited copies become the gallery's, if the photo still waits for them. */
export const editStatements = (db: D1Database, pl: any) => [
  db.prepare("UPDATE photos SET edit_key = edit_want, copies_v = copies_v + 1 WHERE id = ? AND edit_want = ? AND edit_key IS NOT edit_want").bind(pl.photo_id, pl.key),
];
