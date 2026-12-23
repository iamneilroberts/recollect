// Overnight backfill (#39). Inside a nightly window (env BACKFILL_HOURS_UTC, e.g. "7-12"; unset = off) each job poll
// from the homelab queues one batch's worth of already-enriched photos for a re-check, only while no other enrichment
// is waiting (scanning comes first), up to PER_NIGHT photos a night, stale and least recently checked first.
// The homelab runs them as ordinary enrich jobs. applyEnrichResult (enrich.ts) applies a confident change on its own
// and records it here (auto_fixes) so it can be undone per photo, per night or all at once. Locked fields are never
// touched: the enrich apply rules skip them.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { notFlagged, notHidden } from "./visibility";

const DAY = 24 * 60 * 60 * 1000;
export const PER_NIGHT = 100;
/** A night's change at or above this confidence is applied without asking; below it waits in Changes to check. */
export const AUTO_T = 0.85;
/** A photo checked within this long is not re-checked. */
const MIN_AGE_MS = 7 * DAY;
/** A queued re-check that has not come back within this long no longer counts as part of its night. */
export const RUN_TTL_MS = DAY;
const CHUNK = 10; // as enrich.CHUNK, inlined in SQL

export function windowOf(spec: string | undefined): { start: number; end: number } | null {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec((spec ?? "").trim());
  if (!m) return null;
  const start = Number(m[1]), end = Number(m[2]);
  return start < 24 && end <= 24 && start !== end ? { start, end } : null;
}

/** The night `now` falls in (the UTC date its window started), or null outside the window. */
export function nightOf(spec: string | undefined, now: number): string | null {
  const w = windowOf(spec);
  if (!w) return null;
  const h = new Date(now).getUTCHours();
  const inside = w.start < w.end ? h >= w.start && h < w.end : h >= w.start || h < w.end;
  if (!inside) return null;
  return new Date(h >= w.start ? now : now - DAY).toISOString().slice(0, 10);
}

// a hidden or sensitive photo (#17, #20) is never re-checked: the AI does not read it
const ELIGIBLE = `p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND p.enrich_status = 'done' AND p.enriched_at < ?2 AND ${notFlagged("p")}
  AND NOT EXISTS (SELECT 1 FROM backfill_photos bp WHERE bp.run_id = ?1 AND bp.photo_id = p.id)`;

/** Queue the next re-checks of tonight's run (run before materializeStatements, in the same D1 batch). */
export const backfillStatements = (db: D1Database, night: string, now: number) => [
  db.prepare("INSERT OR IGNORE INTO backfill_runs (id, started_at) VALUES (?, ?)").bind(night, now),
  db.prepare(
    `INSERT INTO backfill_photos (run_id, photo_id, queued_at)
     SELECT ?1, p.id, ?3 FROM photos p
     WHERE ${ELIGIBLE}
       AND p.batch_id = (SELECT p.batch_id FROM photos p WHERE ${ELIGIBLE} ORDER BY p.enrich_stale DESC, p.enriched_at, p.id LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM photos q WHERE q.enrich_status IN ('queued','running'))
       AND (SELECT COUNT(*) FROM backfill_photos WHERE run_id = ?1) < ${PER_NIGHT}
     ORDER BY p.enrich_stale DESC, p.enriched_at, p.id
     LIMIT (SELECT MIN(${CHUNK}, ${PER_NIGHT} - COUNT(*)) FROM backfill_photos WHERE run_id = ?1)`,
  ).bind(night, now - MIN_AGE_MS, now),
  db.prepare("UPDATE photos SET enrich_status = 'queued' WHERE id IN (SELECT photo_id FROM backfill_photos WHERE run_id = ? AND queued_at = ?)")
    .bind(night, now),
];

/** photo id -> night, for the photos of a result that a night queued and that are not checked yet. */
export async function openRuns(db: D1Database, ids: string[], now: number) {
  const { results } = await db.prepare(
    "SELECT photo_id, run_id FROM backfill_photos WHERE checked_at IS NULL AND queued_at > ? AND photo_id IN (SELECT value FROM json_each(?))",
  ).bind(now - RUN_TTL_MS, JSON.stringify(ids)).all<{ photo_id: string; run_id: string }>();
  return new Map(results.map((r) => [r.photo_id, r.run_id]));
}

// ---- browser (/api/backfill) ----

export const backfillApi = new Hono<HEnv>();

const parse = (s: string | null) => { try { return s === null ? null : JSON.parse(s); } catch { return null; } };
const ID_RE = /^[0-9A-Z]{26}$/;

