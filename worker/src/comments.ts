// #16 comments and reactions on a photo, for members inside the vault only (share pages never show them). A comment is
// not a fact: it changes no field. "Turn into a note" copies it into the photo's note, whose reader proposes facts for
// a person to confirm, as for any note. #25 voice review: the photos to go through, and adding a spoken answer to a
// photo's note (never straight into a field). Every route here sits under /api/photos/:id/*, so a hidden photo is
// "not found" (photoGuard), except the voice review list, which leaves hidden photos out itself.
import { Hono } from "hono";
import { logActivity } from "./activity";
import type { HEnv } from "./batches";
import { MAX_NOTE, noteStatements } from "./notes";
import { photoVisitorComments } from "./sharecomments";
import { shownValues } from "./shown";
import { newId } from "./ulid";
import { isSensitive, notHidden } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
const MAX_COMMENT = 1000;
export const EMOJIS = ["❤️", "😂", "😮", "😢", "👍", "🙏"];

export const commentsApi = new Hono<HEnv>();

const readyPhoto = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare("SELECT id, note FROM photos WHERE id = ? AND status = 'ready'").bind(id).first<{ id: string; note: string | null }>() : null;

const NAME = (col: string) => `(SELECT pe.display_name FROM users u JOIN people pe ON pe.id = u.person_id WHERE u.email = ${col})`;

// ---- @mentions ----
// A mention is kept in the comment's text as a token, @[Kat](kat@example.com): the place in the text and the member it
// points at, by email (the key users, comments and activity all use). The app shows the member's name as it is now, so
// renaming a person or relinking an account never breaks old comments, and no second table can drift from the text.
// Activity finds who was mentioned by looking for "](their email)" in the comment (activity.ts), so a deleted comment
// takes its mentions with it.
export const MAX_MENTIONS = 10;
const MENTION_RE = /@\[([^\]\n]{1,100})\]\(([^()\s]{3,254})\)/g;

/** The text with each mention written as plain "@Name" (for the photo's note, which the AI reads: no emails there). */
export const plainMentions = (text: string) => text.replace(MENTION_RE, (_m, label: string) => `@${label}`);

/**
 * Keep the tokens that point at a member (emails lowercased), at most MAX_MENTIONS different members; any other token
 * becomes plain "@Name", so only users of the app can ever be mentioned. Returns the text to store and whether it
 * mentions anyone besides the author.
 */
async function withMentions(db: D1Database, text: string, author: string): Promise<{ text: string; others: boolean }> {
  const asked = [...new Set([...text.matchAll(MENTION_RE)].map((m) => m[2].toLowerCase()))];
  if (!asked.length) return { text, others: false };
  const { results } = await db.prepare("SELECT email FROM users WHERE email IN (SELECT value FROM json_each(?))").bind(JSON.stringify(asked)).all<{ email: string }>();
  const users = new Set(results.map((r) => r.email));
  const kept = asked.filter((e) => users.has(e)).slice(0, MAX_MENTIONS);
  const out = text.replace(MENTION_RE, (_m, label: string, email: string) =>
    kept.includes(email.toLowerCase()) ? `@[${label}](${email.toLowerCase()})` : `@${label}`);
  return { text: out, others: kept.some((e) => e !== author) };
}

/** Everyone who uses the app, for @mention suggestions and for showing a mention's name: the linked person's name, else
 *  the email's first part (as activity names them). Members see each other's emails already (comment authors). */
