import { Hono } from "hono";
import { adminApi } from "./admin";
import { albums } from "./albums";
import { safeEqual, verifyAccessJwt } from "./auth";
import { backupAgent } from "./backup";
import { backfillApi } from "./backfill";
import { batchContextStatements, batches } from "./batches";
import { bulkApi } from "./bulk";
import { audit, checkEgress, egressStates } from "./egress";
import { enrichAgent, enrichApi, enrichDetail } from "./enrich";
import type { Env } from "./env";
import { faceAgent, faceApi, photoYears, queueFaces } from "./faces";
import { feedbackAdmin, feedbackApi } from "./feedback";
import { goalsApi, photoCredits } from "./goals";
import { groupAgent, groupApi } from "./facegroups";
import { helpApi } from "./help";
import { kudosApi } from "./kudos";
import { leaderboardApi } from "./leaderboard";
import { hygieneApi } from "./hygiene";
import { badHash, duplicatesAgent, duplicatesApi } from "./duplicates";
import { badColours, colourStatements, coloursAgent } from "./colours";
import { jobs } from "./jobs";
import { inviteApi, joinAdmin, joinRoute } from "./join";
import { memoriesAgent, memoriesApi } from "./memories";
import { MAX_NOTE, noteStatements } from "./notes";
import { notifyApi, runNotifications } from "./notify";
import { pushApi, runPush } from "./push";
import { activityApi } from "./activity";
import { canSee, frontFlags, photoGuard, privacyApi, privacyOf } from "./privacy";
import { shareCommentsApi } from "./sharecomments";
import { notHidden, unseenIds } from "./visibility";
import { egressApi, sharesApi } from "./shares";
import { exploreApi } from "./explore";
import { yearApi } from "./year";
import { sceneAgent, sceneApi } from "./scenes";
import { search } from "./search";
import { isStarred, starsApi } from "./stars";
import { recordsApi } from "./records";
import { notesAgent, notesApi } from "./remember";
import { publicShares } from "./sharepage";
import { markStale, withListFields } from "./shown";
import { newId } from "./ulid";
import { exportImg, originalResponse, viewingApi } from "./viewing";
import { galleriesApi } from "./galleries";
import { keyUploads, madeByUpload, uploadsAgent, uploadsApi } from "./uploads";
import { stationsApi } from "./stations";
import { homeApi } from "./home";
import { commentsApi } from "./comments";
import { captionStatements, captionsApi } from "./captions";
import { scrollApi } from "./scroll";
import { familyApi } from "./family";
import { petsApi } from "./pets";
import { connectionsApi } from "./connections";
import { lifelinesApi } from "./lifelines";
import { recopyApi } from "./recopy";
import { queueViewCopy, restoreAgent, restoreApi, restoreImg } from "./restore";
import { adjustAgent, adjustApi, adjustImg, editedKey } from "./adjust";
import { badCameraFields, cameraDateStatements, ingestAgent, FRONT_RE, pairStatements } from "./ingest";
import { scannerAgent, scannerApi } from "./scanner";

type Vars = { email: string; role: string };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// heic: iPhone photos brought in by the homelab's folder import (#6) or sent by the Windows scan station
const EXT_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", tif: "image/tiff", heic: "image/heic" };
const ID_RE = /^[0-9A-Z]{26}$/;
const ROTATIONS = [0, 90, 180, 270];
const SHA_RE = /^[0-9a-f]{64}$/;

// ---- auth ----
// /api/*, /img/* and /agent/* each verify the Access JWT. /s/* (public share links) has no middleware: the link
// token is its credential (sharepage.ts), and an Access bypass covers exactly that path. /u/* (the folder
// uploader) likewise: an upload key that can only add scans to one batch is its credential (uploads.ts).

app.use("/api/*", userAuth);
app.use("/img/*", userAuth);
// a hidden photo (#17) is "not found" on every per-photo route for anyone but the one who hid it and admins
app.use("/api/photos/:id", photoGuard);
app.use("/api/photos/:id/*", photoGuard);

