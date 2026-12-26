import { Hono } from "hono";
import { batchContextStatements, type HEnv } from "./batches";
import { applyEnrichResult, checkEnrichResult, materializeStatements, recheckStatement, validateEnrichResult } from "./enrich";
import { applyFacesResult, applyMatchResult, checkFacesResult, checkMatchResult, validateFacesResult, validateMatchResult } from "./faceresults";
import { queueMatch } from "./faces";
import { applyGroupResult, GROUP_COOLDOWN_MS, validateGroupResult } from "./facegroups";
import { applyMemoriesResult, queueMemories, validateMemoriesResult } from "./memories";
import { applyNote, markNoteFailed } from "./notes";
import { sha256Hex, validatePriors } from "./priors";
import { Linker } from "./records";
import { applyScenesResult, queueScenes, validateScenesResult } from "./scenes";
import { backfillStatements, nightOf } from "./backfill";
import { checkProposals, markNoteFailed as markRecordNoteFailed, storeProposals, validateProposals } from "./remember";
import { recopyResult, recopyStatements } from "./recopy";
import { checkRestoreResult, markRestoreFailed, restoreApplied, restoreStatements } from "./restore";
import { checkEditResult, editStatements } from "./adjust";
import { applyVisitorFacts, markVisitorFailed, purgeRemoved } from "./sharecomments";
import { checkIngestResult, dropStaging, ingestedStatement, markUploadFailed } from "./uploads";
import { saveStatus, scannerResult } from "./scanner";

const STALE_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 3;
export const KINDS = ["parse_priors", "faces", "match", "enrich", "parse_note", "group", "ingest_upload", "scenes", "memories", "restore", "view_copy", "scanner", "recopy", "edit"];

type JobRow = { id: string; kind: string; payload: string; attempts: number };

export const jobs = new Hono<HEnv>();

/**
 * A job that will not be retried. A parse: the batch (if still waiting on that context) shows 'failed'.
 * An enrich: its photos that are still running show 'failed'.
 */
async function markJobFailed(db: D1Database, payload: string) {
  try {
    const p = JSON.parse(payload);
    if (p.upload_id) return void await markUploadFailed(db, p.upload_id);
    if (p.restoration_id) return void await markRestoreFailed(db, p.restoration_id);
    if (p.view_of) return; // a viewable copy: asked for again the next time someone opens the original
    if (p.edit_id) return; // edited copies: the photo shows the plain copies, and the photo view asks again after an hour
    if (p.recopy_of) return; // redone copies: the batch page offers them again (the photo still shows the other kind)
    if (p.note_id) return void await markRecordNoteFailed(db, p.note_id);
    if (Array.isArray(p.photo_ids))
      return void await db.prepare("UPDATE photos SET enrich_status = 'failed' WHERE id IN (SELECT value FROM json_each(?)) AND enrich_status = 'running'")
        .bind(JSON.stringify(p.photo_ids)).run();
    if (p.share_comment_id) return void await markVisitorFailed(db, p.share_comment_id);
    if (p.photo_id) return await markNoteFailed(db, p.photo_id, p.context_hash);
    const b = await db.prepare("SELECT context FROM batches WHERE id = ? AND priors_status = 'parsing'").bind(p.batch_id).first<{ context: string }>();
    if (b && (await sha256Hex(b.context)) === p.context_hash)
      await db.prepare("UPDATE batches SET priors_status = 'failed', updated_at = ? WHERE id = ?").bind(Date.now(), p.batch_id).run();
  } catch { /* malformed payload: nothing to mark */ }
}

