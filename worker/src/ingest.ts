// Lane K ingest: what a batch holds (#5), camera details of digital photos (#6), pairing print backs (#4), and the
// homelab routes the folder importer and the install script use (#32).
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { validDate } from "./priors";
import { markStale } from "./shown";

export const MEDIA = ["print", "digital", "negative", "negative_bw", "slide", "document"] as const;
export const isMedia = (v: unknown) => typeof v === "string" && (MEDIA as readonly string[]).includes(v);

// ---- camera details (#6) ----

const TAKEN_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const num = (v: unknown, lim: number) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= lim;
const none = (v: unknown) => v === undefined || v === null;

/** Null if the camera fields of a POST /agent/photos body are well formed, else what is wrong. */
export function badCameraFields(b: any): string | null {
  if (!none(b.taken_at) && !(typeof b.taken_at === "string" && TAKEN_RE.test(b.taken_at) && validDate(b.taken_at.slice(0, 10))))
    return "taken_at";
  if (!none(b.camera) && !(typeof b.camera === "string" && b.camera.length <= 100)) return "camera";
  if (none(b.gps_lat) !== none(b.gps_lon) || (!none(b.gps_lat) && !(num(b.gps_lat, 90) && num(b.gps_lon, 180)))) return "gps";
  if (!none(b.back_score) && !(typeof b.back_score === "number" && b.back_score >= 0 && b.back_score <= 1)) return "back_score";
  if (!none(b.media) && !isMedia(b.media)) return "media";
  return null;
}

/** A camera's clock is good evidence but not a person's word: source 'rule' ranks under a person and the batch,
 * over the AI, and a person can still correct it. The assertions table allows only its listed sources, so 'rule'
 * (a fact worked out by code) carries it rather than a new 'exif' source, which would mean rebuilding that table. */
export const CAMERA_CONFIDENCE = 0.9;

export function cameraDateStatements(db: D1Database, photoId: string, takenAt: string): D1PreparedStatement[] {
  const day = takenAt.slice(0, 10);
  const ev = JSON.stringify([`camera clock (EXIF): ${takenAt.replace("T", " ")}`]);
  const now = Date.now();
  return [["date_earliest", day], ["date_latest", day], ["date_precision", "day"]].map(([field, v]) =>
    db.prepare(
      `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_by, created_at)
       VALUES ('photo', ?, ?, ?, 'rule', ?, ?, 'proposed', 0, 'system', ?)`,
    ).bind(photoId, field, JSON.stringify(v), CAMERA_CONFIDENCE, ev, now));
}

// ---- backs (#4) ----

/** A back this sure, with outlines this close, is paired at once (a person can undo it). */
export const AUTO_SCORE = 0.9;
export const AUTO_GAP = 0.04;
/** Below auto but this sure, with outlines this close: a person is asked. */
export const SUGGEST_SCORE = 0.6;
export const SUGGEST_GAP = 0.08;

type Side = { id: string; seq: number; back_score: number | null; print_w_in: number | null; print_h_in: number | null; back_of: string | null; back_suggest: string | null };
const SIDE = "id, seq, back_score, print_w_in, print_h_in, back_of, back_suggest";
const looksBack = (p: Side) => (p.back_score ?? 0) >= SUGGEST_SCORE;

/** How far apart two print outlines are (0 = the same size), either way round; null without print sizes. */
export function outlineGap(a: Side, b: Side): number | null {
  if (!a.print_w_in || !a.print_h_in || !b.print_w_in || !b.print_h_in) return null;
  const d = (x: number, y: number) => Math.abs(x - y) / Math.max(x, y);
  return Math.min(Math.max(d(a.print_w_in, b.print_w_in), d(a.print_h_in, b.print_h_in)),
    Math.max(d(a.print_w_in, b.print_h_in), d(a.print_h_in, b.print_w_in)));
}

/**
 * Run as a photo becomes ready. A back is scanned right after its front, or sometimes just before it, so the scan
 * before this one in the batch is the only candidate: this one is a back of it, or it is a back of this one.
 * told: the scanner was told "next scan is the back of the last one" (see toldBack).
 */
