import { priorFields } from "./batches";
import { queueMatch } from "./faces";
import { type Priors, sha256Hex } from "./priors";
import { markStale } from "./shown";
import { Linker, whereOf } from "./records";
import { newId } from "./ulid";
import { notFlagged } from "./visibility";

/**
 * Per-photo notes. The note is read by the same parse_priors job as a batch context (payload carries
 * photo_id instead of batch_id). Facts read from it are assertions with source 'user', locked = 0:
 * they outrank batch_context, and a field a person locked is never touched.
 */
export const MAX_NOTE = 2000;

const supersedeNoteFacts = (db: D1Database, photoId: string) =>
  db.prepare(
    `UPDATE assertions SET status = 'superseded'
     WHERE subject_type = 'photo' AND subject_id = ? AND source = 'user' AND locked = 0 AND status != 'superseded'`,
  ).bind(photoId);

/**
 * Statements that save a note (null clears it) and queue reading it. With `prev`, the note is written only if it is
 * still `prev` (compare-and-set): the caller checks the first statement's changes and retries on 0. The other
 * statements are harmless then: the note that won is being read anew, and a job for a note that lost is ignored.
 */
export async function noteStatements(db: D1Database, photoId: string, note: string | null, creator: string, prev?: string | null) {
  const now = Date.now();
  // facts read from the old note go now, so the photo never shows facts its note no longer says
  const common = [supersedeNoteFacts(db, photoId), queueMatch(db), markStale(db, "id = ?", photoId)];
  if (note === null) return [db.prepare("UPDATE photos SET note = NULL, note_status = NULL WHERE id = ?").bind(photoId), ...common];
  // the AI does not read a hidden or sensitive photo (#17, #20), its note included: saved, not read
  if (!(await db.prepare(`SELECT 1 AS x FROM photos WHERE id = ? AND ${notFlagged("photos")}`).bind(photoId).first()))
    return [db.prepare("UPDATE photos SET note = ?, note_status = NULL WHERE id = ?").bind(note, photoId), ...common];
  const payload = { photo_id: photoId, context: note, context_hash: await sha256Hex(note), creator };
  return [
    prev === undefined
      ? db.prepare("UPDATE photos SET note = ?, note_status = 'parsing' WHERE id = ?").bind(note, photoId)
      : db.prepare("UPDATE photos SET note = ?, note_status = 'parsing' WHERE id = ? AND note IS ?").bind(note, photoId, prev),
    ...common,
    db.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'parse_priors', 'queued', ?, ?, ?)")
      .bind(newId(), JSON.stringify(payload), now, now),
  ];
}

/** The photo's note, if it is still the one that was parsed and still waiting. */
async function waitingNote(db: D1Database, photoId: string, hash: string) {
  const p = await db.prepare("SELECT note FROM photos WHERE id = ? AND note_status = 'parsing'").bind(photoId).first<{ note: string }>();
  return p && (await sha256Hex(p.note)) === hash ? p.note : null;
}

export async function markNoteFailed(db: D1Database, photoId: string, hash: string) {
  if ((await waitingNote(db, photoId, hash)) !== null)
    await db.prepare("UPDATE photos SET note_status = 'failed' WHERE id = ?").bind(photoId).run();
}

/** Write the facts read from a note. Returns false when the note changed since it was queued. */
export async function applyNote(db: D1Database, photoId: string, hash: string, priors: Priors, creator: string) {
  if ((await waitingNote(db, photoId, hash)) === null) return false;
  const now = Date.now();
  const stmts = [supersedeNoteFacts(db, photoId)];
  const link = new Linker(db, creator || "system", true);
  const where = await whereOf(db, photoId, priors.date_earliest, priors.date_latest);
  for (const [field, value, evidence] of priorFields(priors)) {
    const ref = await link.ref(field, value, where); // place and event link to records (M5)
    stmts.push(
      db.prepare(
        `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, inputs_hash, created_by, created_at, ref_id)
         SELECT 'photo', ?, ?, ?, 'user', NULL, ?, 'proposed', 0, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM assertions a WHERE a.subject_type = 'photo' AND a.subject_id = ?
                           AND a.field = ? AND a.locked = 1 AND a.status NOT IN ('superseded','rejected'))`,
      ).bind(photoId, field, JSON.stringify(value), JSON.stringify(evidence ? [evidence] : []), hash, creator, now, ref, photoId, field),
    );
  }
  stmts.push(...link.stmts);
  stmts.push(db.prepare("UPDATE photos SET note_status = 'parsed' WHERE id = ?").bind(photoId), queueMatch(db), markStale(db, "id = ?", photoId));
  await db.batch(stmts);
  return true;
}