backfillApi.get("/backfill", async (c) => {
  const w = windowOf(c.env.BACKFILL_HOURS_UTC);
  const { results } = await c.env.DB.prepare(
    `SELECT r.id, r.started_at,
            (SELECT COUNT(*) FROM backfill_photos bp WHERE bp.run_id = r.id AND bp.checked_at IS NOT NULL) AS checked,
            (SELECT COUNT(*) FROM auto_fixes f WHERE f.run_id = r.id) AS fixes,
            (SELECT COUNT(*) FROM auto_fixes f WHERE f.run_id = r.id AND f.reverted_at IS NOT NULL) AS reverted,
            (SELECT COUNT(DISTINCT a.subject_id) FROM backfill_photos bp JOIN assertions a ON a.subject_type = 'photo' AND a.subject_id = bp.photo_id
              WHERE bp.run_id = r.id AND a.pending = 1 AND a.status = 'proposed' AND a.created_at >= bp.queued_at) AS to_check
     FROM backfill_runs r ORDER BY r.id DESC LIMIT 14`,
  ).all<{ id: string }>();
  const pad = (h: number) => `${String(h).padStart(2, "0")}:00`;
  return c.json({ window: w ? `${pad(w.start)}–${pad(w.end)} UTC` : null, last: results[0] ?? null, runs: results });
});

export const fixOut = (f: any) => ({
  id: f.id, run_id: f.run_id, photo_id: f.photo_id, field: f.field, old_value: parse(f.old_value), new_value: parse(f.new_value),
  confidence: f.confidence, evidence: parse(f.evidence) ?? [], created_at: f.created_at, reverted_at: f.reverted_at,
  photo: { id: f.photo_id, copies_v: f.copies_v, rotation: f.rotation },
});

backfillApi.get("/backfill/fixes", async (c) => {
  const run = c.req.query("run"), photo = c.req.query("photo");
  if (!run === !photo) return c.json({ error: "give run or photo" }, 400);
  const where = (run ? "f.run_id = ?" : "f.photo_id = ? AND f.reverted_at IS NULL") + ` AND ${notHidden("p")}`;
  const { results } = await c.env.DB.prepare(
    `SELECT f.*, p.copies_v, p.rotation FROM auto_fixes f JOIN photos p ON p.id = f.photo_id
     WHERE ${where} ORDER BY p.batch_id, p.seq, f.photo_id, f.field LIMIT 2000`,
  ).bind(run ?? photo).all<any>();
  return c.json({ fixes: results.map(fixOut) });
});

/** The night's fixes still showing on a photo (photo detail). */
export async function photoFixes(db: D1Database, photoId: string) {
  const { results } = await db.prepare(
    `SELECT f.*, p.copies_v, p.rotation FROM auto_fixes f JOIN photos p ON p.id = f.photo_id
     WHERE f.photo_id = ? AND f.reverted_at IS NULL
       AND EXISTS (SELECT 1 FROM assertions a WHERE a.id = f.new_id AND a.status = 'proposed' AND a.pending = 0)
     ORDER BY f.id`,
  ).bind(photoId).all<any>();
  return results.map(fixOut);
}

/**
 * Undo: the night's value is rejected (so it is not offered again) and the AI values it replaced show again.
 * A fix whose value a person has since accepted (locked) or that a later run replaced is left alone.
 */
backfillApi.post("/backfill/revert", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const one = b && typeof b === "object" && Object.keys(b).length === 1;
  let scope: string, arg: string[] = [];
  if (one && typeof b.run_id === "string" && b.run_id.length <= 20) { scope = "run_id = ?3"; arg = [b.run_id]; }
  else if (one && Array.isArray(b.photo_ids) && b.photo_ids.length && b.photo_ids.length <= 500 && b.photo_ids.every((x: unknown) => typeof x === "string" && ID_RE.test(x))) {
    scope = "photo_id IN (SELECT value FROM json_each(?3))";
    arg = [JSON.stringify(b.photo_ids)];
  } else if (one && b.all === true) scope = "1 = 1";
  else return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB, now = Date.now(), email = c.get("email");
  const mine = `reverted_at = ?1 AND reverted_by = ?2 AND ${scope}`;
  const [r] = await db.batch([
    db.prepare(
      `UPDATE auto_fixes SET reverted_at = ?1, reverted_by = ?2 WHERE reverted_at IS NULL AND ${scope}
         AND EXISTS (SELECT 1 FROM assertions a WHERE a.id = auto_fixes.new_id AND a.status = 'proposed' AND a.locked = 0 AND a.pending = 0)`,
    ).bind(now, email, ...arg),
    db.prepare(
      `UPDATE assertions SET status = 'proposed' WHERE status = 'superseded' AND locked = 0
         AND id IN (SELECT j.value FROM auto_fixes, json_each(auto_fixes.old_ids) j WHERE ${mine})`,
    ).bind(now, email, ...arg),
    db.prepare(`UPDATE assertions SET status = 'rejected', pending = 0 WHERE id IN (SELECT new_id FROM auto_fixes WHERE ${mine})`)
      .bind(now, email, ...arg),
  ]);
  return c.json({ reverted: r.meta.changes });
});
