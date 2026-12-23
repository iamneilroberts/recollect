// Slice MR: scans uploaded from a member's own computer (browser, or the folder uploader with an upload key).
// The Worker stores each file at incoming/{id}.{ext} and queues an 'ingest_upload' job; the homelab pulls the
// file, runs the normal pipeline on it, and posts the photo id back. Then the staging object is deleted.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { sha256Hex } from "./priors";
import { newToken } from "./shares";
import { NO_BATCH, stationKeyRow, stationKeyUsed } from "./stations";
import { newId } from "./ulid";
import { unseenIds } from "./visibility";

/** Per-file cap. A Worker request body is limited to 100 MB (Free and Pro plans), and the homelab later puts the
 * original back through the Worker in one request, so one file must fit in one request. */
export const MAX_UPLOAD = 95_000_000;
/** Files one upload key may send in 24 hours. */
export const KEY_DAILY_CAP = 500;
// heic: phone photos sent by the Windows scan station (the homelab decodes them, as for its folder import)
const EXTS: Record<string, "jpg" | "png" | "tif" | "heic"> = { jpg: "jpg", jpeg: "jpg", png: "png", tif: "tif", tiff: "tif", heic: "heic", heif: "heic" };
const TYPES = { jpg: "image/jpeg", png: "image/png", tif: "image/tiff", heic: "image/heic" };
const HEIF_BRANDS = ["heic", "heix", "mif1", "msf1", "hevc"];
const ID_RE = /^[0-9A-Z]{26}$/;

type Upload = { id: string; batch_id: string; name: string; ext: "jpg" | "png" | "tif" | "heic"; bytes: number; modified_at: number | null; source: string | null; quad: string | null };

/** The print's corners found by the phone capture page (#22): 8 numbers from 0 to 1, or null. Undefined when bad. */
export function parseQuad(q: string | undefined): number[] | null | undefined {
  if (!q) return null;
  const v = q.split(",").map(Number);
  return v.length === 8 && v.every((x) => Number.isFinite(x) && x >= 0 && x <= 1) ? v.map((x) => Math.round(x * 1e4) / 1e4) : undefined;
}
export const stagingKey = (u: { id: string; ext: string }) => `incoming/${u.id}.${u.ext}`;

/** The format the first bytes show, or null. */
function sniff(b: Uint8Array): string | null {
  const at = (...xs: number[]) => xs.every((x, i) => b[i] === x);
  if (at(0xff, 0xd8, 0xff)) return "jpg";
  if (at(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  // HEIF: an 'ftyp' box at offset 4, then the brand
  const box = String.fromCharCode(...b.slice(4, 12));
  if (box.startsWith("ftyp") && HEIF_BRANDS.includes(box.slice(4))) return "heic";
  if (at(0x49, 0x49, 0x2a, 0x00) || at(0x4d, 0x4d, 0x00, 0x2a) || at(0x49, 0x49, 0x2b, 0x00) || at(0x4d, 0x4d, 0x00, 0x2b)) return "tif";
  return null;
}

const ingestJob = (db: D1Database, jobId: string, uploadId: string, now: number) =>
  db.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'ingest_upload', 'queued', ?, ?, ?)")
    .bind(jobId, JSON.stringify({ upload_id: uploadId }), now, now);

/** Streams one file from the request body into R2 and queues it. Query: name (the file name), modified (ms, optional);
 * from the browser also source=phone and quad (the phone capture page, #22). */
async function receive(c: any, batchId: string, email: string, keyId: string | null) {
  const phone = !keyId && c.req.query("source") === "phone";
  const quad = phone ? parseQuad(c.req.query("quad")) : null;
  if (quad === undefined) return c.json({ error: "quad must be 8 numbers from 0 to 1" }, 400);
  const name = (c.req.query("name") ?? "").trim();
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? EXTS[name.slice(dot + 1).toLowerCase()] : undefined;
  if (!ext || name.length > 255) return c.json({ error: "only JPEG, PNG, TIFF and HEIC files can be uploaded" }, 415);
  const mod = Number(c.req.query("modified"));
  const modified = Number.isInteger(mod) && mod > 0 ? mod : null;
  const len = Number(c.req.header("Content-Length"));
  if (!Number.isInteger(len) || len <= 0 || !c.req.raw.body) return c.json({ error: "Content-Length required" }, 411);
  if (len > MAX_UPLOAD) return c.json({ error: "this file is too big (the limit is 95 MB)" }, 413);

  const id = newId();
  const key = stagingKey({ id, ext });
  const { readable, writable } = new FixedLengthStream(len);
  const pipe = c.req.raw.body.pipeTo(writable);
  try {
    await c.env.BUCKET.put(key, readable, { httpMetadata: { contentType: TYPES[ext] } });
    await pipe;
  } catch {
    return c.json({ error: "the upload did not finish" }, 422);
  }
  const head = await c.env.BUCKET.get(key, { range: { offset: 0, length: 12 } });
  const kind = head ? sniff(new Uint8Array(await head.arrayBuffer())) : null;
  if (kind !== ext) {
    await c.env.BUCKET.delete(key);
    return c.json({ error: "this file is not a JPEG, PNG, TIFF or HEIC image" }, 415);
  }
  const now = Date.now();
  const jobId = newId();
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO uploads (id, batch_id, name, ext, bytes, modified_at, status, job_id, created_by, via, key_id, source, quad, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, batchId, name, ext, len, modified, jobId, email, keyId ? "key" : "browser", keyId, phone ? "phone" : null, quad ? JSON.stringify(quad) : null, now, now),
    ingestJob(c.env.DB, jobId, id, now),
  ]);
  return c.json({ id, state: "queued" });
}