jobs.post("/next", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const kinds = b?.kinds;
  if (!Array.isArray(kinds) || !kinds.length || !kinds.every((k) => KINDS.includes(k))) return c.json({ error: "invalid kinds" }, 400);
  const db = c.env.DB;
  const now = Date.now();

  // running jobs whose heartbeat went quiet go back to the queue (failed after MAX_ATTEMPTS)
  const { results: stale } = await db.prepare(
    "SELECT id, kind, payload, attempts FROM jobs WHERE status = 'running' AND heartbeat_at < ?",
  ).bind(now - STALE_MS).all<JobRow>();
  for (const s of stale) {
    const dead = s.attempts >= MAX_ATTEMPTS || s.kind === "scanner"; // a scanner command is never run twice (a second flatbed scan)
    const r = await db.prepare(
      `UPDATE jobs SET status = ?, claim_token = NULL, error = 'heartbeat lost', updated_at = ?
       WHERE id = ? AND status = 'running' AND heartbeat_at < ?`,
    ).bind(dead ? "failed" : "queued", now, s.id, now - STALE_MS).run();
    if (dead && r.meta.changes) await markJobFailed(db, s.payload);
  }

  await purgeRemoved(db, now); // removed visitors' comments past 30 days lose their words (at most hourly)

  if (kinds.includes("enrich")) {
    const night = nightOf(c.env.BACKFILL_HOURS_UTC, now); // overnight re-checks (#39), queued before the chunks are made
    await db.batch([...(night ? backfillStatements(db, night, now) : []), recheckStatement(db, now), ...materializeStatements(db, now)]);
  }
  const periodic = [...(kinds.includes("scenes") ? [queueScenes(db, now)] : []), ...(kinds.includes("memories") ? [queueMemories(db, now)] : [])];
  if (periodic.length) await db.batch(periodic);

  // one statement picks and claims the oldest queued job, so two pollers never get the same one
  const token = crypto.randomUUID();
  const marks = kinds.map(() => "?").join(",");
  const job = await db.prepare(
    `UPDATE jobs SET status = 'running', claim_token = ?, heartbeat_at = ?, attempts = attempts + 1, updated_at = ?
     WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND kind IN (${marks})
                   -- one group job at a time, and not within the cooldown after the last one
                   AND NOT (kind = 'group' AND EXISTS (SELECT 1 FROM jobs g WHERE g.kind = 'group'
                     AND (g.status = 'running' OR (g.status = 'done' AND g.updated_at > ?))))
                 ORDER BY created_at, id LIMIT 1)
       AND status = 'queued'
     RETURNING id, kind, payload, claim_token`,
  ).bind(token, now, now, ...kinds, now - GROUP_COOLDOWN_MS).first<{ id: string; kind: string; payload: string; claim_token: string }>();
  if (!job) return c.json({ job: null });
  return c.json({ job: { id: job.id, kind: job.kind, payload: JSON.parse(job.payload), claim_token: job.claim_token } });
});

const tokenOf = async (c: any) => {
  const b: any = await c.req.json().catch(() => null);
  return { b, token: typeof b?.claim_token === "string" ? (b.claim_token as string) : null };
};
const conflict = (c: any) => c.json({ error: "claim_token does not match a running job" }, 409);

jobs.post("/:id/heartbeat", async (c) => {
  const { token } = await tokenOf(c);
  if (!token) return conflict(c);
  const r = await c.env.DB.prepare(
    "UPDATE jobs SET heartbeat_at = ?, updated_at = ? WHERE id = ? AND status = 'running' AND claim_token = ?",
  ).bind(Date.now(), Date.now(), c.req.param("id"), token).run();
  return r.meta.changes ? c.json({ ok: true }) : conflict(c);
});

jobs.post("/:id/fail", async (c) => {
  const { b, token } = await tokenOf(c);
  if (!token) return conflict(c);
  const id = c.req.param("id");
  const job = await c.env.DB.prepare("SELECT payload, attempts FROM jobs WHERE id = ? AND status = 'running' AND claim_token = ?")
    .bind(id, token).first<JobRow>();
  if (!job) return conflict(c);
  const retry = b.retry === true && job.attempts < MAX_ATTEMPTS;
  const error = typeof b.error === "string" ? b.error.slice(0, 2000) : "failed";
  const r = await c.env.DB.prepare(
    "UPDATE jobs SET status = ?, claim_token = NULL, error = ?, updated_at = ? WHERE id = ? AND status = 'running' AND claim_token = ?",
  ).bind(retry ? "queued" : "failed", error, Date.now(), id, token).run();
  if (!r.meta.changes) return conflict(c);
  if (!retry) await markJobFailed(c.env.DB, job.payload);
  return c.json({ ok: true, requeued: retry });
});

