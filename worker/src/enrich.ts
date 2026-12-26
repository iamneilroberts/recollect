// M3 enrichment: the `enrich` job (materialize, context, result), and the browser routes for fields, re-checks and
// changes to confirm. The contract is docs/summaries/m3-plan.md "Build contract".
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { withFamily } from "./family";
import { validDate } from "./priors";
import { confirmRefsOf, getEvent, getPlace, Linker, parseList, whereOf } from "./records";
import { originsOf } from "./sharecomments";
import { liveAssertions, resolve, type Shown, shownValues, SOURCE_RANK } from "./shown";
import { isSensitive, notFlagged, notHidden } from "./visibility";
import { AUTO_T, openRuns, photoFixes } from "./backfill";
import { MEMBER, NAME } from "./goals";
import { logEdits } from "./activity";

const ID_RE = /^[0-9A-Z]{26}$/;
export const CHUNK = 10;
export const QUIET_MS = 2 * 60 * 1000;
const MAX_IDS = 500;

// ---- field rules (shared by Claude's result and a person's edit) ----

const BAD = Symbol("bad");
type Rule = (v: unknown) => unknown; // the normalized value, null for "no opinion", or BAD

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
/** A string of at most `max`; trimmed, and an empty one is no opinion. */
const text = (max: number): Rule => (v) => (typeof v === "string" && v.length <= max ? v.trim() || null : BAD);
const oneOf = (list: string[]): Rule => (v) => (typeof v === "string" && list.includes(v) ? v : BAD);
const strings = (n: number, max: number): Rule => (v) =>
  Array.isArray(v) && v.length <= n && v.every((s) => typeof s === "string" && s.length <= max) ? (v.length ? v : null) : BAD;
const PLACE_KEYS = ["name", "city", "state", "country"];
const place: Rule = (v) => {
  if (!isObj(v) || !onlyKeys(v, PLACE_KEYS)) return BAD;
  const out: Record<string, string | null> = {};
  for (const k of PLACE_KEYS) {
    const s = v[k] === undefined || v[k] === null ? null : text(200)(v[k]);
    if (s === BAD) return BAD;
    out[k] = s as string | null;
  }
  return PLACE_KEYS.some((k) => out[k] !== null) ? out : null;
};

export const FIELDS: Record<string, Rule> = {
  category: oneOf(["candid people", "posed group", "portrait", "baby or child", "event", "scenery", "building", "vehicle", "pet or animal", "document or other"]),
  caption: text(300),
  description: text(1200),
  date_earliest: (v) => (validDate(v) ? v : BAD),
  date_latest: (v) => (validDate(v) ? v : BAD),
  date_precision: oneOf(["day", "month", "season", "year", "range", "decade"]),
  place,
  event: text(200),
  occasion: oneOf(["Christmas", "Easter", "Thanksgiving", "birthday", "wedding", "graduation", "vacation", "reunion", "funeral", "holiday other", "none"]),
  setting: oneOf(["indoor", "outdoor"]),
  scene: text(100),
  tags: strings(20, 50),
  visible_text: text(2000),
  back_text: text(2000),
  color_type: oneOf(["black-and-white", "toned", "hand-tinted", "color"]),
  has_date_stamp: (v) => (typeof v === "boolean" ? v : BAD),
  open_questions: strings(5, 300),
};
/** Fields where a re-run replaces an AI value nobody accepted instead of asking. */
const FREE_TEXT = new Set(["caption", "description", "tags", "visible_text", "back_text", "scene", "open_questions"]);

type Entry = { value: unknown; confidence: number; evidence: string[] };
export type EnrichResult = { model: string | null; photos: { id: string; fields: Record<string, Entry> }[] };
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/** Strict: unknown keys, unknown fields, ids outside the job, and bad values are refused. Null values are dropped. */
export function validateEnrichResult(r: unknown, jobIds: string[]): Result<EnrichResult> {
  const bad = (error: string) => ({ ok: false as const, error });
  if (!isObj(r) || !onlyKeys(r, ["model", "photos"]) || !Array.isArray(r.photos)) return bad("result must be {model, photos}");
  if (!(r.model === undefined || r.model === null || (typeof r.model === "string" && r.model.length <= 100))) return bad("bad model");
  const seen = new Set<string>();
  const photos: EnrichResult["photos"] = [];
  for (const p of r.photos) {
    if (!isObj(p) || !onlyKeys(p, ["id", "fields"]) || !isObj(p.fields)) return bad("photo must be {id, fields}");
    if (typeof p.id !== "string" || !jobIds.includes(p.id)) return bad("photo id is not in this job");
    if (seen.has(p.id)) return bad("duplicate photo id");
    seen.add(p.id);
    const fields: Record<string, Entry> = {};
    for (const [f, e] of Object.entries(p.fields)) {
      if (!FIELDS[f]) return bad(`unknown field ${f}`);
      if (!isObj(e) || !onlyKeys(e, ["value", "confidence", "evidence"])) return bad(`${f} must be {value, confidence, evidence}`);
      if (e.value === null || e.value === undefined) continue;
      const value = FIELDS[f](e.value);
      if (value === BAD) return bad(`bad ${f}`);
      if (typeof e.confidence !== "number" || !(e.confidence >= 0 && e.confidence <= 1)) return bad(`${f} confidence must be 0..1`);
      const ev = e.evidence ?? [];
      if (!Array.isArray(ev) || ev.length > 5 || !ev.every((s) => typeof s === "string" && s.length <= 300)) return bad(`bad ${f} evidence`);
      if (value !== null) fields[f] = { value, confidence: e.confidence, evidence: ev };
    }
    const lo = fields.date_earliest?.value as string | undefined;
    const hi = fields.date_latest?.value as string | undefined;
    if (!lo !== !hi) return bad("date_earliest and date_latest come together");
    if (lo && hi && lo > hi) return bad("date_earliest is after date_latest");
    photos.push({ id: p.id, fields });
  }
  return { ok: true, value: { model: (r.model as string | null | undefined) ?? null, photos } };
}

