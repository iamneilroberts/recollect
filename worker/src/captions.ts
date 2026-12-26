// A photo's caption as people typed it, and its history. Every save is a new locked 'user' assertion and the one before
// is superseded, never deleted, so the history is the photo's caption rows. Any member can write a caption (PATCH
// /api/photos/:id); only an admin can read the history and put an earlier version back. A restore is a person's edit:
// a new row, logged as an edit like any other, and locked, so the AI never writes over it.
import { Hono } from "hono";
import { logEdits } from "./activity";
import type { HEnv } from "./batches";
import { dropPending } from "./enrich";
import { MEMBER, NAME } from "./goals";

const ID_RE = /^[0-9A-Z]{26}$/;

/** Statements: `caption` (trimmed; null or "" removes it) becomes the photo's typed caption, written by `email`. */
export function captionStatements(db: D1Database, photoId: string, caption: string | null, email: string): D1PreparedStatement[] {
  const stmts = [
    db.prepare(
      "UPDATE assertions SET status = 'superseded' WHERE subject_type = 'photo' AND subject_id = ? AND field = 'caption' AND source = 'user' AND status != 'superseded'",
    ).bind(photoId),
    dropPending(db, photoId, "caption"),
  ];
  if (caption) stmts.push(db.prepare(
    `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_by, created_at)
     VALUES ('photo', ?, 'caption', ?, 'user', NULL, '[]', 'accepted', 1, ?, ?)`,
  ).bind(photoId, JSON.stringify(caption), email, Date.now()), ...logEdits(db, email, "caption", [photoId]));
  return stmts;
}

export const captionsApi = new Hono<HEnv>();

captionsApi.use("/photos/:id/caption/*", async (c, next) => {
  if (c.get("role") !== "admin") return c.json({ error: "only an admin can see or restore earlier captions" }, 403);
  const id = c.req.param("id");
  if (!ID_RE.test(id) || !(await c.env.DB.prepare("SELECT 1 AS x FROM photos WHERE id = ? AND status = 'ready'").bind(id).first()))
    return c.json({ error: "not found" }, 404);
  await next();
});

/** Every caption people typed for this photo, newest first: who, when, and which one shows now. */
captionsApi.get("/photos/:id/caption/history", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.value, a.created_at, a.status != 'superseded' AS current, a.created_by AS email, ${NAME} AS by_name
     FROM assertions a LEFT ${MEMBER("a.created_by")}
     WHERE a.subject_type = 'photo' AND a.subject_id = ? AND a.field = 'caption' AND a.source = 'user'
     ORDER BY a.created_at DESC, a.id DESC LIMIT 100`,
  ).bind(c.req.param("id")).all<{ id: number; value: string; created_at: number; current: number; email: string | null; by_name: string | null }>();
  return c.json({
    history: results.map((r) => ({
      id: r.id, caption: JSON.parse(r.value), created_at: r.created_at, current: !!r.current,
      by: r.by_name ?? r.email?.split("@")[0] ?? null, // a removed user keeps their email as the author
    })),
  });
});

/** {assertion_id}: put that earlier caption back, as a new caption written by this admin. */
captionsApi.post("/photos/:id/caption/restore", async (c) => {
  const db = c.env.DB, id = c.req.param("id");
  const b: any = await c.req.json().catch(() => null);
  if (!Number.isInteger(b?.assertion_id)) return c.json({ error: "invalid body" }, 400);
  const row = await db.prepare(
    "SELECT value FROM assertions WHERE id = ? AND subject_type = 'photo' AND subject_id = ? AND field = 'caption' AND source = 'user'",
  ).bind(b.assertion_id, id).first<{ value: string }>();
  if (!row) return c.json({ error: "not a caption of this photo" }, 400);
  // already the caption showing: nothing to write, no new version, no activity line
  const now = await db.prepare(
    "SELECT value FROM assertions WHERE subject_type = 'photo' AND subject_id = ? AND field = 'caption' AND source = 'user' AND status != 'superseded' ORDER BY id DESC LIMIT 1",
  ).bind(id).first<{ value: string }>();
  if (now?.value === row.value) return c.json({ caption: JSON.parse(row.value), unchanged: true });
  await db.batch(captionStatements(db, id, JSON.parse(row.value), c.get("email")));
  return c.json({ caption: JSON.parse(row.value) });
});