jobs.post("/:id/result", async (c) => {
  const { b, token } = await tokenOf(c);
  if (!token) return conflict(c);
  const id = c.req.param("id");
  const db = c.env.DB;
  const job = await db.prepare("SELECT kind, payload FROM jobs WHERE id = ? AND status = 'running' AND claim_token = ?")
    .bind(id, token).first<JobRow>();
  if (!job) return conflict(c);

  const finish = (status: "done" | "failed", result: unknown, error: string | null) =>
    db.prepare(
      "UPDATE jobs SET status = ?, result = ?, error = ?, claim_token = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND claim_token = ?",
    ).bind(status, result === null ? null : JSON.stringify(result), error, Date.now(), id, token);

  if (job.kind === "faces" || job.kind === "match") {
    const reject = async (error: string) => {
      const r = await finish("failed", null, `invalid ${job.kind} result: ${error}`).run();
      return r.meta.changes ? c.json({ error }, 400) : conflict(c);
    };
    if (job.kind === "faces") {
      const photoId = JSON.parse(job.payload).photo_id as string;
      const v = validateFacesResult(b.result);
      if (!v.ok) return reject(v.error);
      const err = await checkFacesResult(db, photoId, v.value);
      if (err) return reject(err);
      const done = await finish("done", { faces: v.value.faces.length, rotation: v.value.rotation }, null).run();
      if (!done.meta.changes) return conflict(c);
      return c.json({ ok: true, applied: await applyFacesResult(db, photoId, v.value) });
    }
    const v = validateMatchResult(b.result);
    if (!v.ok) return reject(v.error);
    const err = await checkMatchResult(db, v.value);
    if (err) return reject(err);
    const done = await finish("done", { updates: v.value.length }, null).run();
    if (!done.meta.changes) return conflict(c);
    await applyMatchResult(db, v.value);
    return c.json({ ok: true, applied: true });
  }

  if (job.kind === "scenes" || job.kind === "memories") {
    const v = job.kind === "scenes" ? validateScenesResult(b.result) : validateMemoriesResult(b.result);
    if (!v.ok) {
      const r = await finish("failed", null, `invalid ${job.kind} result: ${v.error}`).run();
      return r.meta.changes ? c.json({ error: v.error }, 400) : conflict(c);
    }
    const done = await finish("done", { items: v.value?.length ?? null }, null).run();
    if (!done.meta.changes) return conflict(c);
    if (job.kind === "scenes") { if (v.value) await applyScenesResult(db, v.value as any); }
    else return c.json({ ok: true, applied: await applyMemoriesResult(db, v.value as any) });
    return c.json({ ok: true, applied: true });
  }

  if (job.kind === "group") {
    const v = validateGroupResult(b.result);
    if (!v.ok) {
      const r = await finish("failed", null, `invalid group result: ${v.error}`).run();
      return r.meta.changes ? c.json({ error: v.error }, 400) : conflict(c);
    }
    const done = await finish("done", { groups: v.value.length }, null).run();
    if (!done.meta.changes) return conflict(c);
    await applyGroupResult(db, v.value);
    return c.json({ ok: true, applied: true });
  }

  if (job.kind === "scanner") {
    const v = scannerResult(b.result);
    if (!v) {
      const r = await finish("failed", null, "invalid scanner result").run();
      return r.meta.changes ? c.json({ error: "invalid scanner result" }, 400) : conflict(c);
    }
    const [done] = await db.batch([finish("done", { message: v.message }, null), ...(v.status ? [saveStatus(db, v.status)] : [])]);
    return done.meta.changes ? c.json({ ok: true, applied: true }) : conflict(c);
  }

  const pl = JSON.parse(job.payload);
  if (job.kind === "restore" || job.kind === "view_copy") {
    const error = await checkRestoreResult(c.env, job.kind, pl, b.result);
    if (error !== null) {
      const r = await finish("failed", null, `invalid ${job.kind} result: ${error}`).run();
      if (!r.meta.changes) return conflict(c);
      await markJobFailed(db, job.payload);
      return c.json({ error }, 422);
    }
    const made = { width: b.result?.width ?? null, height: b.result?.height ?? null, ...(job.kind === "restore" ? { colours: b.result?.colours ?? null } : {}) };
    const [done] = await db.batch([finish("done", made, null), ...restoreStatements(db, job.kind, pl, b.result)]);
    if (!done.meta.changes) return conflict(c);
    return c.json({ ok: true, applied: await restoreApplied(c.env, job.kind, pl) });
  }
  if (job.kind === "edit") {
    const error = await checkEditResult(c.env, pl, b.result);
    if (error !== null) {
      const r = await finish("failed", null, `invalid edit result: ${error}`).run();
      return r.meta.changes ? c.json({ error }, 422) : conflict(c);
    }
    const [done, shown] = await db.batch([finish("done", { width: b.result.width, height: b.result.height }, null), ...editStatements(db, pl)]);
    return done.meta.changes ? c.json({ ok: true, applied: shown.meta.changes > 0 }) : conflict(c);
  }
  if (job.kind === "recopy") {
    const v = recopyResult(b.result, pl.media);
    if (!v) {
      const r = await finish("failed", null, "invalid recopy result").run();
      return r.meta.changes ? c.json({ error: "invalid recopy result" }, 422) : conflict(c);
    }
    const [done] = await db.batch([finish("done", { media: v.media }, null), ...recopyStatements(db, pl.recopy_of, v)]);
    return done.meta.changes ? c.json({ ok: true, applied: true }) : conflict(c);
  }
  if (job.kind === "ingest_upload") {
    const error = await checkIngestResult(db, b.result);
    if (error !== null) {
      const r = await finish("failed", null, `invalid ingest result: ${error}`).run();
      if (!r.meta.changes) return conflict(c);
      await markJobFailed(db, job.payload);
      return c.json({ error }, 422);
    }
    const [done] = await db.batch([finish("done", { photo_id: b.result.photo_id }, null), ingestedStatement(db, pl.upload_id, id, b.result.photo_id)]);
    if (!done.meta.changes) return conflict(c);
    await dropStaging(db, c.env.BUCKET, pl.upload_id);
    return c.json({ ok: true, applied: true });
  }
  if (job.kind === "parse_note") {
    const v = validateProposals(b.result);
    const error = v.ok ? await checkProposals(db, v.value) : v.error;
    if (error !== null || !v.ok) {
      const r = await finish("failed", null, `invalid parse_note result: ${error}`).run();
      if (!r.meta.changes) return conflict(c);
      await markJobFailed(db, job.payload);
      return c.json({ error }, 422);
    }
    const done = await finish("done", { proposals: v.value.length }, null).run();
    if (!done.meta.changes) return conflict(c);
    return c.json({ ok: true, applied: await storeProposals(db, pl.note_id, v.value) });
  }
  if (job.kind === "enrich") {
    const v = validateEnrichResult(b.result, pl.photo_ids);
    const error = v.ok ? await checkEnrichResult(db, v.value) : v.error;
    if (error !== null || !v.ok) {
      const r = await finish("failed", null, `invalid enrich result: ${error}`).run();
      if (!r.meta.changes) return conflict(c);
      await markJobFailed(db, job.payload);
      return c.json({ error }, 422);
    }
    // apply and finish in one D1 batch: a failed apply leaves the job running, so its photos are never stranded
    const applied = await applyEnrichResult(db, { id, token }, pl.photo_ids, v.value,
      finish("done", { photos: v.value.photos.length, model: v.value.model }, null));
    return applied ? c.json({ ok: true, applied }) : conflict(c);
  }
  const v = validatePriors(b.result);
  if (!v.ok) {
    const r = await finish("failed", null, `invalid priors: ${v.error}`).run();
    if (!r.meta.changes) return conflict(c);
    await markJobFailed(db, job.payload);
    return c.json({ error: v.error }, 422);
  }
  const done = await finish("done", v.value, null).run();
  if (!done.meta.changes) return conflict(c);
  // a visitor's comment on a shared album (lane Q): its facts wait as proposals
  if (pl.share_comment_id) return c.json({ ok: true, applied: await applyVisitorFacts(db, pl.share_comment_id, pl.context_hash, v.value, id) });
  if (pl.photo_id) return c.json({ ok: true, applied: await applyNote(db, pl.photo_id, pl.context_hash, v.value, pl.creator ?? "") });

  // apply only if the context is still the one that was parsed and a person has not edited the priors since
  const batch = await db.prepare("SELECT context, priors_status FROM batches WHERE id = ?")
    .bind(pl.batch_id).first<{ context: string; priors_status: string }>();
  if (!batch || batch.priors_status === "edited" || (await sha256Hex(batch.context)) !== pl.context_hash)
    return c.json({ ok: true, applied: false });
  await db.batch([
    db.prepare("UPDATE batches SET priors = ?, priors_status = 'ready', updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(v.value), Date.now(), pl.batch_id),
    ...(await batchContextStatements(db, pl.batch_id, v.value, batch.context, undefined, new Linker(db, pl.creator || "system", true))),
    queueMatch(db),
  ]);
  return c.json({ ok: true, applied: true });
});