/** back_text only for a photo that has a back. */
export async function checkEnrichResult(db: D1Database, res: EnrichResult): Promise<string | null> {
  const withBack = res.photos.filter((p) => p.fields.back_text).map((p) => p.id);
  if (!withBack.length) return null;
  const { results } = await db.prepare(
    "SELECT back_of FROM photos WHERE back_of IN (SELECT value FROM json_each(?)) AND status = 'ready' AND discarded = 0",
  ).bind(JSON.stringify(withBack)).all<{ back_of: string }>();
  const has = new Set(results.map((r) => r.back_of));
  return withBack.every((id) => has.has(id)) ? null : "back_text for a photo without a back";
}

// ---- apply ----

const canon = (v: unknown) => JSON.stringify(v);
const lc = (s: unknown) => (typeof s === "string" ? s.trim().toLowerCase() : null);
/** The new place keeps every part the shown place has (it may add parts): equal or a refinement. */
const placeAgrees = (n: any, s: any) => isObj(n) && isObj(s) && PLACE_KEYS.every((k) => !lc(s[k]) || lc(n[k]) === lc(s[k]));

/** 1 = hold for confirmation, 0 = apply now. `shown` is the value showing before this run. */
function pendingOf(field: string, value: unknown, shown: Shown | undefined): 0 | 1 {
  if (!shown || canon(value) === canon(shown.value)) return 0;
  if (shown.source === "claude" && FREE_TEXT.has(field)) return 0; // an AI value nobody accepted
  if (field === "place" && placeAgrees(value, shown.value)) return 0;
  return 1;
}

/** Dates go together: a range inside the shown range (a shown range missing an end is open there) is a refinement. */
function datePending(fields: Record<string, Entry>, shown: Record<string, Shown>): 0 | 1 {
  const lo = shown.date_earliest?.value, hi = shown.date_latest?.value;
  return (typeof lo !== "string" || (fields.date_earliest.value as string) >= lo) &&
    (typeof hi !== "string" || (fields.date_latest.value as string) <= hi) ? 0 : 1;
}

/**
 * A night's re-check (#39) of one photo: per field "skip" (unchanged, AI text already there, or a value a person kept
 * the shown one over), "auto" (a change at or above AUTO_T where nothing locked or outranking Claude holds the field:
 * applied now and recorded so it can be undone) or "ask" (held in Changes to check). The dates decide as a pair (a
 * lock on either end makes the pair ask), and the precision with them.
 */
function nightPlan(id: string, fields: Record<string, Entry>, shown: Record<string, Shown>, higher: Set<string>, kept: Set<string>) {
  const out = new Map<string, "skip" | "auto" | "ask">();
  const same = (f: string) => !!shown[f] && canon(shown[f].value) === canon(fields[f].value);
  const decide = (fs: string[], keptIt: boolean) => {
    const conf = Math.min(...fs.map((f) => fields[f].confidence));
    const d = fs.every(same) || fs.some((f) => shown[f] && FREE_TEXT.has(f)) || keptIt ? "skip"
      : conf >= AUTO_T && !fs.some((f) => higher.has(`${id}|${f}`)) ? "auto" : "ask";
    for (const f of fs) out.set(f, d);
  };
  if (fields.date_earliest) {
    decide(["date_earliest", "date_latest"], kept.has(`${id}|dates|${canon(fields.date_earliest.value)}|${canon(fields.date_latest.value)}`));
    // precision goes with a changed range; with the range unchanged it decides on its own
    if (fields.date_precision && out.get("date_earliest") !== "skip") out.set("date_precision", out.get("date_earliest")!);
  }
  for (const f of Object.keys(fields)) if (!out.has(f)) decide([f], kept.has(`${id}|${f}|${canon(fields[f].value)}`));
  return out;
}