export async function pairStatements(db: D1Database, id: string, told?: Told): Promise<D1PreparedStatement[]> {
  const cur = await db.prepare(`SELECT ${SIDE}, batch_id FROM photos WHERE id = ?`).bind(id).first<Side & { batch_id: string }>();
  if (!cur || cur.back_of) return [];
  if (told) return toldBack(db, cur, told);
  const prev = await db.prepare(
    `SELECT ${SIDE} FROM photos WHERE batch_id = ? AND seq < ? AND status = 'ready' AND discarded = 0 ORDER BY seq DESC LIMIT 1`,
  ).bind(cur.batch_id, cur.seq).first<Side>();
  if (!prev || prev.back_of) return [];
  const pair: [Side, Side] | null =
    looksBack(cur) && !looksBack(prev) ? [cur, prev] : !looksBack(cur) && looksBack(prev) && !prev.back_suggest ? [prev, cur] : null;
  if (!pair) return [];
  const [back, front] = pair;
  const gap = outlineGap(back, front);
  const score = back.back_score ?? 0;
  // neither may already be in a pair
  const free = "back_of IS NULL AND NOT EXISTS (SELECT 1 FROM photos x WHERE x.back_of IN (?1, ?2))";
  if (gap !== null && score >= AUTO_SCORE && gap <= AUTO_GAP)
    return [
      // a back is read with its front, never on its own; a front read without its back can learn more
      db.prepare(
        `UPDATE photos SET back_of = ?2, back_auto = 1, back_suggest = NULL,
                enrich_status = CASE WHEN enrich_status = 'running' THEN enrich_status ELSE NULL END
         WHERE id = ?1 AND ${free}`,
      ).bind(back.id, front.id),
      markStale(db, "id = ? AND EXISTS (SELECT 1 FROM photos b WHERE b.back_of = photos.id)", front.id),
    ];
  if (gap !== null && score >= SUGGEST_SCORE && gap <= SUGGEST_GAP)
    return [db.prepare(
      // not read by the AI as a photo while it waits (blank paper); a "No" queues it
      `UPDATE photos SET back_suggest = ?2, enrich_status = CASE WHEN enrich_status = 'queued' THEN NULL ELSE enrich_status END
       WHERE id = ?1 AND back_suggest IS NULL AND ${free}`,
    ).bind(back.id, front.id)];
  return [];
}

/** A told back (#4): the scan loop's file scan-<time>-back-of-<front time>.png; front is that front's file name. */
export type Told = { front: string | null };
export const FRONT_RE = /^scan-\d{8}-\d{6}\.png$/;

/**
 * A told back pairs at once only with the scan loop's own scan just before it in the batch (other photos, such as a
 * phone upload, may sit in between), and only when that is the file the loop scanned as the front: if the front's file
 * failed ingest, an older scan is never taken instead. Otherwise, or when that front has a back already, a person is
 * asked (back_suggest), so the AI does not read the back as a photo meanwhile.
 */
async function toldBack(db: D1Database, cur: Side & { batch_id: string }, told: Told): Promise<D1PreparedStatement[]> {
  const prev = await db.prepare(
    `SELECT p.id, p.back_of, p.back_suggest, p.source_name, EXISTS (SELECT 1 FROM photos x WHERE x.back_of = p.id) AS has_back FROM photos p
     WHERE p.batch_id = ? AND p.seq < ? AND p.status = 'ready' AND p.discarded = 0 AND p.source_name LIKE 'scan-%'
       AND NOT EXISTS (SELECT 1 FROM uploads u WHERE u.photo_id = p.id)
     ORDER BY p.seq DESC LIMIT 1`,
  ).bind(cur.batch_id, cur.seq).first<{ id: string; back_of: string | null; back_suggest: string | null; source_name: string; has_back: number }>();
  if (!prev) return [];
  if (told.front !== null && prev.source_name === told.front && !prev.back_of && !prev.has_back)
    return [
      db.prepare(
        `UPDATE photos SET back_of = ?2, back_auto = 1, back_suggest = NULL, back_score = 1,
                enrich_status = CASE WHEN enrich_status = 'running' THEN enrich_status ELSE NULL END
         WHERE id = ?1 AND back_of IS NULL AND NOT EXISTS (SELECT 1 FROM photos x WHERE x.back_of IN (?1, ?2))`,
      ).bind(cur.id, prev.id),
      markStale(db, "id = ?", prev.id),
    ];
  return [db.prepare(
    `UPDATE photos SET back_suggest = ?2, enrich_status = CASE WHEN enrich_status = 'queued' THEN NULL ELSE enrich_status END
     WHERE id = ?1 AND back_of IS NULL AND back_suggest IS NULL`,
  ).bind(cur.id, prev.back_of ?? prev.back_suggest ?? prev.id)]; // a back (or a likely one) before it: its front
}

// ---- homelab routes ----

export const ingestAgent = new Hono<HEnv>();

/** The install script's credential check. */
ingestAgent.get("/check", (c) => c.json({ ok: true }));

/** Batches a folder import can go into. */
ingestAgent.get("/batches", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT id, title, media FROM batches WHERE id != 'unsorted' ORDER BY created_at DESC, id DESC").all();
  return c.json({ batches: results });
});

/** The batch scanning at a time (ms), as POST /agent/photos will pick it, and what it holds. */
ingestAgent.get("/batches/active", async (c) => {
  const at = Number(c.req.query("at"));
  if (!Number.isInteger(at) || at <= 0) return c.json({ error: "at (ms) required" }, 400);
  const r = await c.env.DB.prepare(
    `SELECT b.id AS batch_id, b.media FROM batch_activations a JOIN batches b ON b.id = a.batch_id
     WHERE a.started_at <= ? AND (a.stopped_at IS NULL OR ? < a.stopped_at) ORDER BY a.started_at DESC LIMIT 1`,
  ).bind(at, at).first<{ batch_id: string; media: string }>();
  return c.json(r ?? { batch_id: "unsorted", media: "print" });
});
