// Comments by visitors on a shared album or photo (lane Q). A visitor (no account) leaves a name and a comment on a
// share page whose maker allowed comments. Members see it in the app beside their own comments. A comment on a photo
// the AI may read is parsed by the parse_priors job (no new job kind) into PROPOSED facts: source 'claude' at low
// confidence, pending = 1, so nothing shows until a member accepts it, and a field a person confirmed is never
// touched. share_comment_facts links each fact to its comment. Names become a "people named" fact on the photo and
// a link to a matching person record: never a face. A removal is soft (Undo), audited, and withdraws the comment's
// facts; facts a member confirmed stay unless the remover chooses otherwise (share maker or admin only).
import { Hono } from "hono";
import { targetTitle } from "./albums";
import { type HEnv, priorFields } from "./batches";
import { audit } from "./egress";
import { type Priors, sha256Hex } from "./priors";
import { Linker, whereOf } from "./records";
import { markStale, shownValues } from "./shown";
import { newId } from "./ulid";
import { notFlagged, notHidden, unseenIds } from "./visibility";

export const MAX_VISITOR_TEXT = 1000;
export const MAX_VISITOR_NAME = 60;
/** Comments a share can hold before the page asks visitors to wait, so a link can't flood the family. */
export const MAX_LIVE_COMMENTS = 200;
/** Below what the AI's own reading of a photo usually gets. */
export const VISITOR_CONFIDENCE = 0.3;
/** Claude reads at most this many visitors' comments a day per link, and in all; the rest wait for a member's "Read it". */
export const PARSE_CAP_SHARE = 50;
export const PARSE_CAP_ALL = 300;
/** A removed comment's words are cleared this long after the removal (Undo works until then). */
export const PURGE_AFTER = 30 * 86_400_000;
const DAY = 86_400_000;
const ID_RE = /^[0-9A-Z]{26}$/;

// control characters and text-direction overrides out; a name is one line, a comment keeps its line breaks
const STRIP = /[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
export const cleanName = (v: unknown) => (typeof v === "string" ? v.replace(STRIP, " ").replace(/\s+/g, " ").trim() : "");
export const cleanText = (v: unknown) =>
  typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(STRIP, " ").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim() : "";

export const liveComments = async (db: D1Database, shareId: string) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM share_comments WHERE share_id = ? AND removed_at IS NULL").bind(shareId).first<{ n: number }>())!.n;

const readable = async (db: D1Database, photoId: string | null) =>
  !!photoId && !!(await db.prepare(`SELECT 1 AS x FROM photos WHERE id = ? AND ${notFlagged("photos")}`).bind(photoId).first());

/** Statements that queue the parse of a comment (status 'parsing', queued_at now). */
async function parseStatements(db: D1Database, c: { id: string; name: string; text: string }, now: number) {
  const payload = { share_comment_id: c.id, context: c.text, context_hash: await sha256Hex(c.text), creator: `a visitor to a shared album who signed as "${c.name}"` };
  return [
    db.prepare("UPDATE share_comments SET status = 'parsing', queued_at = ? WHERE id = ?").bind(now, c.id),
    db.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'parse_priors', 'queued', ?, ?, ?)")
      .bind(newId(now), JSON.stringify(payload), now, now),
  ];
}

/** Whether a visitor's comment may queue a Claude parse now: under the daily caps per link and in all. */
async function underCaps(db: D1Database, shareId: string, now: number) {
  const r = await db.prepare(
    "SELECT COUNT(*) AS all_n, COALESCE(SUM(share_id = ?), 0) AS share_n FROM share_comments WHERE queued_at > ?",
  ).bind(shareId, now - DAY).first<{ all_n: number; share_n: number }>();
  return r!.share_n < PARSE_CAP_SHARE && r!.all_n < PARSE_CAP_ALL;
}

/**
 * Stores a visitor's comment. One on a photo the AI may read (not hidden or sensitive) is queued to be read, while
 * under the daily caps; over them it is stored, and a member can have it read later.
 */
export async function addVisitorComment(db: D1Database, shareId: string, photoId: string | null, name: string, text: string) {
  const id = newId(), now = Date.now();
  const parse = (await readable(db, photoId)) && (await underCaps(db, shareId, now));
  await db.batch([
    db.prepare("INSERT INTO share_comments (id, share_id, photo_id, name, text, status, created_at) VALUES (?, ?, ?, ?, ?, 'stored', ?)")
      .bind(id, shareId, photoId, name, text, now),
    ...(parse ? await parseStatements(db, { id, name, text }, now) : []),
  ]);
  return id;
}

