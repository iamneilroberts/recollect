// Restoration (#7) and #34's "reset / re-enhance": a person picks fixes, the homelab makes new copies from the original
// (job kind 'restore'), the app shows a before/after, and the copies become the gallery copies only when the person
// keeps them. Undo puts the plain enhanced copies back. Originals are never written. No AI service sees the images.
// Also the viewable copy of a TIFF original (job kind 'view_copy') for the in-app Original view (index.ts).
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { badColours, colourStatements } from "./colours";
import { audit, checkEgress } from "./egress";
import { canSee, frontFlags } from "./privacy";
import { newId } from "./ulid";

const ID_RE = /^[0-9A-Z]{26}$/;
export const FIXES = ["dust", "fade", "colorize", "upscale"];
const BASES = ["enhanced", "plain"];
// the Adjust sliders, each a whole number from -100 to 100 (0 = untouched); the math is web/src/adjust.ts and
// recollectd/adjust.py, applied on the homelab to the full-size copy made from the original
export const SLIDERS = ["brightness", "contrast", "warmth", "saturation", "shadows", "highlights"];
const PARTS: Record<string, [string, string]> = { full: ["full.jpg", "image/jpeg"], web: ["web.webp", "image/webp"], thumb: ["thumb.webp", "image/webp"] };
const MAX_SETTINGS = 4096;
const KEEP_STALE_MS = 60_000;
const partKey = (rid: string, part: string) => `restore/${rid}/${PARTS[part][0]}`;
const plainKey = (kind: string, id: string) => `plain/${kind}/${id}.webp`;

type Row = {
  id: string; photo_id: string; request: string; status: string; settings: string | null; width: number | null;
  height: number | null; job_id: string; created_by: string; created_at: number; error?: string | null;
};

const view = (r: Row) => ({
  id: r.id, status: r.status, request: JSON.parse(r.request), settings: r.settings ? JSON.parse(r.settings) : null,
  width: r.width, height: r.height, created_by: r.created_by, created_at: r.created_at,
  error: r.status === "failed" ? (r.error ?? "it did not work") : null,
});

/** Main colours (#31) kept in the result of restoration rid's job: `colours` of its web copy, named by the homelab;
 *  `plain_colours` of the plain copy, saved at Keep for an Undo. null when the result has none. */
async function jobColours(db: D1Database, rid: string, key: "colours" | "plain_colours") {
  const v = await db.prepare(`SELECT json_extract(j.result, '$.${key}') AS c FROM restorations r JOIN jobs j ON j.id = r.job_id WHERE r.id = ?`)
    .bind(rid).first<string | null>("c");
  return v ? (JSON.parse(v) as { name: string; share: number }[]) : null;
}

const dropCopies = (bucket: R2Bucket, rids: string[]) =>
  rids.length ? bucket.delete(rids.flatMap((rid) => Object.keys(PARTS).map((p) => partKey(rid, p)))) : Promise.resolve();

async function copy(bucket: R2Bucket, from: string, to: string) {
  const obj = await bucket.get(from);
  if (!obj) return false;
  await bucket.put(to, await obj.arrayBuffer(), { httpMetadata: { contentType: "image/webp" } });
  return true;
}

/** Streams a request body with a Content-Length to R2. */
async function putBody(c: any, key: string, contentType: string) {
  const len = Number(c.req.header("Content-Length"));
  if (!Number.isInteger(len) || len <= 0 || !c.req.raw.body) return false;
  const { readable, writable } = new FixedLengthStream(len);
  const pipe = c.req.raw.body.pipeTo(writable);
  await c.env.BUCKET.put(key, readable, { httpMetadata: { contentType } });
  await pipe;
  return true;
}

// ---- browser (/api); photoGuard already answers 404 for a photo this user may not see ----

export const restoreApi = new Hono<HEnv>();

/** A phone capture (#22) is straightened from its corners like its gallery copies, so face boxes still fit: {capture} for a job payload. */
export async function captureOf(db: D1Database, photoId: string) {
  const cap = await db.prepare("SELECT quad FROM uploads WHERE photo_id = ? AND source = 'phone' LIMIT 1").bind(photoId).first<{ quad: string | null }>();
  return cap ? { capture: { source: "phone", quad: cap.quad ? JSON.parse(cap.quad) : null } } : {};
}