/** A batch that can take uploads: it exists and is not the built-in 'unsorted'. */
const uploadable = (db: D1Database, id: string) =>
  id === "unsorted" ? Promise.resolve(null) : db.prepare("SELECT id, title FROM batches WHERE id = ?").bind(id).first<{ id: string; title: string }>();

// ---- browser (/api) ----

export const uploadsApi = new Hono<HEnv>();

uploadsApi.put("/batches/:id/uploads", async (c) => {
  const batch = await uploadable(c.env.DB, c.req.param("id"));
  if (!batch) return c.json({ error: "choose a batch first" }, 404);
  return receive(c, batch.id, c.get("email"), null);
});

/** The uploads of a batch, newest first, with where each one is: queued, processing, done or failed. */
uploadsApi.get("/batches/:id/uploads", async (c) => {
  const id = c.req.param("id");
  const { results } = await c.env.DB.prepare(
    `SELECT u.id, u.name, u.bytes, u.status, u.photo_id, u.duplicate, u.created_by, u.created_at, j.status AS job_status, j.error
     FROM uploads u LEFT JOIN jobs j ON j.id = u.job_id
     WHERE u.batch_id = ? ORDER BY u.created_at DESC, u.id DESC LIMIT 500`,
  ).bind(id).all<any>();
  // an upload whose photo is hidden from this user is left out, as if it never was (#17)
  const unseen = await unseenIds(c.env.DB, results.map((r) => r.photo_id).filter(Boolean), c.get("email"), c.get("role"));
  return c.json({
    uploads: results.filter((r) => !unseen.has(r.photo_id)).map((r) => ({
      id: r.id, name: r.name, bytes: r.bytes, photo_id: r.photo_id, created_by: r.created_by, created_at: r.created_at,
      state: r.status === "ingested" ? "done" : r.status === "failed" ? "failed" : r.job_status === "running" ? "processing" : "queued",
      // the same scan was already in the vault (in another batch), so no new photo was made
      duplicate: r.status === "ingested" && !!r.duplicate,
      error: r.status === "failed" ? r.error : null,
    })),
  });
});