/**
 * Apply rules: a locked field is skipped; a field with nothing shown, the same value, a refinement, or (free text)
 * an AI value nobody accepted gets the new value at once; anything else is held as pending. Pending is decided against
 * the value showing before this run. An older waiting Claude change for the field is always superseded; older
 * unlocked Claude values only when the new one applies at once, so a shown value stays while a change waits.
 * A value that would wait but that a person already kept the shown value over ("keep") is not asked about again
 * (dates as a pair). Photos of the job missing from the result are marked failed. A photo a night queued for a
 * re-check follows nightPlan instead, and its checked_at is set.
 * `finish` marks the job done in the same D1 batch, and every write requires the job still to be claimed by `token`,
 * so a failed apply leaves the job running (retried or failed by the job rules) and a lost claim applies nothing.
 * Returns null when the claim was lost.
 */
export async function applyEnrichResult(db: D1Database, job: { id: string; token: string }, jobIds: string[], res: EnrichResult, finish: D1PreparedStatement) {
  const ids = res.photos.map((p) => p.id);
  const [live, rej] = await Promise.all([
    liveAssertions(db, ids),
    db.prepare("SELECT subject_id, field, value, job_id FROM assertions WHERE subject_type = 'photo' AND status = 'rejected' AND subject_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(ids)).all<{ subject_id: string; field: string; value: string; job_id: string | null }>(),
  ]);
  const kept = new Set<string>(); // photo|field|value, and photo|dates|earliest|latest for a pair from one run
  const keptDates = new Map<string, Record<string, string>>();
  for (const r of rej.results) {
    kept.add(`${r.subject_id}|${r.field}|${r.value}`);
    if (r.field === "date_earliest" || r.field === "date_latest") {
      const k = `${r.subject_id}|${r.job_id}`;
      keptDates.set(k, { ...keptDates.get(k), [r.field]: r.value });
    }
  }
  for (const [k, d] of keptDates) if (d.date_earliest && d.date_latest) kept.add(`${k.split("|")[0]}|dates|${d.date_earliest}|${d.date_latest}`);
  const shownAll = resolve(live);
  const lockedSet = new Set(live.filter((a) => a.locked).map((a) => `${a.subject_id}|${a.field}`));
  const runs = await openRuns(db, ids, Date.now());
  const higher = new Set(live.filter((a) => a.locked || (SOURCE_RANK[a.source] ?? 9) < SOURCE_RANK.claude).map((a) => `${a.subject_id}|${a.field}`));
  const fixes: { run: string; p: string; f: string; o: string; v: string; ids: number[]; c: number; e: string }[] = [];
  const supersede: { p: string; f: string; pe: number }[] = [];
  const insert: { p: string; f: string; v: string; c: number; e: string; pe: number; r: string | null }[] = [];
  const claimed = (i: number, t: number) => `EXISTS (SELECT 1 FROM jobs WHERE id = ?${i} AND status = 'running' AND claim_token = ?${t})`;
  // Claude's places and events link to records; a new record it causes is a proposal (M5)
  const link = new Linker(db, "claude", false, { sql: "EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'running' AND claim_token = ?)", args: [job.id, job.token] });
  const { results: batchRows } = await db.prepare("SELECT id, batch_id FROM photos WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<{ id: string; batch_id: string }>();
  const batchOf = new Map(batchRows.map((r) => [r.id, r.batch_id]));
  for (const p of res.photos) {
    const shown = shownAll.get(p.id) ?? {};
    const where = { batch: batchOf.get(p.id) ?? null, lo: (p.fields.date_earliest?.value ?? shown.date_earliest?.value) as string | null, hi: (p.fields.date_latest?.value ?? shown.date_latest?.value) as string | null };
    const dates = p.fields.date_earliest ? datePending(p.fields, shown) : null;
    // a value a person turned down is not offered again when it would wait, or when nothing shows (an undone night fix)
    const datesKept = dates !== null && (dates === 1 || (!shown.date_earliest && !shown.date_latest)) && kept.has(`${p.id}|dates|${canon(p.fields.date_earliest.value)}|${canon(p.fields.date_latest.value)}`);
    const run = runs.get(p.id);
    const plan = run ? nightPlan(p.id, p.fields, shown, higher, kept) : null;
    for (const [f, e] of Object.entries(p.fields)) {
      if (lockedSet.has(`${p.id}|${f}`)) continue;
      const isDate = f === "date_earliest" || f === "date_latest" || (f === "date_precision" && dates !== null);
      let pe = isDate ? dates! : pendingOf(f, e.value, shown[f]);
      if (plan) {
        const d = plan.get(f);
        if (d === "skip") continue;
        pe = d === "auto" ? 0 : 1;
        if (!pe) fixes.push({
          run: run!, p: p.id, f, o: JSON.stringify(shown[f]?.value ?? null), v: JSON.stringify(e.value), c: e.confidence, e: JSON.stringify(e.evidence),
          ids: live.filter((a) => a.subject_id === p.id && a.field === f && a.source === "claude" && !a.locked).map((a) => a.id),
        });
      } else if (isDate ? datesKept : (pe || !shown[f]) && kept.has(`${p.id}|${f}|${canon(e.value)}`)) continue;
      supersede.push({ p: p.id, f, pe });
      insert.push({ p: p.id, f, v: JSON.stringify(e.value), c: e.confidence, e: JSON.stringify(e.evidence), pe, r: await link.ref(f, e.value, where) });
    }
  }
  const now = Date.now();
  const missing = jobIds.filter((id) => !ids.includes(id));
  const out = await db.batch([
    ...link.stmts,
    db.prepare(
      `UPDATE assertions SET status = 'superseded', pending = 0
       WHERE subject_type = 'photo' AND source = 'claude' AND locked = 0 AND status = 'proposed'
         AND id NOT IN (SELECT assertion_id FROM share_comment_facts) -- a visitor's fact waits for a member, not a re-run
         AND EXISTS (SELECT 1 FROM json_each(?1) j WHERE json_extract(j.value, '$.p') = assertions.subject_id
                     AND json_extract(j.value, '$.f') = assertions.field AND (json_extract(j.value, '$.pe') = 0 OR assertions.pending = 1))
         AND ${claimed(2, 3)}`,
    ).bind(JSON.stringify(supersede), job.id, job.token),
    db.prepare(
      `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, model, job_id, pending, created_at, ref_id)
       SELECT 'photo', json_extract(j.value, '$.p'), json_extract(j.value, '$.f'), json_extract(j.value, '$.v'), 'claude',
              json_extract(j.value, '$.c'), json_extract(j.value, '$.e'), 'proposed', 0, ?2, ?3, json_extract(j.value, '$.pe'), ?4, json_extract(j.value, '$.r')
       FROM json_each(?1) j
       WHERE NOT EXISTS (SELECT 1 FROM assertions a WHERE a.subject_type = 'photo' AND a.subject_id = json_extract(j.value, '$.p')
                         AND a.field = json_extract(j.value, '$.f') AND a.locked = 1 AND a.status NOT IN ('superseded','rejected'))
         AND ${claimed(3, 5)}`,
    ).bind(JSON.stringify(insert), res.model, job.id, now, job.token),
    // enrich_stale is left alone: it was cleared when the job started, so a flag set during the run survives.
    // A photo a note (M5) asked to re-check after this job started goes back to the queue, to be read with the new facts.
    db.prepare(
      `UPDATE photos SET enriched_at = ?1, enrich_status = CASE WHEN enrich_stale = 1 AND EXISTS (
           SELECT 1 FROM note_photos np JOIN notes n ON n.id = np.note_id
           WHERE np.photo_id = photos.id AND np.how = 'recheck' AND n.applied_at >= (SELECT created_at FROM jobs WHERE id = ?3)) THEN 'queued' ELSE 'done' END
       WHERE id IN (SELECT value FROM json_each(?2)) AND back_of IS NULL AND ${claimed(3, 4)}`,
    ).bind(now, JSON.stringify(ids), job.id, job.token),
    db.prepare(
      `UPDATE photos SET enrich_status = CASE WHEN ${notFlagged("photos")} THEN 'failed' ELSE NULL END
       WHERE id IN (SELECT value FROM json_each(?1)) AND enrich_status = 'running' AND ${claimed(2, 3)}`,
    ).bind(JSON.stringify(missing), job.id, job.token),
    // a night's fixes (#39), each tied to the assertion this run just wrote
    db.prepare(
      `INSERT INTO auto_fixes (run_id, photo_id, field, old_value, new_value, old_ids, new_id, confidence, evidence, created_at)
       SELECT json_extract(j.value, '$.run'), json_extract(j.value, '$.p'), json_extract(j.value, '$.f'), json_extract(j.value, '$.o'),
              json_extract(j.value, '$.v'), json_extract(j.value, '$.ids'),
              (SELECT MAX(a.id) FROM assertions a WHERE a.subject_type = 'photo' AND a.subject_id = json_extract(j.value, '$.p')
                 AND a.field = json_extract(j.value, '$.f') AND a.source = 'claude' AND a.job_id = ?2 AND a.pending = 0),
              json_extract(j.value, '$.c'), json_extract(j.value, '$.e'), ?4
       FROM json_each(?1) j WHERE ${claimed(2, 3)}`,
    ).bind(JSON.stringify(fixes), job.id, job.token, now),
    db.prepare(`UPDATE backfill_photos SET checked_at = ?1 WHERE checked_at IS NULL AND run_id = json_extract(?2, '$.' || photo_id) AND ${claimed(3, 4)}`)
      .bind(now, JSON.stringify(Object.fromEntries(runs)), job.id, job.token),
    finish,
  ]);
  if (!out[out.length - 1].meta.changes) return null;
  return { fields: insert.length, pending: insert.filter((r) => r.pe).length };
}

// ---- jobs ----

/**
 * Turn queued photos into enrich jobs of up to 10 per batch, in seq order. A short chunk waits until the batch has
 * had no new photo arrive (by the Worker's clock) for 2 minutes. Starting a photo clears its stale flag: the run
 * reads the current context. One D1 batch, so concurrent pollers never put a photo in two jobs.
 * (CHUNK is inlined: D1 binds numbers as REAL, which would make the division fractional.)
 */
export const materializeStatements = (db: D1Database, now: number) => [
  db.prepare(
    `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
     SELECT 'enrich-' || ?1 || '-' || q.batch_id || '-' || printf('%04d', q.chunk) || '-' || lower(hex(randomblob(4))), 'enrich', 'queued',
            json_object('photo_ids', json_group_array(q.id ORDER BY q.seq, q.id), 'batch_id', q.batch_id), ?1, ?1
     FROM (SELECT id, batch_id, seq, (ROW_NUMBER() OVER (PARTITION BY batch_id ORDER BY seq, id) - 1) / ${CHUNK} AS chunk
           FROM photos WHERE enrich_status = 'queued' AND status = 'ready' AND discarded = 0 AND back_of IS NULL AND ${notFlagged("photos")}) q
     GROUP BY q.batch_id, q.chunk
     HAVING COUNT(*) = ${CHUNK} OR (SELECT MAX(COALESCE(s.ready_at, s.created_at)) FROM photos s WHERE s.batch_id = q.batch_id) < ?2`,
  ).bind(now, now - QUIET_MS),
  db.prepare(
    `UPDATE photos SET enrich_status = 'running', enrich_stale = 0
     WHERE enrich_status = 'queued' AND id IN (SELECT j.value FROM jobs, json_each(jobs.payload, '$.photo_ids') j
                                              WHERE jobs.kind = 'enrich' AND jobs.status = 'queued' AND jobs.created_at = ?)`,
  ).bind(now),
];

/** Out-of-date photos (a face named, family or a note changed what Claude would be told) that no one has touched for
 *  RECHECK_QUIET_MS go back to the queue on their own, oldest first, while fewer than RECHECK_MAX photos are queued or
 *  running, so a family tree import doesn't start hundreds of reads at once. */
export const RECHECK_QUIET_MS = 10 * 60_000;
export const RECHECK_MAX = 40;
export const recheckStatement = (db: D1Database, now: number) => db.prepare(
  `UPDATE photos SET enrich_status = 'queued'
   WHERE id IN (SELECT id FROM photos WHERE enrich_stale = 1 AND enrich_status = 'done' AND enrich_stale_at < ?1
                  AND status = 'ready' AND discarded = 0 AND back_of IS NULL AND ${notFlagged("photos")}
                ORDER BY enrich_stale_at, id
                LIMIT MAX(0, ${RECHECK_MAX} - (SELECT COUNT(*) FROM photos WHERE enrich_status IN ('queued','running'))))`,
).bind(now - RECHECK_QUIET_MS);

export const enrichAgent = new Hono<HEnv>();

const NEIGHBOUR_FIELDS = ["caption", "date_earliest", "date_latest", "place", "event"];

enrichAgent.get("/enrich/context", async (c) => {
  const ids = [...new Set((c.req.query("ids") ?? "").split(",").filter(Boolean))];
  if (!ids.length || ids.length > CHUNK || !ids.every((x) => ID_RE.test(x))) return c.json({ error: "ids must be 1..10 photo ids" }, 400);
  const db = c.env.DB;
  const { results: all } = await db.prepare(
    `SELECT id, batch_id, seq, rotation, copies_v, note, media, ${notFlagged("photos")} AS readable FROM photos
     WHERE id IN (SELECT value FROM json_each(?)) AND status = 'ready' ORDER BY batch_id, seq`,
  ).bind(JSON.stringify(ids)).all<any>();
  if (all.length !== ids.length) return c.json({ error: "not found" }, 404);
  // hidden or sensitive (#17, #20): the AI does not read it, so it is left out of the context; the daemon skips it
  const photos = all.filter((p) => p.readable);
  const readable = photos.map((p) => p.id as string);
  const sel = JSON.stringify(readable);
  const batchIds = JSON.stringify([...new Set(photos.map((p) => p.batch_id as string))]);
  const [backs, faces, batchRows, neighbours] = await Promise.all([
    db.prepare("SELECT id, back_of, rotation, copies_v FROM photos WHERE back_of IN (SELECT value FROM json_each(?)) AND status = 'ready' AND discarded = 0")
      .bind(sel).all<any>(),
    db.prepare(
      `SELECT f.photo_id, pe.display_name AS name, f.x, f.y, f.w, f.h FROM faces f JOIN people pe ON pe.id = f.person_id
       WHERE f.photo_id IN (SELECT value FROM json_each(?)) AND f.status = 'confirmed' ORDER BY f.photo_id, f.x, f.id`,
    ).bind(sel).all<any>(),
    db.prepare("SELECT id, title, context, priors FROM batches WHERE id IN (SELECT value FROM json_each(?))").bind(batchIds).all<any>(),
    // up to 6 front photos per batch nearest by seq to the chunk, not in it
    db.prepare(
      `SELECT id, seq FROM (
         SELECT n.id, n.seq, ROW_NUMBER() OVER (PARTITION BY n.batch_id ORDER BY
           (SELECT MIN(ABS(n.seq - c.seq)) FROM photos c WHERE c.id IN (SELECT value FROM json_each(?1)) AND c.batch_id = n.batch_id), n.seq) AS rn
         FROM photos n WHERE n.batch_id IN (SELECT value FROM json_each(?2)) AND n.status = 'ready' AND n.discarded = 0
           AND n.back_of IS NULL AND ${notFlagged("n")} AND n.id NOT IN (SELECT value FROM json_each(?1)))
       WHERE rn <= 6 ORDER BY seq`,
    ).bind(sel, batchIds).all<{ id: string; seq: number }>(),
  ]);
  const batches: Record<string, unknown> = {};
  const priorNames: string[] = [];
  for (const b of batchRows.results) {
    const priors = b.priors ? JSON.parse(b.priors) : null;
    for (const p of priors?.people ?? []) priorNames.push(p.name);
    batches[b.id] = { title: b.title, context: b.context, priors };
  }
  const { results: peopleRows } = await db.prepare(
    `SELECT id, display_name AS name, relation_to_me AS relation, birth_year, death_year FROM people
     WHERE id IN (SELECT person_id FROM faces WHERE photo_id IN (SELECT value FROM json_each(?1)) AND status = 'confirmed')
        OR lower(display_name) IN (SELECT lower(value) FROM json_each(?2)) OR lower(full_name) IN (SELECT lower(value) FROM json_each(?2))
     ORDER BY display_name COLLATE NOCASE, id`,
  ).bind(sel, JSON.stringify(priorNames)).all<any>();
  const people = await withFamily(db, peopleRows);
  const shown = await shownValues(db, [...readable, ...neighbours.results.map((n) => n.id)]);
  // the place and event records the chunk's photos show (M5): notes, aliases and event dates are evidence too
  const refs = (f: string) => JSON.stringify([...new Set(readable.map((id) => shown.get(id)?.[f]?.ref_id).filter(Boolean))]);
  const [pls, evs] = await Promise.all([
    db.prepare("SELECT id, name, aliases, address, city, state, country, notes FROM places WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id").bind(refs("place")).all<any>(),
    db.prepare(
      `SELECT e.id, e.name, e.aliases, e.date_earliest, e.date_latest, p.name AS place, e.notes FROM events e LEFT JOIN places p ON p.id = e.place_id
       WHERE e.id IN (SELECT value FROM json_each(?)) ORDER BY e.id`,
    ).bind(refs("event")).all<any>(),
  ]);
  const withAliases = (r: any) => ({ ...r, aliases: parseList(r.aliases) });
  return c.json({
    batches,
    people,
    records: { places: pls.results.map(withAliases), events: evs.results.map(withAliases) },
    photos: photos.map((p) => {
      const back = backs.results.find((b) => b.back_of === p.id);
      const known: Record<string, unknown> = {};
      for (const [f, s] of Object.entries(shown.get(p.id) ?? {})) known[f] = { value: s.value, source: s.source, locked: s.locked };
      return {
        id: p.id, batch_id: p.batch_id, seq: p.seq, rotation: p.rotation, copies_v: p.copies_v,
        back: back ? { id: back.id, rotation: back.rotation, copies_v: back.copies_v } : null,
        note: p.note,
        media: p.media ?? "print", // a document, a negative, a digital photo... (#5, #6)
        known,
        named_faces: faces.results.filter((f) => f.photo_id === p.id).map(({ photo_id, ...f }) => f),
      };
    }),
    neighbours: neighbours.results.map((n) => {
      const s = shown.get(n.id) ?? {};
      return { id: n.id, seq: n.seq, ...Object.fromEntries(NEIGHBOUR_FIELDS.map((f) => [f, s[f]?.value ?? null])) };
    }),
  });
});

// ---- browser ----

/** Photo detail additions: the shown value per field, the changes waiting, and where enrichment stands. */
export async function enrichDetail(db: D1Database, photoId: string) {
  const [shownMap, pend, st, auto_fixes] = await Promise.all([
    shownValues(db, [photoId]),
    db.prepare("SELECT id AS assertion_id, field, value, evidence FROM assertions WHERE subject_type = 'photo' AND subject_id = ? AND pending = 1 AND status = 'proposed' ORDER BY id")
      .bind(photoId).all<any>(),
    db.prepare("SELECT enrich_status, enriched_at, enrich_stale FROM photos WHERE id = ?").bind(photoId).first<any>(),
    photoFixes(db, photoId),
  ]);
  const shown = shownMap.get(photoId) ?? {};
  // a value read from a visitor's comment on a shared album says so (lane Q); a locked one names the member who typed
  // or accepted it, for its "✓ Kat" chip (#5; whose it is follows photoCredits)
  const [origins, by] = await Promise.all([
    originsOf(db, [...Object.values(shown).map((s) => s.assertion_id), ...pend.results.map((a) => a.assertion_id)]),
    db.prepare(`SELECT a.id, ${NAME} AS name FROM assertions a ${MEMBER("CASE WHEN a.source = 'user' THEN a.created_by ELSE a.accepted_by END")}
                WHERE a.locked = 1 AND a.id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(Object.values(shown).map((s) => s.assertion_id))).all<{ id: number; name: string }>()
      .then((r) => new Map(r.results.map((x) => [x.id, x.name]))),
  ]);
  return {
    shown: Object.fromEntries(Object.entries(shown).map(([f, s]) => [f, { ...s, origin: origins.get(s.assertion_id) ?? null, by: by.get(s.assertion_id) ?? null }])),
    pending: pend.results.map((a) => ({
      assertion_id: a.assertion_id, field: a.field, value: JSON.parse(a.value), evidence: a.evidence ? JSON.parse(a.evidence) : [],
      current: shown[a.field] ? { value: shown[a.field].value, source: shown[a.field].source } : null, origin: origins.get(a.assertion_id) ?? null,
    })),
    enrich: { status: st?.enrich_status ?? null, enriched_at: st?.enriched_at ?? null, stale: !!st?.enrich_stale },
    auto_fixes,
  };
}

/** A person's edit or accept locks the field: changes waiting for it no longer apply. */
export const dropPending = (db: D1Database, photoId: string, field: string) =>
  db.prepare("UPDATE assertions SET status = 'superseded', pending = 0 WHERE subject_type = 'photo' AND subject_id = ? AND field = ? AND pending = 1")
    .bind(photoId, field);

export const enrichApi = new Hono<HEnv>();

enrichApi.patch("/photos/:id/fields", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const photo = ID_RE.test(id) ? await db.prepare("SELECT id FROM photos WHERE id = ? AND status = 'ready'").bind(id).first() : null;
  if (!photo) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  const field = b?.field;
  if (!isObj(b) || typeof field !== "string" || !FIELDS[field]) return c.json({ error: "invalid body" }, 400);
  if (b.accept !== undefined) {
    if (!onlyKeys(b, ["field", "accept"]) || !Number.isInteger(b.accept)) return c.json({ error: "invalid body" }, 400);
    const [r] = await db.batch([
      db.prepare(
        // the first yes is the one recorded: accepting a locked value again changes nothing, and a value under another
        // locked one (a person's) is not accepted at all
        `UPDATE assertions SET locked = 1, status = 'accepted',
           accepted_by = CASE locked WHEN 1 THEN accepted_by ELSE ?4 END, accepted_at = CASE locked WHEN 1 THEN accepted_at ELSE ?5 END
         WHERE id = ?1 AND subject_type = 'photo' AND subject_id = ?2 AND field = ?3 AND pending = 0 AND status NOT IN ('superseded','rejected')
           AND NOT EXISTS (SELECT 1 FROM assertions o WHERE o.subject_type = 'photo' AND o.subject_id = ?2 AND o.field = ?3 AND o.id != ?1
                           AND o.locked = 1 AND o.status NOT IN ('superseded','rejected'))`,
      ).bind(b.accept, id, field, c.get("email"), Date.now()),
      dropPending(db, id, field),
      ...confirmRefsOf(db, [b.accept as number]),
    ]);
    if (!r.meta.changes) return c.json({ error: "not a value of this field" }, 400);
  } else {
    // a place or event can be picked by record (M5): {field: "place", place_id} or {field: "event", event_id}
    const key = field === "place" ? "place_id" : field === "event" ? "event_id" : null;
    const picked = key !== null && b[key] !== undefined;
    if (!onlyKeys(b, ["field", picked ? key! : "value"])) return c.json({ error: "invalid body" }, 400);
    let value: unknown, ref: string | null = null;
    const link = new Linker(db, c.get("email"), true);
    if (picked) {
      const rec = typeof b[key!] === "string" ? await (field === "place" ? getPlace : getEvent)(db, b[key!] as string) : null;
      if (!rec) return c.json({ error: `unknown ${field}` }, 400);
      value = field === "place" ? { name: rec.name, city: rec.city, state: rec.state, country: rec.country } : rec.name;
      ref = rec.id;
      link.stmts.push(db.prepare(`UPDATE ${field === "place" ? "places" : "events"} SET status = 'confirmed' WHERE id = ?`).bind(ref));
    } else {
      value = FIELDS[field](b.value);
      if (value === BAD || value === null) return c.json({ error: `bad ${field}` }, 400);
      ref = await link.ref(field, value, await whereOf(db, id));
    }
    // dates are edited one end at a time: each edit must keep earliest <= the other end showing now
    if (field === "date_earliest" || field === "date_latest") {
      const dates = (await shownValues(db, [id], ["date_earliest", "date_latest"])).get(id); // both: they resolve as a pair
      const o = dates?.[field === "date_earliest" ? "date_latest" : "date_earliest"]?.value as string | undefined;
      if (o && (field === "date_earliest" ? (value as string) > o : (value as string) < o))
        return c.json({ error: "date_earliest is after date_latest" }, 400);
    }
    await db.batch([
      db.prepare("UPDATE assertions SET status = 'superseded' WHERE subject_type = 'photo' AND subject_id = ? AND field = ? AND source = 'user' AND status != 'superseded'")
        .bind(id, field),
      dropPending(db, id, field),
      db.prepare(
        `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_by, created_at, ref_id)
         VALUES ('photo', ?, ?, ?, 'user', NULL, '[]', 'accepted', 1, ?, ?, ?)`,
      ).bind(id, field, JSON.stringify(value), c.get("email"), Date.now(), ref),
      ...link.stmts,
      ...logEdits(db, c.get("email"), field, [id]),
    ]);
  }
  return c.json({ shown: (await shownValues(db, [id])).get(id) ?? {} });
});

enrichApi.post("/enrich", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const db = c.env.DB;
  if (!isObj(b) || Object.keys(b).length !== 1) return c.json({ error: "invalid body" }, 400);
  let scope: string;
  let arg: unknown[] = [];
  if (b.photo_ids !== undefined) {
    const ids = b.photo_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_IDS || !ids.every((x) => typeof x === "string" && ID_RE.test(x)))
      return c.json({ error: "invalid body" }, 400);
    scope = "id IN (SELECT value FROM json_each(?))";
    arg = [JSON.stringify(ids)];
  } else if (b.batch_id !== undefined) {
    if (typeof b.batch_id !== "string" || !(await db.prepare("SELECT 1 AS x FROM batches WHERE id = ?").bind(b.batch_id).first()))
      return c.json({ error: "not found" }, 404);
    scope = "batch_id = ?";
    arg = [b.batch_id];
  } else if (b.stale === true) {
    scope = "enrich_stale = 1";
  } else return c.json({ error: "invalid body" }, 400);
  // a photo whose job is running keeps it: its result will mark it done
  const r = await db.prepare(
    `UPDATE photos SET enrich_status = 'queued'
     WHERE status = 'ready' AND discarded = 0 AND back_of IS NULL AND enrich_status IS NOT 'running' AND ${notFlagged("photos")} AND ${scope}`,
  ).bind(...arg).run();
  return c.json({ queued: r.meta.changes });
});

enrichApi.get("/changes", async (c) => {
  const db = c.env.DB;
  const batchId = c.req.query("batch_id");
  const inBatch = batchId ? " AND p.batch_id = ?" : "";
  const args = batchId ? [batchId] : [];
  const shared = c.req.query("from") === "shared" ? " AND a.id IN (SELECT assertion_id FROM share_comment_facts)" : "";
  const [list, stale] = await Promise.all([
    db.prepare(
      `SELECT a.id AS assertion_id, a.subject_id AS photo_id, a.field, a.value, a.evidence, a.confidence, p.copies_v, p.rotation,
              ${isSensitive("p")} AS sensitive
       FROM assertions a JOIN photos p ON p.id = a.subject_id
       WHERE a.subject_type = 'photo' AND a.pending = 1 AND a.status = 'proposed' AND p.status = 'ready' AND p.discarded = 0 AND ${notHidden("p")}${inBatch}${shared}
       ORDER BY p.batch_id, p.seq, a.field, a.id LIMIT 1000`,
    ).bind(...args).all<any>(),
    // what "Look again" ({stale: true}) would queue: the AI does not read hidden or sensitive photos
    db.prepare(`SELECT COUNT(*) AS n FROM photos p WHERE p.enrich_stale = 1 AND p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notFlagged("p")}${inBatch}`)
      .bind(...args).first<{ n: number }>(),
  ]);
  const shown = await shownValues(db, [...new Set(list.results.map((r) => r.photo_id as string))]);
  const origins = await originsOf(db, list.results.map((r) => r.assertion_id));
  return c.json({
    changes: list.results.map((r) => {
      const cur = shown.get(r.photo_id)?.[r.field];
      return {
        assertion_id: r.assertion_id, photo_id: r.photo_id, field: r.field, value: JSON.parse(r.value),
        evidence: r.evidence ? JSON.parse(r.evidence) : [], confidence: r.confidence,
        current: cur ? { value: cur.value, source: cur.source } : null,
        photo: { id: r.photo_id, copies_v: r.copies_v, rotation: r.rotation, sensitive: !!r.sensitive },
        origin: origins.get(r.assertion_id) ?? null,
      };
    }),
    stale: stale?.n ?? 0,
  });
});

enrichApi.post("/changes", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const ids = b?.assertion_ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_IDS || !ids.every((x) => Number.isInteger(x) && x > 0) ||
      !["accept", "keep"].includes(b.action)) return c.json({ error: "invalid body" }, 400);
  const set = b.action === "accept" ? "pending = 0, status = 'accepted', locked = 1, accepted_by = ?2, accepted_at = ?3" : "pending = 0, status = 'rejected'";
  const [r] = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE assertions SET ${set} WHERE id IN (SELECT value FROM json_each(?1)) AND pending = 1 AND status = 'proposed'`,
    ).bind(JSON.stringify(ids), ...(b.action === "accept" ? [c.get("email"), Date.now()] : [])),
    ...(b.action === "accept" ? confirmRefsOf(c.env.DB, ids) : []),
  ]);
  return c.json({ changed: r.meta.changes });
});