async function userAuth(c: any, next: () => Promise<void>) {
  const payload = await verifyAccessJwt(c.req.header("Cf-Access-Jwt-Assertion"), c.env);
  const email = typeof payload?.email === "string" ? payload.email.toLowerCase() : null;
  if (!email) return c.json({ error: "unauthorized" }, 401);
  // The only routes open to someone signed in but not on the family list: asking to join (join.ts). Matched on the exact
  // method and path before the members check, answered there, and never passed on to any other route.
  const join = joinRoute(c.req.method, c.req.path);
  if (join) return join(c, email);
  const user = await c.env.DB.prepare("SELECT role FROM users WHERE email = ?").bind(email).first();
  // signed in through Access but not on the family list: the app shows who they are signed in as (issue: add users in one place)
  if (!user) return c.json({ error: "not_a_member", email }, 403);
  c.set("email", email);
  c.set("role", user.role as string);
  await next();
}

app.use("/agent/*", async (c, next) => {
  const payload = await verifyAccessJwt(c.req.header("Cf-Access-Jwt-Assertion"), c.env);
  const clientId = c.env.AGENT_CLIENT_ID;
  const key = c.env.AGENT_KEY;
  const bearer = /^Bearer (.+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
  if (!payload || !clientId || !key || !bearer) return c.json({ error: "unauthorized" }, 401);
  const idOk = typeof payload.common_name === "string" && (await safeEqual(payload.common_name, clientId));
  const keyOk = await safeEqual(bearer, key);
  if (!idOk || !keyOk) return c.json({ error: "unauthorized" }, 401);
  await next();
});

app.route("/api/batches", batches);
app.route("/agent/jobs", jobs);
app.route("/agent", faceAgent);
app.route("/api", faceApi);
app.route("/agent", groupAgent);
app.route("/api", groupApi);
app.route("/agent", enrichAgent);
app.route("/api", enrichApi);
app.route("/api/albums", albums);
app.route("/api", search);
app.route("/api", starsApi);
app.route("/api/shares", sharesApi);
app.route("/api", egressApi);
app.route("/api", recordsApi);
app.route("/api", hygieneApi);
app.route("/api", duplicatesApi);
app.route("/agent", duplicatesAgent);
app.route("/agent", coloursAgent);
app.route("/api", helpApi);
app.route("/api", kudosApi);
app.route("/api", leaderboardApi);
app.route("/api", bulkApi);
app.route("/api", notesApi);
app.route("/agent", notesAgent);
app.route("/api", backfillApi);
app.route("/agent", sceneAgent);
app.route("/api", sceneApi);
app.route("/agent", memoriesAgent);
app.route("/api", memoriesApi);
app.route("/s", publicShares);
app.route("/api", viewingApi);
app.route("/api", exploreApi);
app.route("/api", yearApi);
app.route("/api/galleries", galleriesApi);
app.route("/img", exportImg);
app.route("/api", uploadsApi);
app.route("/agent", uploadsAgent);
app.route("/u", keyUploads);
app.route("/api", stationsApi);
app.route("/api", homeApi);
app.route("/api", privacyApi);
app.route("/api/admin", adminApi);
app.route("/api/admin", feedbackAdmin);
app.route("/api/admin", joinAdmin);
app.route("/api", inviteApi);
app.route("/api", feedbackApi);
app.route("/api/notify", notifyApi);
app.route("/api/push", pushApi);
app.route("/api/activity", activityApi);
app.route("/agent", backupAgent);
app.route("/api", familyApi);
app.route("/api", petsApi);
app.route("/api", connectionsApi);
app.route("/api", lifelinesApi);
app.route("/api", goalsApi);
app.route("/api", commentsApi);
app.route("/api", captionsApi);
app.route("/api", scrollApi);
app.route("/api", shareCommentsApi);
app.route("/api", restoreApi);
app.route("/api", recopyApi);
app.route("/img", restoreImg);
app.route("/agent", restoreAgent);
app.route("/api", adjustApi);
app.route("/img", adjustImg);
app.route("/agent", adjustAgent);
app.route("/agent", ingestAgent);
app.route("/api", scannerApi);
app.route("/agent", scannerAgent);

// ---- browser routes ----

/** has_scanned decides only what the app shows (the Batches tab and Home's scan card), never what anyone may do.
 * True for admins, and for a member who has made a batch, a scan station or upload key, or uploaded a scan. EXISTS over
 * UNION ALL stops at the first row and runs the parts in order: the two key tables are indexed by email and batches is
 * small, so the unindexed uploads scan runs only for members who have done none of those. */
const hasScanned = async (db: D1Database, email: string) =>
  !!(await db.prepare(
    `SELECT EXISTS (SELECT 1 FROM station_keys WHERE email = ?1 UNION ALL SELECT 1 FROM upload_keys WHERE email = ?1
       UNION ALL SELECT 1 FROM batches WHERE created_by = ?1 UNION ALL SELECT 1 FROM uploads WHERE created_by = ?1) AS n`,
  ).bind(email).first<{ n: number }>())?.n;

/** The quick start tour opens on its own until it's finished or dismissed for good, and at most this many times. */
const TOUR_SHOWS = 3;

app.get("/api/me", async (c) => {
  const t = await c.env.DB.prepare("SELECT tour_done_at, tour_shown FROM users WHERE email = ?").bind(c.get("email"))
    .first<{ tour_done_at: number | null; tour_shown: number }>().catch(() => null); // before migration 0043: no tour
  return c.json({
    email: c.get("email"), role: c.get("role"), has_scanned: c.get("role") === "admin" || (await hasScanned(c.env.DB, c.get("email"))),
    show_tour: !!t && t.tour_done_at === null && t.tour_shown < TOUR_SHOWS,
  });
});

// the tour opened on its own (the third time counts as done), or they finished it or said "Don't show again"
app.post("/api/tour/shown", async (c) => {
  await c.env.DB.prepare(
    `UPDATE users SET tour_shown = tour_shown + 1, tour_done_at = CASE WHEN tour_done_at IS NULL AND tour_shown + 1 >= ?1 THEN ?2 ELSE tour_done_at END WHERE email = ?3`,
  ).bind(TOUR_SHOWS, Date.now(), c.get("email")).run();
  return c.json({ ok: true });
});
app.post("/api/tour/done", async (c) => {
  await c.env.DB.prepare("UPDATE users SET tour_done_at = COALESCE(tour_done_at, ?) WHERE email = ?").bind(Date.now(), c.get("email")).run();
  return c.json({ ok: true });
});

app.get("/api/photos", async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "60", 10) || 60, 1), 200);
  // cursor is "<ready_at>:<id>" so photos sharing a ready_at are not skipped
  const before = c.req.query("before");
  let sql =
    `SELECT id, ready_at, width, height, print_w_in, print_h_in, rotation, copies_v, batch_id, faces_total, identified_count, unidentified_count, ignored_count, enrich_status FROM photos WHERE status = 'ready' AND discarded = 0 AND back_of IS NULL AND ${notHidden("photos")}`;
  const args: (string | number)[] = [];
  if (before) {
    const m = /^(\d+):([0-9A-Z]{26})$/.exec(before);
    if (!m) return c.json({ error: "bad cursor" }, 400);
    sql += " AND (ready_at < ? OR (ready_at = ? AND id < ?))";
    args.push(Number(m[1]), Number(m[1]), m[2]);
  }
  sql += " ORDER BY ready_at DESC, id DESC LIMIT ?";
  args.push(limit + 1);
  const { results } = await c.env.DB.prepare(sql).bind(...args).all<{ id: string; ready_at: number }>();
  const photos = results.slice(0, limit);
  const last = photos[photos.length - 1];
  const next = results.length > limit && last ? `${last.ready_at}:${last.id}` : null;
  return c.json({ photos: await withListFields(c.env.DB, photos), next });
});