/** Counts across all batches, for an "Upload scans" button that shows progress. */
uploadsApi.get("/uploads/status", async (c) => {
  const r = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(u.status = 'received' AND j.status = 'queued'), 0) AS queued,
            COALESCE(SUM(u.status = 'received' AND j.status = 'running'), 0) AS processing,
            COALESCE(SUM(u.status = 'failed'), 0) AS failed
     FROM uploads u LEFT JOIN jobs j ON j.id = u.job_id WHERE u.status IN ('received', 'failed')`,
  ).first<{ queued: number; processing: number; failed: number }>();
  return c.json(r);
});

/** Queue a failed upload again (its file is still in R2). */
uploadsApi.post("/uploads/:id/retry", async (c) => {
  const id = c.req.param("id");
  if (!ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  const u = await c.env.DB.prepare("SELECT id, ext, status FROM uploads WHERE id = ?").bind(id).first<{ id: string; ext: string; status: string }>();
  if (!u) return c.json({ error: "not found" }, 404);
  if (u.status !== "failed") return c.json({ error: "only a failed upload can be tried again" }, 409);
  if (!(await c.env.BUCKET.head(stagingKey(u)))) return c.json({ error: "the uploaded file is gone; upload it again" }, 410);
  const now = Date.now();
  const jobId = newId();
  // the job is inserted only while the upload is still failed, so two clicks queue it once
  const [ins] = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
       SELECT ?, 'ingest_upload', 'queued', ?, ?, ? WHERE EXISTS (SELECT 1 FROM uploads WHERE id = ? AND status = 'failed')`,
    ).bind(jobId, JSON.stringify({ upload_id: id }), now, now, id),
    c.env.DB.prepare("UPDATE uploads SET status = 'received', job_id = ?, updated_at = ? WHERE id = ? AND status = 'failed'").bind(jobId, now, id),
  ]);
  return ins.meta.changes ? c.json({ id, state: "queued" }) : c.json({ error: "only a failed upload can be tried again" }, 409);
});

// ---- upload keys for the folder uploader (issue 24) ----