commentsApi.get("/members", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT u.email, COALESCE(pe.display_name, substr(u.email, 1, instr(u.email, '@') - 1)) AS name, u.person_id,
            pe.birth_year, pe.relation_to_me
     FROM users u LEFT JOIN people pe ON pe.id = u.person_id ORDER BY name COLLATE NOCASE`,
  ).all();
  return c.json({ members: results });
});

async function reactionsOf(db: D1Database, photoId: string, email: string) {
  const { results } = await db.prepare(
    `SELECT r.emoji, r.email, ${NAME("r.email")} AS name FROM reactions r WHERE r.photo_id = ? ORDER BY r.created_at`,
  ).bind(photoId).all<{ emoji: string; email: string; name: string | null }>();
  return EMOJIS.map((emoji) => {
    const rs = results.filter((r) => r.emoji === emoji);
    return { emoji, count: rs.length, mine: rs.some((r) => r.email === email), names: rs.map((r) => r.name ?? r.email) };
  }).filter((r) => r.count);
}

const commentOut = (r: any, email: string) => ({
  id: r.id, author: r.author, author_name: r.author_name, text: r.text, created_at: r.created_at, noted: r.noted_at !== null, mine: r.author === email,
});

commentsApi.get("/photos/:id/comments", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const photo = await readyPhoto(db, c.req.param("id"));
  if (!photo) return c.json({ error: "not found" }, 404);
  const { results } = await db.prepare(
    `SELECT c.*, ${NAME("c.author")} AS author_name FROM comments c WHERE c.photo_id = ? ORDER BY c.created_at, c.id LIMIT 500`,
  ).bind(photo.id).all();
  return c.json({
    comments: results.map((r) => commentOut(r, email)), reactions: await reactionsOf(db, photo.id, email), emojis: EMOJIS,
    visitor_comments: await photoVisitorComments(db, photo.id, email, c.get("role")), // left on a shared album's page (lane Q)
  });
});

commentsApi.post("/photos/:id/comments", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const photo = await readyPhoto(db, c.req.param("id"));
  if (!photo) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  const text = typeof b?.text === "string" ? b.text.trim() : "";
  if (!text || text.length > MAX_COMMENT) return c.json({ error: "invalid body" }, 400);
  const id = newId(), now = Date.now();
  const m = await withMentions(db, text, email);
  await db.batch([
    db.prepare("INSERT INTO comments (id, photo_id, author, text, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, photo.id, email, m.text, now),
    logActivity(db, email, "comment", photo.id, id, now),
    ...(m.others ? [logActivity(db, email, "mention", photo.id, id, now)] : []),
  ]);
  const row = await db.prepare(`SELECT c.*, ${NAME("c.author")} AS author_name FROM comments c WHERE c.id = ?`).bind(id).first();
  return c.json(commentOut(row, email));
});

const getComment = (db: D1Database, photoId: string, cid: string) =>
  ID_RE.test(cid) ? db.prepare(`SELECT c.*, ${NAME("c.author")} AS author_name FROM comments c WHERE c.id = ? AND c.photo_id = ?`).bind(cid, photoId).first<any>() : null;

commentsApi.delete("/photos/:id/comments/:cid", async (c) => {
  const db = c.env.DB, { id, cid } = c.req.param();
  const cm = await getComment(db, id, cid);
  if (!cm) return c.json({ error: "not found" }, 404);
  if (cm.author !== c.get("email") && c.get("role") !== "admin") return c.json({ error: "only its writer or an admin can delete a comment" }, 403);
  await db.batch([
    db.prepare("DELETE FROM comments WHERE id = ?").bind(cid),
    db.prepare("DELETE FROM activity WHERE photo_id = ? AND kind IN ('comment', 'mention') AND detail = ?").bind(id, cid), // no ghost line
  ]);
  return c.json({ ok: true });
});

/**
 * Add a line to the photo's note; its reader then proposes facts to confirm. Compare-and-set on the note (as the help
 * routes' answers do), so two additions at once both land. Null when the note would be too long, or stays busy.
 */
async function appendToNote(db: D1Database, photo: { id: string; note: string | null }, line: string, email: string) {
  let prev = photo.note;
  for (let attempt = 0; attempt < 5; attempt++) {
    const note = prev ? `${prev}\n${line}` : line;
    if (note.length > MAX_NOTE) return null;
    const [w] = await db.batch(await noteStatements(db, photo.id, note, email, prev));
    if (w.meta.changes === 1)
      return db.prepare("SELECT note, note_status FROM photos WHERE id = ?").bind(photo.id).first<{ note: string; note_status: string | null }>();
    prev = (await db.prepare("SELECT note FROM photos WHERE id = ?").bind(photo.id).first<{ note: string | null }>())?.note ?? null;
  }
  return null;
}

commentsApi.post("/photos/:id/comments/:cid/note", async (c) => {
  const db = c.env.DB, { id, cid } = c.req.param();
  const photo = await readyPhoto(db, id);
  const cm = photo && (await getComment(db, id, cid));
  if (!photo || !cm) return c.json({ error: "not found" }, 404);
  // claim the comment first (compare-and-set), so two taps at once add it once; give it back if the note is full
  const claim = await db.prepare("UPDATE comments SET noted_at = ? WHERE id = ? AND noted_at IS NULL").bind(Date.now(), cid).run();
  if (!claim.meta.changes) return c.json({ error: "this comment is already in the note" }, 409);
  const out = await appendToNote(db, photo, `${cm.author_name ?? cm.author} said: ${plainMentions(cm.text).replace(/\s+/g, " ")}`, c.get("email"));
  if (!out) {
    await db.prepare("UPDATE comments SET noted_at = NULL WHERE id = ?").bind(cid).run();
    return c.json({ error: "the photo's note is full or busy; shorten it or try again" }, 409);
  }
  return c.json(out);
});

commentsApi.post("/photos/:id/reactions", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const photo = await readyPhoto(db, c.req.param("id"));
  if (!photo) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  if (!EMOJIS.includes(b?.emoji)) return c.json({ error: "invalid body" }, 400);
  // the reaction's activity row goes and comes with it, so taking a reaction back leaves no ghost line
  const mark = db.prepare("DELETE FROM activity WHERE photo_id = ? AND kind = 'reaction' AND actor_email = ? AND detail = ?").bind(photo.id, email, b.emoji);
  const [del] = await db.batch([db.prepare("DELETE FROM reactions WHERE photo_id = ? AND email = ? AND emoji = ?").bind(photo.id, email, b.emoji), mark]);
  if (!del.meta.changes) {
    const now = Date.now();
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO reactions (photo_id, email, emoji, created_at) VALUES (?, ?, ?, ?)").bind(photo.id, email, b.emoji, now),
      mark, logActivity(db, email, "reaction", photo.id, b.emoji, now),
    ]);
  }
  return c.json({ reactions: await reactionsOf(db, photo.id, email) });
});

// ---- #25 voice review ----

/** {text}: add a spoken (or typed) answer to the photo's note as a new line. */
commentsApi.post("/photos/:id/note/append", async (c) => {
  const db = c.env.DB;
  const photo = await readyPhoto(db, c.req.param("id"));
  if (!photo) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  const text = typeof b?.text === "string" ? b.text.replace(/\s+/g, " ").trim() : "";
  if (!text || text.length > MAX_COMMENT) return c.json({ error: "invalid body" }, 400);
  const out = await appendToNote(db, photo, text, c.get("email"));
  return out ? c.json(out) : c.json({ error: "the photo's note is full or busy; shorten it or try again" }, 409);
});

/**
 * Up to 40 photos to go through by voice (optionally one batch's), those without a note first, each with the caption
 * to read out and one of the AI's questions the note has not answered yet. Hidden photos are left out; sensitive
 * ones are listed and marked, so the app blurs them.
 */
commentsApi.get("/voice-review", async (c) => {
  const db = c.env.DB, batch = c.req.query("batch");
  if (batch !== undefined && !/^[0-9A-Za-z_-]{1,40}$/.test(batch)) return c.json({ error: "bad batch" }, 400);
  const { results } = await db.prepare(
    `SELECT p.id, p.copies_v, p.rotation, p.width, p.height, p.note, ${isSensitive("p")} AS sensitive FROM photos p
     WHERE p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notHidden("p")} ${batch ? "AND p.batch_id = ?" : ""}
     ORDER BY p.note IS NOT NULL, p.batch_id, p.seq, p.id LIMIT 40`,
  ).bind(...(batch ? [batch] : [])).all<any>();
  const shown = await shownValues(db, results.map((r) => r.id));
  return c.json({
    photos: results.map((r) => {
      const s: Record<string, any> = shown.get(r.id) ?? {};
      const qs = Array.isArray(s.open_questions?.value) ? (s.open_questions.value as unknown[]).map(String) : [];
      return {
        ...r, sensitive: !!r.sensitive,
        caption: typeof s.caption?.value === "string" ? s.caption.value : null,
        question: qs.find((q) => q && !(r.note ?? "").includes(`Q: ${q}`)) ?? null,
      };
    }),
  });
});