/** A parse job of these comments that is still waiting or running is called off (its late result is refused). */
const cancelParses = (db: D1Database, ids: string[]) =>
  db.prepare(
    `UPDATE jobs SET status = 'failed', claim_token = NULL, error = 'comment removed', updated_at = ?
     WHERE kind = 'parse_priors' AND status IN ('queued','running') AND json_extract(payload, '$.share_comment_id') IN (SELECT value FROM json_each(?))`,
  ).bind(Date.now(), JSON.stringify(ids));

let lastPurge = 0; // per isolate: the purge runs at most once an hour

/**
 * Clears the words of comments removed over PURGE_AFTER ago: their name and text, what was read from them, their parse
 * jobs' payload and result, and the quote in their facts' evidence. Run from the job poll, at most hourly per isolate.
 */
export async function purgeRemoved(db: D1Database, now: number, force = false) {
  if (!force && now - lastPurge < 3_600_000) return 0;
  lastPurge = now;
  const { results } = await db.prepare("SELECT id FROM share_comments WHERE removed_at < ? AND purged_at IS NULL LIMIT 500")
    .bind(now - PURGE_AFTER).all<{ id: string }>();
  if (!results.length) return 0;
  const ids = JSON.stringify(results.map((r) => r.id));
  await db.batch([
    db.prepare("UPDATE share_comments SET name = '', text = '', parsed = NULL, purged_at = ? WHERE id IN (SELECT value FROM json_each(?))").bind(now, ids),
    db.prepare(
      `UPDATE jobs SET payload = json_object('share_comment_id', json_extract(payload, '$.share_comment_id'), 'purged', 1), result = NULL
       WHERE kind = 'parse_priors' AND json_extract(payload, '$.share_comment_id') IN (SELECT value FROM json_each(?))`,
    ).bind(ids),
    db.prepare("UPDATE assertions SET evidence = '[]' WHERE id IN (SELECT assertion_id FROM share_comment_facts WHERE comment_id IN (SELECT value FROM json_each(?)))").bind(ids),
  ]);
  return results.length;
}

export const markVisitorFailed = (db: D1Database, commentId: string) =>
  db.prepare("UPDATE share_comments SET status = 'failed' WHERE id = ? AND status = 'parsing'").bind(commentId).run();