app.get("/img/:kind/:id", async (c) => {
  const { kind, id } = c.req.param();
  if (!["thumb", "web", "original"].includes(kind) || !ID_RE.test(id)) return c.notFound();
  const row = await c.env.DB.prepare("SELECT ext, back_of, view_copy, edit_key FROM photos WHERE id = ? AND status = 'ready'")
    .bind(id)
    .first<{ ext: string; back_of: string | null; view_copy: number; edit_key: string | null }>();
  if (!row) return c.notFound();
  const flags = await frontFlags(c.env.DB, id);
  if (!flags || !canSee(flags, c.get("email"), c.get("role"))) return c.notFound();
  // an original leaves the vault, so it passes the egress check, for members too (members see thumb and web freely)
  // a back has no faces of its own, so it follows its front
  // ?view=1 is the in-app Original/Enhanced toggle (#34): it makes no requests and is audited as view_original,
  // but a "never" (or a per-photo deny) still blocks it: Neil, 2026-12-22, "Honor the never setting for anything"
  const viewOnly = kind === "original" && c.req.query("view") === "1";
  if (viewOnly && (await egressStates(c.env.DB, [row.back_of ?? id])).get(row.back_of ?? id) === "blocked")
    return c.json({ error: "someone in this photo does not allow it to leave", state: "blocked" }, 403);
  if (kind === "original" && !viewOnly) {
    const front = row.back_of ?? id;
    const state = (await checkEgress(c.env.DB, [front], "download", { requested_by: c.get("email") })).get(front);
    if (state !== "allowed")
      return c.json({ error: state === "blocked" ? "someone in this photo does not allow it to leave" : "waiting for someone in this photo to allow it", state }, 403);
  }
  const cache = /^\d+$/.test(c.req.query("v") ?? "") ? "private, max-age=31536000, immutable" : "private, no-cache";
  if (kind === "original" && !viewOnly) {
    // a download is a copy with the photo's details embedded (#8); the original in R2 is never changed
    const res = await originalResponse(c.env, id, row.ext, { "Cache-Control": "private, no-store" });
    if (!res) return c.notFound();
    await audit(c.env.DB, c.get("email"), "download", "photo", id).run();
    return res;
  }
  // browsers can't show TIFF: the in-app view gets the homelab's viewable copy (every pixel, no fixes), made on first ask
  const tiffView = kind === "original" && row.ext === "tif";
  if (tiffView && !row.view_copy) {
    await queueViewCopy(c.env.DB, id).run();
    return c.json({ error: "this scan is a TIFF file, which browsers can't show. A viewable copy is being made on the home computer; try again in a few minutes", state: "preparing" }, 409);
  }
  // web and thumb show the photo's current edit (adjust.ts); ?base=1 is the plain copy, for face crops
  const key = tiffView ? `view/${id}.jpg` : kind === "original" ? `originals/${id}.${row.ext}` : editedKey(id, kind, row.edit_key, c.req.query("base") === "1");
  const obj = await c.env.BUCKET.get(key);
  if (!obj) return c.notFound();
  if (kind === "original") await audit(c.env.DB, c.get("email"), "view_original", "photo", id).run();
  return new Response(obj.body, {
    headers: {
      "Content-Type": tiffView ? "image/jpeg" : kind === "original" ? EXT_TYPES[row.ext] : "image/webp",
      "Content-Length": String(obj.size),
      // ?v=<copies_v> makes the URL unique per copy, so it can be cached for good; without it always revalidate
      "Cache-Control": cache,
    },
  });
});