const photoRow = (db: D1Database, id: string) =>
  db.prepare("SELECT id, ext, enhance, restoration_id FROM photos WHERE id = ? AND status = 'ready'")
    .bind(id).first<{ id: string; ext: string; enhance: string | null; restoration_id: string | null }>();
const isBw = (enhance: string | null) => (enhance ? JSON.parse(enhance).bw === true : null);

restoreApi.get("/photos/:id/restore", async (c) => {
  const p = ID_RE.test(c.req.param("id")) ? await photoRow(c.env.DB, c.req.param("id")) : null;
  if (!p) return c.json({ error: "not found" }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT r.*, j.error FROM restorations r LEFT JOIN jobs j ON j.id = r.job_id
     WHERE r.photo_id = ? AND r.status <> 'dropped' ORDER BY r.created_at DESC, r.id DESC`,
  ).bind(p.id).all<Row>();
  const kept = results.find((r) => r.id === p.restoration_id);
  const candidate = results.find((r) => r.status !== "kept");
  return c.json({ kept: kept ? view(kept) : null, candidate: candidate ? view(candidate) : null, bw: isBw(p.enhance), fixes: FIXES });
});

restoreApi.post("/photos/:id/restore", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const fixes = b?.fixes, base = b?.base ?? "enhanced", adj = b?.adjust ?? {};
  if (!Array.isArray(fixes) || !fixes.every((f) => FIXES.includes(f)) || new Set(fixes).size !== fixes.length || !BASES.includes(base))
    return c.json({ error: `fixes must be some of ${FIXES.join(", ")}; base enhanced or plain` }, 400);
  if (typeof adj !== "object" || adj === null || Array.isArray(adj)
    || !Object.entries(adj).every(([k, v]) => SLIDERS.includes(k) && Number.isInteger(v) && Math.abs(v as number) <= 100))
    return c.json({ error: `adjust must hold some of ${SLIDERS.join(", ")}, each a whole number from -100 to 100` }, 400);
  const adjust = Object.fromEntries(SLIDERS.filter((k) => adj[k]).map((k) => [k, adj[k]]));
  const db = c.env.DB;
  const p = ID_RE.test(c.req.param("id")) ? await photoRow(db, c.req.param("id")) : null;
  if (!p) return c.json({ error: "not found" }, 404);
  if (fixes.includes("colorize") && isBw(p.enhance) !== true)
    return c.json({ error: "Colors can only be added to a black-and-white photo." }, 400);
  const { results: old } = await db.prepare("SELECT id FROM restorations WHERE photo_id = ? AND status IN ('working','ready','failed')")
    .bind(p.id).all<{ id: string }>();
  const now = Date.now(), rid = newId(now), jid = newId(now);
  const request = { fixes: FIXES.filter((f) => fixes.includes(f)), base, ...(Object.keys(adjust).length ? { adjust } : {}) };
  const capture = await captureOf(db, p.id);
  await db.batch([
    db.prepare("UPDATE restorations SET status = 'dropped', updated_at = ? WHERE photo_id = ? AND status IN ('working','ready','failed')").bind(now, p.id),
    db.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'restore', 'queued', ?, ?, ?)")
      .bind(jid, JSON.stringify({ restoration_id: rid, photo_id: p.id, ext: p.ext, ...request, ...capture }), now, now),
    db.prepare("INSERT INTO restorations (id, photo_id, request, status, job_id, created_by, created_at, updated_at) VALUES (?, ?, ?, 'working', ?, ?, ?, ?)")
      .bind(rid, p.id, JSON.stringify(request), jid, c.get("email"), now, now),
    audit(db, c.get("email"), "restore_request", "photo", p.id, request),
  ]);
  await dropCopies(c.env.BUCKET, old.map((r) => r.id));
  const row = await db.prepare("SELECT * FROM restorations WHERE id = ?").bind(rid).first<Row>();
  return c.json({ restoration: view(row!) });
});

restoreApi.post("/photos/:id/restore/:rid/keep", async (c) => {
  const db = c.env.DB, bucket = c.env.BUCKET;
  const id = c.req.param("id"), rid = c.req.param("rid");
  if (!ID_RE.test(id) || !ID_RE.test(rid)) return c.json({ error: "not found" }, 404);
  // claim first, so two Keeps (or a Keep and a retry) never both copy: only one is 'keeping' per photo at a time.
  // A claim older than KEEP_STALE_MS (a crashed Keep) can be taken over.
  const now = Date.now();
  const claim = await db.prepare(
    `UPDATE restorations SET status = 'keeping', updated_at = ?1 WHERE id = ?2 AND photo_id = ?3
       AND (status = 'ready' OR (status = 'keeping' AND updated_at < ?4))
       AND NOT EXISTS (SELECT 1 FROM restorations o WHERE o.photo_id = ?3 AND o.id <> ?2 AND o.status = 'keeping' AND o.updated_at >= ?4)`,
  ).bind(now, rid, id, now - KEEP_STALE_MS).run();
  if (!claim.meta.changes) {
    const r = await db.prepare("SELECT status FROM restorations WHERE id = ? AND photo_id = ?").bind(rid, id).first<{ status: string }>();
    return r ? c.json({ error: "This restoration is not ready to keep." }, 409) : c.json({ error: "not found" }, 404);
  }
  const p = (await photoRow(db, id))!;
  const unclaim = async (error: string) => {
    await db.prepare("UPDATE restorations SET status = 'ready' WHERE id = ? AND status = 'keeping'").bind(rid).run();
    return c.json({ error }, 409);
  };
  // the plain enhanced copies are saved once, while no restoration is kept, before the first one replaces them
  if (!p.restoration_id && !(await bucket.head(plainKey("web", p.id))))
    if (!(await copy(bucket, `thumb/${p.id}.webp`, plainKey("thumb", p.id))) || !(await copy(bucket, `web/${p.id}.webp`, plainKey("web", p.id))))
      return unclaim("this photo's copies are missing");
  if (!(await copy(bucket, partKey(rid, "web"), `web/${p.id}.webp`)) || !(await copy(bucket, partKey(rid, "thumb"), `thumb/${p.id}.webp`)))
    return unclaim("the restored copies are missing; try again");
  const colours = await jobColours(db, rid, "colours");
  const [kept] = await db.batch([
    // the plain copy's main colours, for an Undo (#31): the ones shown now, or those saved with the restoration kept
    // before (null when it was kept before #31: not known)
    db.prepare(
      `UPDATE jobs SET result = json_set(COALESCE(result, '{}'), '$.plain_colours', json(CASE WHEN ?2 IS NULL
         THEN (SELECT json_group_array(json_object('name', name, 'share', share)) FROM photo_colours WHERE photo_id = ?3)
         ELSE (SELECT json_extract(j.result, '$.plain_colours') FROM restorations r JOIN jobs j ON j.id = r.job_id WHERE r.id = ?2) END))
       WHERE id = (SELECT job_id FROM restorations WHERE id = ?1)`,
    ).bind(rid, p.restoration_id, p.id),
    db.prepare("UPDATE restorations SET status = 'kept', updated_at = ? WHERE id = ? AND status = 'keeping'").bind(Date.now(), rid),
    db.prepare("UPDATE photos SET restoration_id = ?1, copies_v = copies_v + 1, edit_key = NULL, edit_want = NULL WHERE id = ?2 AND EXISTS (SELECT 1 FROM restorations WHERE id = ?1 AND status = 'kept')").bind(rid, p.id),
    // the restored copy's colours (none named: the colour backfill names them)
    ...colourStatements(db, p.id, colours ?? [], ["restoration_id = ?", rid]),
    db.prepare("UPDATE restorations SET status = 'dropped', updated_at = ? WHERE id = ? AND id <> ?").bind(Date.now(), p.restoration_id, rid),
    audit(db, c.get("email"), "restore_keep", "photo", p.id, { restoration_id: rid }),
  ]);
  if (!kept.meta.changes) return c.json({ error: "This restoration is not ready to keep." }, 409);
  if (p.restoration_id && p.restoration_id !== rid) await dropCopies(bucket, [p.restoration_id]);
  return c.json({ ok: true });
});

restoreApi.post("/photos/:id/restore/undo", async (c) => {
  const db = c.env.DB, bucket = c.env.BUCKET;
  const p = ID_RE.test(c.req.param("id")) ? await photoRow(db, c.req.param("id")) : null;
  if (!p) return c.json({ error: "not found" }, 404);
  if (!p.restoration_id) return c.json({ error: "This photo already shows its plain copy." }, 409);
  if (!(await copy(bucket, plainKey("web", p.id), `web/${p.id}.webp`)) || !(await copy(bucket, plainKey("thumb", p.id), `thumb/${p.id}.webp`)))
    return c.json({ error: "the plain copies are missing" }, 409);
  const now = Date.now();
  const plain = await jobColours(db, p.restoration_id, "plain_colours"); // none known: the colour backfill names them
  const [undone] = await db.batch([
    db.prepare("UPDATE photos SET restoration_id = NULL, copies_v = copies_v + 1, edit_key = NULL, edit_want = NULL WHERE id = ? AND restoration_id = ?").bind(p.id, p.restoration_id),
    ...colourStatements(db, p.id, plain ?? [], ["restoration_id IS NULL"]),
    db.prepare("UPDATE restorations SET status = 'dropped', updated_at = ?1 WHERE id = ?2 AND status = 'kept' AND NOT EXISTS (SELECT 1 FROM photos WHERE restoration_id = ?2)")
      .bind(now, p.restoration_id),
    audit(db, c.get("email"), "restore_undo", "photo", p.id, { restoration_id: p.restoration_id }),
  ]);
  if (!undone.meta.changes) return c.json({ error: "The photo changed meanwhile; reload and try again." }, 409);
  await bucket.delete([plainKey("web", p.id), plainKey("thumb", p.id)]);
  await dropCopies(bucket, [p.restoration_id]);
  return c.json({ ok: true });
});

restoreApi.post("/photos/:id/restore/:rid/discard", async (c) => {
  const r = await c.env.DB.prepare(
    "UPDATE restorations SET status = 'dropped', updated_at = ? WHERE id = ? AND photo_id = ? AND status IN ('working','ready','failed')",
  ).bind(Date.now(), c.req.param("rid"), c.req.param("id")).run();
  if (!r.meta.changes) return c.json({ error: "not found" }, 404);
  await dropCopies(c.env.BUCKET, [c.req.param("rid")]);
  return c.json({ ok: true });
});

// ---- images (/img): the before and after of the compare, and the full-size restored copy as a download ----

export const restoreImg = new Hono<HEnv>();

restoreImg.get("/restore/:rid/:which", async (c) => {
  const { rid, which } = c.req.param();
  if (!ID_RE.test(rid) || !["before", "after", "full"].includes(which)) return c.notFound();
  const db = c.env.DB;
  const r = await db.prepare(
    "SELECT r.photo_id, r.status, p.back_of FROM restorations r JOIN photos p ON p.id = r.photo_id WHERE r.id = ? AND p.status = 'ready'",
  ).bind(rid).first<{ photo_id: string; status: string; back_of: string | null }>();
  const flags = r && (await frontFlags(db, r.photo_id));
  if (!r || !flags || !canSee(flags, c.get("email"), c.get("role"))) return c.notFound();
  if (which !== "before" && !["ready", "kept"].includes(r.status)) return c.notFound();
  if (which === "full") {
    // a download leaves the vault: the same check as an original download ("never" and per-photo deny block it)
    const front = r.back_of ?? r.photo_id;
    const state = (await checkEgress(db, [front], "download", { requested_by: c.get("email") })).get(front);
    if (state !== "allowed")
      return c.json({ error: state === "blocked" ? "someone in this photo does not allow it to leave" : "waiting for someone in this photo to allow it", state }, 403);
  }
  const obj = which === "before"
    ? (await c.env.BUCKET.get(plainKey("web", r.photo_id))) ?? (await c.env.BUCKET.get(`web/${r.photo_id}.webp`))
    : await c.env.BUCKET.get(partKey(rid, which === "after" ? "web" : "full"));
  if (!obj) return c.notFound();
  if (which === "full") await audit(db, c.get("email"), "download_restored", "photo", r.photo_id, { restoration_id: rid }).run();
  return new Response(obj.body, {
    headers: {
      "Content-Type": which === "full" ? "image/jpeg" : "image/webp",
      "Content-Length": String(obj.size),
      "Cache-Control": which === "full" ? "private, no-store" : which === "after" ? "private, max-age=31536000, immutable" : "private, no-cache",
    },
  });
});

// ---- agent (/agent) ----

export const restoreAgent = new Hono<HEnv>();

restoreAgent.put("/restorations/:rid/:part", async (c) => {
  const { rid, part } = c.req.param();
  if (!ID_RE.test(rid) || !(part in PARTS)) return c.json({ error: "not found" }, 404);
  if ((c.req.header("Content-Type") ?? "").split(";")[0].trim() !== PARTS[part][1]) return c.json({ error: `content type must be ${PARTS[part][1]}` }, 415);
  const r = await c.env.DB.prepare("SELECT status FROM restorations WHERE id = ?").bind(rid).first<{ status: string }>();
  if (!r) return c.json({ error: "not found" }, 404);
  if (r.status !== "working") return c.json({ error: "this restoration was dropped" }, 409);
  return (await putBody(c, partKey(rid, part), PARTS[part][1])) ? c.json({ ok: true }) : c.json({ error: "Content-Length required" }, 411);
});

restoreAgent.put("/photos/:id/view", async (c) => {
  const id = c.req.param("id");
  if ((c.req.header("Content-Type") ?? "").split(";")[0].trim() !== "image/jpeg") return c.json({ error: "content type must be image/jpeg" }, 415);
  const p = ID_RE.test(id) ? await c.env.DB.prepare("SELECT ext FROM photos WHERE id = ? AND status = 'ready'").bind(id).first<{ ext: string }>() : null;
  if (!p || p.ext !== "tif") return c.json({ error: "only a ready TIFF photo gets a viewable copy" }, 404);
  if (!(await putBody(c, `view/${id}.jpg`, "image/jpeg"))) return c.json({ error: "Content-Length required" }, 411);
  await c.env.DB.prepare("UPDATE photos SET view_copy = 1 WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

/** Queues a viewable copy of a TIFF original, unless one is already on the way. */
export const queueViewCopy = (db: D1Database, photoId: string) => {
  const now = Date.now();
  return db.prepare(
    `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
     SELECT ?1, 'view_copy', 'queued', json_object('view_of', ?2, 'ext', 'tif'), ?3, ?3
     WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'view_copy' AND status IN ('queued','running') AND json_extract(payload, '$.view_of') = ?2)`,
  ).bind(newId(now), photoId, now);
};

// ---- job results (jobs.ts) ----

/** null when the result can be applied, else why not. */
export async function checkRestoreResult(env: HEnv["Bindings"], kind: string, pl: any, result: any): Promise<string | null> {
  if (kind === "view_copy") return (await env.BUCKET.head(`view/${pl.view_of}.jpg`)) ? null : "the viewable copy was not uploaded";
  const int = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
  if (!result || typeof result.settings !== "object" || result.settings === null || Array.isArray(result.settings)
    || JSON.stringify(result.settings).length > MAX_SETTINGS || !int(result.width) || !int(result.height) || badColours(result))
    return "expected settings (an object), width, height and optional colours";
  const r = await env.DB.prepare("SELECT status FROM restorations WHERE id = ?").bind(pl.restoration_id).first<{ status: string }>();
  if (r?.status !== "working") return null; // dropped meanwhile: finished, nothing applied (restoreApplied cleans up)
  const heads = await Promise.all(Object.keys(PARTS).map((p) => env.BUCKET.head(partKey(pl.restoration_id, p))));
  return heads.every(Boolean) ? null : "the restored copies were not all uploaded";
}

export const restoreStatements = (db: D1Database, kind: string, pl: any, result: any) =>
  kind === "restore"
    ? [db.prepare("UPDATE restorations SET status = 'ready', settings = ?, width = ?, height = ?, updated_at = ? WHERE id = ? AND status = 'working'")
      .bind(JSON.stringify(result.settings), result.width, result.height, Date.now(), pl.restoration_id)]
    : [];

/** After a restore result: the copies of a restoration dropped while it was being made are deleted. Returns whether it applied. */
export async function restoreApplied(env: HEnv["Bindings"], kind: string, pl: any) {
  if (kind !== "restore") return true;
  const r = await env.DB.prepare("SELECT status FROM restorations WHERE id = ?").bind(pl.restoration_id).first<{ status: string }>();
  if (r?.status === "ready") return true;
  await dropCopies(env.BUCKET, [pl.restoration_id]);
  return false;
}

export const markRestoreFailed = (db: D1Database, rid: string) =>
  db.prepare("UPDATE restorations SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'working'").bind(Date.now(), rid).run();