const excerpt = (t: string, n: number) => { const s = t.replace(/\s+/g, " "); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/**
 * Writes the facts read from a visitor's comment as pending proposals linked to it. Nothing is written when the
 * comment was removed, changed or its photo became hidden or sensitive since it was queued. Returns whether it applied.
 */
export async function applyVisitorFacts(db: D1Database, commentId: string, hash: string, priors: Priors, jobId: string) {
  const cm = await db.prepare(
    `SELECT c.id, c.share_id, c.photo_id, c.name, c.text FROM share_comments c JOIN photos p ON p.id = c.photo_id
     WHERE c.id = ? AND c.status = 'parsing' AND c.removed_at IS NULL AND ${notFlagged("p")}`,
  ).bind(commentId).first<{ id: string; share_id: string; photo_id: string; name: string; text: string }>();
  if (!cm || (await sha256Hex(cm.text)) !== hash) {
    // a removed comment stays 'parsing', so Undo knows to queue the read again
    await db.prepare("UPDATE share_comments SET status = 'stored' WHERE id = ? AND status = 'parsing' AND removed_at IS NULL").bind(commentId).run();
    return false;
  }
  // "me" is the visitor, not whoever made the link
  const people = priors.people.map((p) => (/^(me|i|myself)$/i.test(p.name.trim()) ? { name: cm.name, relation: "the visitor" } : p));
  const facts = priorFields({ ...priors, people });
  const shown = (await shownValues(db, [cm.photo_id])).get(cm.photo_id) ?? {};
  const where = await whereOf(db, cm.photo_id, priors.date_earliest, priors.date_latest);
  const said = `${cm.name} wrote: "${excerpt(cm.text, 200)}"`;
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  for (const [field, value, evidence] of facts) {
    if (JSON.stringify(shown[field]?.value ?? null) === JSON.stringify(value)) continue; // says what the photo shows already
    // a place or event links to a record that exists; a visitor's words never make a new record
    const link = new Linker(db, `share:${cm.share_id}`, false);
    let ref = await link.ref(field, value, where);
    if (link.stmts.length) ref = null;
    stmts.push(
      db.prepare(
        `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, model, job_id, pending, created_by, created_at, ref_id)
         SELECT 'photo', ?1, ?2, ?3, 'claude', ?4, ?5, 'proposed', 0, 'visitor comment', ?6, 1, ?7, ?8, ?9
         WHERE NOT EXISTS (SELECT 1 FROM assertions a WHERE a.subject_type = 'photo' AND a.subject_id = ?1 AND a.field = ?2
                           AND a.locked = 1 AND a.status NOT IN ('superseded','rejected'))
           AND EXISTS (SELECT 1 FROM share_comments WHERE id = ?10 AND status = 'parsing' AND removed_at IS NULL)`,
      ).bind(cm.photo_id, field, JSON.stringify(value), VISITOR_CONFIDENCE, JSON.stringify(evidence ? [said, evidence] : [said]),
        jobId, `share:${cm.share_id}`, now, ref, cm.id),
      // the row just inserted, if one was
      db.prepare("INSERT INTO share_comment_facts (assertion_id, comment_id) SELECT last_insert_rowid(), ? WHERE changes() = 1").bind(cm.id),
    );
  }
  stmts.push(db.prepare(`UPDATE share_comments SET status = 'parsed', parsed = ? WHERE id = ? AND status = 'parsing' AND removed_at IS NULL`)
    .bind(JSON.stringify({ ...priors, people }), cm.id));
  await db.batch(stmts);
  return true;
}

// ---- origins: which facts came from a visitor ----

export type Origin = { comment_id: string; visitor: string; share_id: string; share_title: string | null };

async function titles(db: D1Database, shares: { share_id: string; target_type: string | null; target_id: string | null }[]) {
  const out = new Map<string, string | null>();
  for (const s of shares) if (!out.has(s.share_id)) out.set(s.share_id, s.target_type ? await targetTitle(db, s.target_type, s.target_id!) : null);
  return out;
}

/** assertion id -> the visitor comment it was read from, for the given ids. */
export async function originsOf(db: D1Database, assertionIds: (number | string)[]): Promise<Map<number, Origin>> {
  if (!assertionIds.length) return new Map();
  const { results } = await db.prepare(
    `SELECT f.assertion_id, c.id AS comment_id, c.name, c.share_id, s.target_type, s.target_id
     FROM share_comment_facts f JOIN share_comments c ON c.id = f.comment_id LEFT JOIN shares s ON s.id = c.share_id
     WHERE f.assertion_id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(assertionIds.map(Number))).all<{ assertion_id: number; comment_id: string; name: string; share_id: string; target_type: string | null; target_id: string | null }>();
  const t = await titles(db, results);
  return new Map(results.map((r) => [r.assertion_id, { comment_id: r.comment_id, visitor: r.name, share_id: r.share_id, share_title: t.get(r.share_id) ?? null }]));
}

/** Adds `origin` (or null) to each item that has an assertion_id. */
export async function withOrigins<T extends { assertion_id: number | string }>(db: D1Database, items: T[]) {
  const o = await originsOf(db, items.map((i) => i.assertion_id));
  return items.map((i) => ({ ...i, origin: o.get(Number(i.assertion_id)) ?? null }));
}

// ---- the app ----

type Row = {
  id: string; share_id: string; photo_id: string | null; name: string; text: string; status: string; parsed: string | null; created_at: number;
  share_by: string | null; target_type: string | null; target_id: string | null; allow_comments: number | null; revoked_at: number | null; expires_at: number | null;
};
const ROW_SQL = `SELECT c.id, c.share_id, c.photo_id, c.name, c.text, c.status, c.parsed, c.created_at,
  s.created_by AS share_by, s.target_type, s.target_id, s.allow_comments, s.revoked_at, s.expires_at
  FROM share_comments c LEFT JOIN shares s ON s.id = c.share_id`;
/** A comment on a hidden photo is left out (the share page never showed it anyway). */
const VISIBLE = `(c.photo_id IS NULL OR EXISTS (SELECT 1 FROM photos p WHERE p.id = c.photo_id AND ${notHidden("p")}))`;

const STATE = (a: { status: string; pending: number; locked: number }) =>
  a.status === "superseded" ? "replaced" : a.status === "rejected" ? "turned down" : a.locked ? "confirmed" : a.pending ? "waiting" : "shown";

const canManage = (r: { share_by: string | null }, email: string, role: string) => role === "admin" || r.share_by === email;

/** Comments as the app shows them: the facts read from each, names matched to people records, and what you may do. */
async function out(db: D1Database, rows: Row[], email: string, role: string) {
  if (!rows.length) return [];
  const [facts, t] = await Promise.all([
    db.prepare(
      `SELECT f.comment_id, a.id, a.field, a.value, a.status, a.pending, a.locked FROM share_comment_facts f JOIN assertions a ON a.id = f.assertion_id
       WHERE f.comment_id IN (SELECT value FROM json_each(?)) ORDER BY a.id`,
    ).bind(JSON.stringify(rows.map((r) => r.id))).all<{ comment_id: string; id: number; field: string; value: string; status: string; pending: number; locked: number }>(),
    titles(db, rows),
  ]);
  const parsed = rows.map((r) => (r.parsed ? (JSON.parse(r.parsed) as Priors) : null));
  const named = parsed.some((p) => p?.people.length);
  const people = named
    ? (await db.prepare("SELECT id, display_name, full_name, nicknames FROM people").all<{ id: string; display_name: string; full_name: string | null; nicknames: string | null }>()).results
    : [];
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const match = (name: string) => people.find((p) => [p.display_name, p.full_name, ...(p.nicknames ? (JSON.parse(p.nicknames) as string[]) : [])]
    .some((n) => n && norm(n) === norm(name)));
  const now = Date.now();
  const { results: rd } = await db.prepare(`SELECT c.id FROM share_comments c JOIN photos p ON p.id = c.photo_id WHERE c.id IN (SELECT value FROM json_each(?)) AND ${notFlagged("p")}`)
    .bind(JSON.stringify(rows.map((r) => r.id))).all<{ id: string }>();
  const readableIds = new Set(rd.map((x) => x.id));
  return rows.map((r, i) => ({
    id: r.id, share_id: r.share_id, share_title: t.get(r.share_id) ?? null, photo_id: r.photo_id, name: r.name, text: r.text,
    status: r.status, created_at: r.created_at,
    share_open: !!r.allow_comments && r.revoked_at === null && (r.expires_at ?? 0) > now,
    facts: facts.results.filter((f) => f.comment_id === r.id).map((f) => ({ assertion_id: f.id, field: f.field, value: JSON.parse(f.value), state: STATE(f) })),
    people: (parsed[i]?.people ?? []).map((p) => {
      const m = match(p.name);
      return { name: p.name, relation: p.relation, person_id: m?.id ?? null, person_name: m?.display_name ?? null };
    }),
    can_manage: canManage(r, email, role),
    can_parse: readableIds.has(r.id) && (r.status === "stored" || r.status === "failed"),
  }));
}

/** The visitor comments on one photo (for GET /api/photos/:id/comments, which already 404s a hidden photo). */
export async function photoVisitorComments(db: D1Database, photoId: string, email: string, role: string) {
  const { results } = await db.prepare(`${ROW_SQL} WHERE c.photo_id = ? AND c.removed_at IS NULL ORDER BY c.created_at, c.id LIMIT 200`)
    .bind(photoId).all<Row>();
  return out(db, results, email, role);
}

/**
 * Soft-removes comments and withdraws the facts read from them. A fact a member confirmed is kept unless
 * `dropConfirmed`. A parse still waiting or running is called off. Returns the removal (for Undo) and counts. One D1
 * batch, in which the removal first claims the comments still live and then withdraws only their facts not yet
 * withdrawn, so of two removals at once each fact goes with exactly one.
 */
export async function removeComments(db: D1Database, ids: string[], email: string, dropConfirmed: boolean, target: [string, string]) {
  const removal = newId();
  const { results: facts } = await db.prepare(
    `SELECT a.id, a.subject_id, a.locked FROM share_comment_facts f JOIN assertions a ON a.id = f.assertion_id
     WHERE f.comment_id IN (SELECT value FROM json_each(?)) AND f.withdrawn_by IS NULL AND a.status IN ('proposed','accepted')`,
  ).bind(JSON.stringify(ids)).all<{ id: number; subject_id: string; locked: number }>();
  const go = facts.filter((f) => !f.locked || dropConfirmed);
  const kept = facts.length - go.length;
  const goIds = JSON.stringify(go.map((f) => f.id));
  const photos = JSON.stringify([...new Set(go.map((f) => f.subject_id))]);
  const t = Date.now();
  const [claimed, , withdrawn] = await db.batch([
    db.prepare("UPDATE share_comments SET removed_at = ?, removed_by = ?, removal_id = ? WHERE id IN (SELECT value FROM json_each(?)) AND removed_at IS NULL")
      .bind(t, email, removal, JSON.stringify(ids)),
    db.prepare(
      `UPDATE share_comment_facts SET withdrawn_by = ?1,
         withdrawn_from = (SELECT json_object('status', a.status, 'pending', a.pending, 'locked', a.locked) FROM assertions a WHERE a.id = share_comment_facts.assertion_id)
       WHERE assertion_id IN (SELECT value FROM json_each(?2)) AND withdrawn_by IS NULL
         AND comment_id IN (SELECT id FROM share_comments WHERE removal_id = ?1)`,
    ).bind(removal, goIds),
    db.prepare("UPDATE assertions SET status = 'superseded', pending = 0 WHERE id IN (SELECT assertion_id FROM share_comment_facts WHERE withdrawn_by = ?)").bind(removal),
    cancelParses(db, ids),
    markStale(db, "id IN (SELECT value FROM json_each(?))", photos),
    audit(db, email, "visitor_comment_remove", target[0], target[1], { removal_id: removal, comments: ids.length, withdrawn: go.length, kept_confirmed: kept, dropped_confirmed: dropConfirmed ? facts.filter((f) => f.locked).length : 0 }),
  ]);
  return { removal_id: removal, removed: claimed.meta.changes, withdrawn: withdrawn.meta.changes, kept_confirmed: kept };
}

export const shareCommentsApi = new Hono<HEnv>();

const shareOf = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare("SELECT id, created_by, allow_comments FROM shares WHERE id = ?").bind(id).first<{ id: string; created_by: string; allow_comments: number }>() : null;
const dropFlag = (b: any) => (b && typeof b === "object" && b.drop_confirmed === true);

/** Every visitor comment on a share (album-wide ones too), newest first. */
shareCommentsApi.get("/shares/:id/visitor-comments", async (c) => {
  const db = c.env.DB;
  const s = await shareOf(db, c.req.param("id"));
  if (!s) return c.json({ error: "not found" }, 404);
  const { results } = await db.prepare(`${ROW_SQL} WHERE c.share_id = ? AND c.removed_at IS NULL AND ${VISIBLE} ORDER BY c.created_at DESC, c.id DESC LIMIT 500`)
    .bind(s.id).all<Row>();
  return c.json({ allow_comments: !!s.allow_comments, can_manage: canManage({ share_by: s.created_by }, c.get("email"), c.get("role")), comments: await out(db, results, c.get("email"), c.get("role")) });
});

/** {allow_comments}: any member may turn visitor comments off; only the share's maker or an admin may turn them on. */
shareCommentsApi.patch("/shares/:id/comments", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const s = await shareOf(db, c.req.param("id"));
  if (!s) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  if (!b || typeof b.allow_comments !== "boolean" || Object.keys(b).length !== 1) return c.json({ error: "invalid body" }, 400);
  if (b.allow_comments && !canManage({ share_by: s.created_by }, email, c.get("role")))
    return c.json({ error: "only the person who made this link, or an admin, can turn comments on" }, 403);
  await db.batch([
    db.prepare("UPDATE shares SET allow_comments = ? WHERE id = ?").bind(b.allow_comments ? 1 : 0, s.id),
    audit(db, email, b.allow_comments ? "share_comments_on" : "share_comments_off", "share", s.id),
  ]);
  return c.json({ allow_comments: b.allow_comments });
});

/** {drop_confirmed?}: any member may remove one comment and its unconfirmed facts; dropping confirmed ones too needs the share's maker or an admin. */
shareCommentsApi.post("/share-comments/:id/remove", async (c) => {
  const db = c.env.DB, email = c.get("email"), role = c.get("role");
  const id = c.req.param("id");
  const r = ID_RE.test(id) ? await db.prepare(`${ROW_SQL} WHERE c.id = ? AND c.removed_at IS NULL`).bind(id).first<Row>() : null;
  if (!r || (r.photo_id && (await unseenIds(db, [r.photo_id], email, role)).size)) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => ({}));
  if (dropFlag(b) && !canManage(r, email, role)) return c.json({ error: "only the person who made this link, or an admin, can remove facts someone confirmed" }, 403);
  return c.json(await removeComments(db, [id], email, dropFlag(b), ["share_comment", id]));
});

/** {drop_confirmed?}: every visitor comment on a share and its facts. The share's maker or an admin. */
shareCommentsApi.post("/shares/:id/visitor-comments/remove", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const s = await shareOf(db, c.req.param("id"));
  if (!s) return c.json({ error: "not found" }, 404);
  if (!canManage({ share_by: s.created_by }, email, c.get("role"))) return c.json({ error: "only the person who made this link, or an admin, can do this" }, 403);
  const b: any = await c.req.json().catch(() => ({}));
  const { results } = await db.prepare("SELECT id FROM share_comments WHERE share_id = ? AND removed_at IS NULL").bind(s.id).all<{ id: string }>();
  return c.json(await removeComments(db, results.map((r) => r.id), email, dropFlag(b), ["share", s.id]));
});

async function requeue(db: D1Database, rows: { id: string; photo_id: string | null; name: string; text: string }[]) {
  const out: D1PreparedStatement[] = [];
  for (const r of rows)
    out.push(...((await readable(db, r.photo_id)) ? await parseStatements(db, r, Date.now())
      : [db.prepare("UPDATE share_comments SET status = 'stored' WHERE id = ?").bind(r.id)]));
  return out;
}

/** A comment that was not read (over the daily caps, or the read failed) is read now. Any member; no cap. */
shareCommentsApi.post("/share-comments/:id/parse", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const id = c.req.param("id");
  const r = ID_RE.test(id) ? await db.prepare("SELECT id, photo_id, name, text, status FROM share_comments WHERE id = ? AND removed_at IS NULL").bind(id).first<any>() : null;
  if (!r || (r.photo_id && (await unseenIds(db, [r.photo_id], email, c.get("role"))).size)) return c.json({ error: "not found" }, 404);
  if (!["stored", "failed"].includes(r.status) || !(await readable(db, r.photo_id))) return c.json({ error: "this comment can't be read by the AI" }, 409);
  await db.batch(await parseStatements(db, r, Date.now()));
  return c.json({ ok: true });
});

/** {removal_id}: puts back the comments of one removal and the facts it withdrew (unless a person has decided the field since). */
shareCommentsApi.post("/share-comments/undo", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const b: any = await c.req.json().catch(() => null);
  const removal = typeof b?.removal_id === "string" && ID_RE.test(b.removal_id) ? b.removal_id : null;
  const rows = removal
    ? (await db.prepare("SELECT id, removed_by, photo_id, name, text, status FROM share_comments WHERE removal_id = ? AND purged_at IS NULL AND removed_at > ?")
      .bind(removal, Date.now() - PURGE_AFTER).all<{ id: string; removed_by: string; photo_id: string | null; name: string; text: string; status: string }>()).results
    : [];
  if (!rows.length) return c.json({ error: "not found" }, 404);
  if (rows[0].removed_by !== email && c.get("role") !== "admin") return c.json({ error: "only the person who removed them, or an admin, can undo this" }, 403);
  const { results: photos } = await db.prepare(
    "SELECT DISTINCT a.subject_id AS id FROM share_comment_facts f JOIN assertions a ON a.id = f.assertion_id WHERE f.withdrawn_by = ?",
  ).bind(removal).all<{ id: string }>();
  const prev = (k: string) => `(SELECT json_extract(f.withdrawn_from, '$.${k}') FROM share_comment_facts f WHERE f.assertion_id = assertions.id)`;
  await db.batch([
    db.prepare(
      `UPDATE assertions SET status = ${prev("status")}, pending = ${prev("pending")}, locked = ${prev("locked")}
       WHERE id IN (SELECT assertion_id FROM share_comment_facts WHERE withdrawn_by = ?1) AND status = 'superseded'
         AND NOT EXISTS (SELECT 1 FROM assertions o WHERE o.subject_type = 'photo' AND o.subject_id = assertions.subject_id AND o.field = assertions.field
                         AND o.id != assertions.id AND o.locked = 1 AND o.status NOT IN ('superseded','rejected'))`,
    ).bind(removal),
    db.prepare("UPDATE share_comment_facts SET withdrawn_by = NULL, withdrawn_from = NULL WHERE withdrawn_by = ?").bind(removal),
    db.prepare("UPDATE share_comments SET removed_at = NULL, removed_by = NULL, removal_id = NULL WHERE removal_id = ?").bind(removal),
    // a read the removal called off is queued again (no cap: it was let through once); one the AI may no longer read is stored
    ...(await requeue(db, rows.filter((r) => r.status === "parsing"))),
    markStale(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(photos.map((p) => p.id))),
    audit(db, email, "visitor_comment_undo", "removal", removal, { comments: rows.length }),
  ]);
  return c.json({ restored: rows.length });
});