// ---- agent routes ----

type PhotoRow = { id: string; sha256: string; status: string; ext: string; bytes: number; restoration_id: string | null };

app.post("/agent/photos", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const isInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
  // print size comes from the daemon's crop, not from the full scan's pixels
  // settings of the automatic fixes on the copies: a small plain object, or null
  const isEnhance = (v: unknown) =>
    v === null || v === undefined ||
    (typeof v === "object" && !Array.isArray(v) && JSON.stringify(v).length <= 2048);
  const isInch = (v: unknown) => v === null || v === undefined || (typeof v === "number" && v > 0 && v < 100);
  if (
    !b ||
    typeof b.sha256 !== "string" || !SHA_RE.test(b.sha256) ||
    !(b.ext in EXT_TYPES) ||
    !isInt(b.bytes) || !isInt(b.width) || !isInt(b.height) ||
    !(b.dpi === null || b.dpi === undefined || isInt(b.dpi)) ||
    typeof b.source_name !== "string" ||
    !isInch(b.print_w_in) || !isInch(b.print_h_in) ||
    !isEnhance(b.enhance) ||
    !(b.scanned_at === undefined || b.scanned_at === null || isInt(b.scanned_at)) ||
    !(b.rotation === undefined || b.rotation === null || ROTATIONS.includes(b.rotation)) ||
    !(b.upload_id === undefined || (typeof b.upload_id === "string" && ID_RE.test(b.upload_id))) ||
    !(b.batch_id === undefined || (typeof b.batch_id === "string" && ID_RE.test(b.batch_id) && b.upload_id === undefined)) ||
    badCameraFields(b) !== null || badHash(b) || badColours(b)
  ) {
    return c.json({ error: "invalid body" }, 400);
  }
  const existing = await c.env.DB.prepare("SELECT id, status FROM photos WHERE sha256 = ?")
    .bind(b.sha256).first<{ id: string; status: string }>();
  if (existing) return c.json(existing);
  const dpi = b.dpi ?? null;
  const scannedAt: number = b.scanned_at ?? Date.now();
  // an uploaded scan goes to the batch it was uploaded into, a folder import (#32) to the batch it names; a local
  // scan to the batch whose activation interval contains the scan time, else the built-in 'unsorted'. added_by (0042):
  // the uploader, the folder-import batch's creator, or who started that batch scanning (else its creator).
  type Act = { batch_id: string; added_by: string | null };
  const act = b.upload_id
    ? await c.env.DB.prepare("SELECT batch_id, created_by AS added_by FROM uploads WHERE id = ?").bind(b.upload_id).first<Act>()
    : b.batch_id
    ? await c.env.DB.prepare("SELECT id AS batch_id, created_by AS added_by FROM batches WHERE id = ?").bind(b.batch_id).first<Act>()
    : await c.env.DB.prepare(
        `SELECT a.batch_id, COALESCE(a.started_by, bt.created_by) AS added_by FROM batch_activations a LEFT JOIN batches bt ON bt.id = a.batch_id
         WHERE a.started_at <= ? AND (a.stopped_at IS NULL OR ? < a.stopped_at) ORDER BY a.started_at DESC LIMIT 1`,
      ).bind(scannedAt, scannedAt).first<Act>();
  if (b.upload_id && !act) return c.json({ error: "unknown upload" }, 400);
  if (b.batch_id && !act) return c.json({ error: "unknown batch" }, 400);
  const batchId = act?.batch_id ?? "unsorted";
  const addedBy = batchId === "unsorted" || act?.added_by === "system" ? null : act?.added_by ?? null;
  const rotation = b.rotation ?? 0;
  // seq is picked inside the INSERT statement (one atomic write in D1); the UNIQUE(batch_id, seq) index is
  // the backstop, and a collision that is not a sha256 race is retried with a fresh seq.
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = newId();
    try {
      const insert = c.env.DB.prepare(
        `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, dpi, print_w_in, print_h_in, source_name, enhance, created_at,
                             batch_id, seq, scanned_at, rotation, rotation_source, media, taken_at, camera, gps_lat, gps_lon, back_score, dhash, sharpness, added_by)
         VALUES (?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM photos WHERE batch_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, b.sha256, b.ext, b.bytes, b.width, b.height, dpi, b.print_w_in ?? null, b.print_h_in ?? null, b.source_name, b.enhance ? JSON.stringify(b.enhance) : null, Date.now(),
        batchId, batchId, scannedAt, rotation, b.rotation == null ? null : "auto",
        b.media ?? null, b.taken_at ?? null, b.camera ?? null, b.gps_lat ?? null, b.gps_lon ?? null, b.back_score ?? null, b.dhash ?? null, b.sharpness ?? null, addedBy);
      // an upload records the photo it made in the same transaction, so a re-run is not taken for a duplicate; the
      // photo's main colours (search by colour) go in with it
      await c.env.DB.batch([insert, ...(b.upload_id ? [madeByUpload(c.env.DB, b.upload_id, id)] : []), ...colourStatements(c.env.DB, id, b.colours ?? [])]);
      return c.json({ id, status: "uploading" });
    } catch {
      const winner = await c.env.DB.prepare("SELECT id, status FROM photos WHERE sha256 = ?")
        .bind(b.sha256).first<{ id: string; status: string }>();
      if (winner) return c.json(winner); // lost a race on the sha256 UNIQUE constraint
    }
  }
  throw new Error("insert failed");
});

async function loadRow(c: any): Promise<PhotoRow | null> {
  const id = c.req.param("id");
  if (!ID_RE.test(id)) return null;
  return c.env.DB.prepare("SELECT id, sha256, status, ext, bytes, restoration_id FROM photos WHERE id = ?").bind(id).first();
}

/** Streams the request body to R2. Needs Content-Length so the stream has a known size. */
async function putStream(c: any, key: string, contentType: string, sha256?: string, expectBytes?: number) {
  const len = Number(c.req.header("Content-Length"));
  if (!Number.isInteger(len) || len <= 0 || !c.req.raw.body) return c.json({ error: "Content-Length required" }, 411);
  if (expectBytes !== undefined && len !== expectBytes) return c.json({ error: "length does not match row bytes" }, 400);
  const { readable, writable } = new FixedLengthStream(len);
  const pipe = c.req.raw.body.pipeTo(writable);
  try {
    await c.env.BUCKET.put(key, readable, {
      httpMetadata: { contentType },
      ...(sha256 ? { sha256 } : {}),
    });
    await pipe;
  } catch (e) {
    return c.json({ error: sha256 ? "upload rejected (sha256 mismatch or stream error)" : "upload failed" }, 422);
  }
  return c.json({ ok: true, key });
}

app.put("/agent/photos/:id/original", async (c) => {
  const row = await loadRow(c);
  if (!row) return c.json({ error: "not found" }, 404);
  if (row.status === "ready") return c.json({ error: "original is immutable once ready" }, 409);
  const ct = (c.req.header("Content-Type") ?? "").split(";")[0].trim();
  if (ct !== EXT_TYPES[row.ext]) return c.json({ error: "content type does not match ext" }, 415);
  return putStream(c, `originals/${row.id}.${row.ext}`, ct, row.sha256, row.bytes);
});

for (const kind of ["web", "thumb"] as const) {
  app.put(`/agent/photos/:id/${kind}`, async (c) => {
    const row = await loadRow(c);
    if (!row) return c.json({ error: "not found" }, 404);
    if ((c.req.header("Content-Type") ?? "").split(";")[0].trim() !== "image/webp")
      return c.json({ error: "content type must be image/webp" }, 415);
    // a restored copy someone kept is never replaced from here (redone copies, lane L)
    if (row.restoration_id) return c.json({ error: "this photo shows a restored copy someone kept" }, 409);
    const res = await putStream(c, `${kind}/${row.id}.webp`, "image/webp");
    // a copy re-made after the photo is ready gets a new version so cached URLs stop matching
    if (res.status === 200 && row.status === "ready")
      await c.env.DB.prepare("UPDATE photos SET copies_v = copies_v + 1 WHERE id = ?").bind(row.id).run();
    return res;
  });
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");

app.post("/agent/photos/:id/complete", async (c) => {
  const row = await loadRow(c);
  if (!row) return c.json({ error: "not found" }, 404);
  if (row.status === "ready") return c.json({ id: row.id, status: "ready", sha256: row.sha256 });
  // {back: true, front}: the scanner was told this scan is the back of the one before it, the file `front` (#4)
  const cb: any = await c.req.json().catch(() => null);
  const told = cb?.back === true ? { front: typeof cb.front === "string" && FRONT_RE.test(cb.front) ? cb.front : null } : undefined;
  const [orig, web, thumb] = await Promise.all([
    c.env.BUCKET.head(`originals/${row.id}.${row.ext}`),
    c.env.BUCKET.head(`web/${row.id}.webp`),
    c.env.BUCKET.head(`thumb/${row.id}.webp`),
  ]);
  const missing = [!orig && "original", !web && "web", !thumb && "thumb"].filter(Boolean);
  if (missing.length) return c.json({ error: `missing: ${missing.join(", ")}` }, 409);
  const stored = orig!.checksums.sha256;
  if (!stored || hex(stored) !== row.sha256) return c.json({ error: "original sha256 mismatch" }, 409);
  const up = await c.env.DB.prepare("UPDATE photos SET status = 'ready', ready_at = ? WHERE id = ? AND status = 'uploading'")
    .bind(Date.now(), row.id).run();
  if (up.meta.changes) {
    const b = await c.env.DB.prepare(
      "SELECT b.id, b.context, b.priors FROM batches b JOIN photos p ON p.batch_id = b.id WHERE p.id = ? AND b.priors IS NOT NULL",
    ).bind(row.id).first<{ id: string; context: string; priors: string }>();
    const p = (await c.env.DB.prepare("SELECT media, taken_at FROM photos WHERE id = ?").bind(row.id).first<{ media: string | null; taken_at: string | null }>())!;
    await c.env.DB.batch([
      ...(b ? await batchContextStatements(c.env.DB, b.id, JSON.parse(b.priors), b.context, [row.id]) : []),
      ...(p.taken_at ? cameraDateStatements(c.env.DB, row.id, p.taken_at) : []),
      ...(p.media === "document" ? [] : [queueFaces(c.env.DB, row.id)]), // a document has no faces to find (#5)
      ...(await pairStatements(c.env.DB, row.id, told)), // before the enrich queue: a back is not read on its own (#4)
      c.env.DB.prepare("UPDATE photos SET enrich_status = 'queued' WHERE id = ? AND back_of IS NULL AND back_suggest IS NULL AND discarded = 0").bind(row.id),
    ]);
  }
  return c.json({ id: row.id, status: "ready", sha256: row.sha256 });
});

// ---- photo detail and edits (browser) ----

const PHOTO_COLS = "id, ready_at, scanned_at, width, height, print_w_in, print_h_in, rotation, rotation_source, copies_v, batch_id, seq, back_of, discarded, faces_total, identified_count, unidentified_count, ignored_count, note, note_status, ext, media, taken_at, camera, gps_lat, gps_lon, back_suggest, back_auto";

app.get("/api/photos/:id", async (c) => {
  const id = c.req.param("id");
  if (!ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  const photo = await c.env.DB.prepare(`SELECT ${PHOTO_COLS} FROM photos WHERE id = ? AND status = 'ready'`).bind(id).first();
  if (!photo) return c.json({ error: "not found" }, 404);
  const back = await c.env.DB.prepare(`SELECT ${PHOTO_COLS} FROM photos WHERE back_of = ? AND status = 'ready' AND discarded = 0 LIMIT 1`).bind(id).first();
  // this scan may be the back of another (#4): that front, unless hidden from this user
  const sug = (photo as any).back_suggest as string | null;
  const backOf = sug && !(await unseenIds(c.env.DB, [sug], c.get("email"), c.get("role"))).size
    ? await c.env.DB.prepare("SELECT id, seq, rotation, copies_v FROM photos WHERE id = ? AND status = 'ready' AND discarded = 0 AND back_of IS NULL").bind(sug).first()
    : null;
  const { results } = await c.env.DB.prepare(
    `SELECT id, field, value, source, confidence, evidence, status, locked, created_at FROM assertions
     WHERE subject_type = 'photo' AND subject_id = ? AND status NOT IN ('superseded','rejected') AND pending = 0 ORDER BY id`,
  ).bind(id).all<any>();
  const assertions = results.map((a) => ({ ...a, value: JSON.parse(a.value), evidence: a.evidence ? JSON.parse(a.evidence) : [], locked: !!a.locked }));
  const { results: faceRows } = await c.env.DB.prepare(
    `SELECT f.id, f.x, f.y, f.w, f.h, f.status, f.manual, f.person_id, pe.display_name AS person_name, f.match_score, f.match_basis
     FROM faces f LEFT JOIN people pe ON pe.id = f.person_id WHERE f.photo_id = ? ORDER BY f.x, f.id`,
  ).bind(id).all<any>();
  const faces = faceRows.map((f) => ({ ...f, match_basis: f.match_basis ? JSON.parse(f.match_basis) : null }));
  const years = (await photoYears(c.env.DB, [id])).get(id);
  const starred = await isStarred(c.env.DB, c.get("email"), id);
  const privacy = await privacyOf(c.env.DB, (await frontFlags(c.env.DB, id))!, c.get("email"), c.get("role"));
  return c.json({ photo, back, suggested_front: backOf, assertions, faces, year_lo: years?.year_lo ?? null, year_hi: years?.year_hi ?? null, starred, privacy, credits: await photoCredits(c.env.DB, id), ...(await enrichDetail(c.env.DB, id)) });
});

app.patch("/api/photos/:id", async (c) => {
  const id = c.req.param("id");
  const b: any = await c.req.json().catch(() => null);
  if (!ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  const photo = await c.env.DB.prepare("SELECT id, batch_id, rotation, rotation_source, note, back_of FROM photos WHERE id = ?").bind(id).first<{ id: string; batch_id: string; rotation: number; rotation_source: string | null; note: string | null; back_of: string | null }>();
  if (!photo) return c.json({ error: "not found" }, 404);
  if (!b || typeof b !== "object" ||
      !(b.rotation === undefined || ROTATIONS.includes(b.rotation)) ||
      !(b.discarded === undefined || typeof b.discarded === "boolean") ||
      !(b.note === undefined || b.note === null || (typeof b.note === "string" && b.note.length <= MAX_NOTE)) ||
      !(b.caption === undefined || b.caption === null || (typeof b.caption === "string" && b.caption.length <= 1000)) ||
      !(b.back_of === undefined || b.back_of === null || (typeof b.back_of === "string" && ID_RE.test(b.back_of))) ||
      !(b.back_suggest === undefined || b.back_suggest === null))
    return c.json({ error: "invalid body" }, 400);
  const sets: string[] = [];
  const args: unknown[] = [];
  if (b.rotation !== undefined) { sets.push("rotation = ?", "rotation_source = 'user'"); args.push(b.rotation); }
  if (b.discarded !== undefined) { sets.push("discarded = ?"); args.push(b.discarded ? 1 : 0); }
  if (b.back_of !== undefined) {
    if (b.back_of !== null) {
      if (b.back_of === id) return c.json({ error: "a photo cannot be the back of itself" }, 400);
      const front = await c.env.DB.prepare("SELECT batch_id, back_of FROM photos WHERE id = ?").bind(b.back_of).first<{ batch_id: string; back_of: string | null }>();
      const unseen = await unseenIds(c.env.DB, [b.back_of], c.get("email"), c.get("role")); // hidden from this user: as if unknown
      if (!front || unseen.size || front.batch_id !== photo.batch_id) return c.json({ error: "front must be a photo in the same batch" }, 400);
      if (front.back_of) return c.json({ error: "front is itself a back" }, 400);
      const hasBack = await c.env.DB.prepare("SELECT 1 AS x FROM photos WHERE back_of = ? LIMIT 1").bind(id).first();
      if (hasBack) return c.json({ error: "this photo already has a back" }, 400);
    }
    // a back is read with its front, never on its own; one taken out of a pair is read as a photo again
    if (b.back_of !== null) sets.push("enrich_status = NULL");
    else sets.push("enrich_status = CASE WHEN back_of IS NOT NULL AND discarded = 0 THEN 'queued' ELSE enrich_status END");
    sets.push("back_of = ?", "back_suggest = NULL", "back_auto = 0"); // a person decided (#4)
    args.push(b.back_of);
  }
  // "not a back" on a suggested pairing (#4): it is read as a photo
  if (b.back_suggest === null && b.back_of === undefined)
    sets.push("enrich_status = CASE WHEN back_suggest IS NOT NULL AND back_of IS NULL AND enrich_status IS NULL AND discarded = 0 THEN 'queued' ELSE enrich_status END", "back_suggest = NULL");
  const note = b.note === undefined ? undefined : (b.note ?? "").trim() || null;
  const stmts: D1PreparedStatement[] = [];
  if (sets.length) stmts.push(c.env.DB.prepare(`UPDATE photos SET ${sets.join(", ")} WHERE id = ?`).bind(...args, id));
  // the front that lost this back and the one that gained it were read without it: both can learn more (#4)
  const fronts = b.back_of === undefined || b.back_of === photo.back_of ? [] : [photo.back_of, b.back_of].filter((f): f is string => !!f);
  if (fronts.length) stmts.push(markStale(c.env.DB, "id IN (SELECT value FROM json_each(?))", JSON.stringify(fronts)));
  if (b.rotation !== undefined && (b.rotation !== photo.rotation || photo.rotation_source !== "user")) stmts.push(queueFaces(c.env.DB, id));
  if (note !== undefined && note !== photo.note) stmts.push(...(await noteStatements(c.env.DB, id, note, c.get("email"))));
  // a caption a person typed is a locked 'user' assertion; a new one replaces it, an empty one removes it
  const caption = b.caption === undefined ? undefined : (b.caption ?? "").trim() || null;
  if (caption !== undefined) stmts.push(...captionStatements(c.env.DB, id, caption, c.get("email")));
  if (stmts.length) await c.env.DB.batch(stmts);
  return c.json(await c.env.DB.prepare(`SELECT ${PHOTO_COLS} FROM photos WHERE id = ?`).bind(id).first());
});

// the scheduled run (wrangler.jsonc triggers, every 10 minutes) sends email (#18) and phone pushes; one failing
// doesn't stop the other
export default {
  fetch: app.fetch,
  scheduled: (_e: ScheduledController, env: Env, ctx: ExecutionContext) =>
    ctx.waitUntil(Promise.allSettled([runNotifications(env, Date.now()), runPush(env, Date.now())]).then((r) => {
      for (const x of r) if (x.status === "rejected") console.log(`[scheduled] ${x.reason}`);
    })),
};