uploadsApi.get("/upload-keys", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT k.id, k.label, k.batch_id, b.title AS batch_title, k.created_at, k.last_used_at FROM upload_keys k
     LEFT JOIN batches b ON b.id = k.batch_id WHERE k.email = ? AND k.revoked_at IS NULL ORDER BY k.created_at DESC`,
  ).bind(c.get("email")).all();
  return c.json({ keys: results });
});

uploadsApi.post("/upload-keys", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const label = typeof b?.label === "string" ? b.label.trim() : "";
  if (!label || label.length > 100 || typeof b.batch_id !== "string") return c.json({ error: "invalid body" }, 400);
  const batch = await uploadable(c.env.DB, b.batch_id);
  if (!batch) return c.json({ error: "choose a batch first" }, 400);
  const key = "rk_" + newToken();
  const id = newId();
  await c.env.DB.prepare("INSERT INTO upload_keys (id, token_hash, email, batch_id, label, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, await sha256Hex(key), c.get("email"), batch.id, label, Date.now()).run();
  // the key is shown this once; only its hash is kept
  return c.json({ id, key, label, batch_id: batch.id, batch_title: batch.title });
});

/** Turn a key off. Your own keys; an admin can turn off anyone's. */
uploadsApi.delete("/upload-keys/:id", async (c) => {
  const r = await c.env.DB.prepare("UPDATE upload_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND (email = ? OR ? = 'admin')")
    .bind(Date.now(), c.req.param("id"), c.get("email"), c.get("role")).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
});

// ---- the folder uploader (/u): an upload key, not Access, is the credential ----

// a scan station key (rs_, stations.ts) sends into whichever batch its member scans into; that may be none (null)
type KeyVars = { Bindings: HEnv["Bindings"]; Variables: { key: { id: string; email: string; batch_id: string | null; title: string | null; station?: boolean } } };
export const keyUploads = new Hono<KeyVars>();

keyUploads.use("*", async (c, next) => {
  const key = /^Bearer (r[ks]_[A-Za-z0-9_-]{10,100})$/.exec(c.req.header("Authorization") ?? "")?.[1];
  // the key's owner must still be a member and its batch must still exist
  const row = key?.startsWith("rs_")
    ? await stationKeyRow(c.env.DB, key).then((r) => r && { ...r, station: true })
    : key
    ? await c.env.DB.prepare(
        `SELECT k.id, k.email, k.batch_id, b.title FROM upload_keys k JOIN users u ON u.email = k.email JOIN batches b ON b.id = k.batch_id
         WHERE k.token_hash = ? AND k.revoked_at IS NULL`,
      ).bind(await sha256Hex(key)).first<KeyVars["Variables"]["key"]>()
    : null;
  if (!row) return c.json({ error: "this upload key does not work (it may have been turned off)" }, 401);
  c.set("key", row);
  await next();
});

keyUploads.get("/check", (c) => c.json({ batch_title: c.get("key").title }));

keyUploads.put("/upload", async (c) => {
  const k = c.get("key");
  if (!k.batch_id) return c.json({ error: NO_BATCH }, 409);
  // checked before the body is read
  const used = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM uploads WHERE key_id = ? AND created_at > ?")
    .bind(k.id, Date.now() - 86_400_000).first<{ n: number }>();
  if ((used?.n ?? 0) >= KEY_DAILY_CAP)
    return c.json({ error: `this key has sent ${KEY_DAILY_CAP} files today, the most it can; try again tomorrow` }, 429);
  const res = await receive(c, k.batch_id, k.email, k.id);
  if (res.status === 200)
    await (k.station ? stationKeyUsed(c.env.DB, k.id) : c.env.DB.prepare("UPDATE upload_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), k.id).run());
  return res;
});

// ---- homelab (/agent) ----

export const uploadsAgent = new Hono<HEnv>();

const loadUpload = (db: D1Database, id: string) =>
  ID_RE.test(id)
    ? db.prepare("SELECT id, batch_id, name, ext, bytes, modified_at, source, quad FROM uploads WHERE id = ?").bind(id).first<Upload>()
    : Promise.resolve(null);

uploadsAgent.get("/uploads/:id", async (c) => {
  const u = await loadUpload(c.env.DB, c.req.param("id"));
  if (!u) return c.json({ error: "not found" }, 404);
  // what the batch holds decides how the homelab makes the copies (#5, #6)
  const b = await c.env.DB.prepare("SELECT media FROM batches WHERE id = ?").bind(u.batch_id).first<{ media: string }>();
  return c.json({ ...u, quad: u.quad ? JSON.parse(u.quad) : null, media: b?.media ?? "print" });
});

uploadsAgent.get("/uploads/:id/file", async (c) => {
  const u = await loadUpload(c.env.DB, c.req.param("id"));
  const obj = u && (await c.env.BUCKET.get(stagingKey(u)));
  if (!obj) return c.json({ error: "not found" }, 404);
  return new Response(obj.body, { headers: { "Content-Type": TYPES[u!.ext], "Content-Length": String(obj.size) } });
});

// ---- ingest_upload job results (called from jobs.ts) ----

/** Null if the result names a ready photo, else why not. */
export async function checkIngestResult(db: D1Database, result: unknown): Promise<string | null> {
  const pid = (result as any)?.photo_id;
  if (typeof pid !== "string" || !ID_RE.test(pid)) return "photo_id missing";
  const p = await db.prepare("SELECT status FROM photos WHERE id = ?").bind(pid).first<{ status: string }>();
  return p?.status === "ready" ? null : "photo is not ready";
}

/** Run with the photo INSERT: this upload made that photo. */
export const madeByUpload = (db: D1Database, uploadId: string, photoId: string) =>
  db.prepare("UPDATE uploads SET photo_id = ? WHERE id = ?").bind(photoId, uploadId);

/** Run in the same D1 batch after the job is finished: applies only if that finish made this upload's job done.
 * A photo this upload did not make was already in the vault, so the upload is a duplicate. */
export const ingestedStatement = (db: D1Database, uploadId: string, jobId: string, photoId: string) =>
  db.prepare(
    `UPDATE uploads SET status = 'ingested', duplicate = (photo_id IS NULL OR photo_id != ?1), photo_id = ?1, updated_at = ?2
     WHERE id = ?3 AND job_id = ?4 AND EXISTS (SELECT 1 FROM jobs WHERE id = ?4 AND status = 'done')`,
  ).bind(photoId, Date.now(), uploadId, jobId);

/** After the ingest is recorded: drop the staging copy (the original is now in originals/). */
export async function dropStaging(db: D1Database, bucket: R2Bucket, uploadId: string) {
  const u = await loadUpload(db, uploadId);
  if (u) await bucket.delete(stagingKey(u));
}

export const markUploadFailed = (db: D1Database, uploadId: string) =>
  db.prepare("UPDATE uploads SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'received'").bind(Date.now(), uploadId).run();
