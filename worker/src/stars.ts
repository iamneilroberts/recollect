// #37: a per-user favourite star. Each person's stars are their own; nobody else sees them.
import { Hono } from "hono";
import type { HEnv } from "./batches";

const ID_RE = /^[0-9A-Z]{26}$/;

export const starsApi = new Hono<HEnv>();

starsApi.put("/photos/:id/star", async (c) => {
  const id = c.req.param("id");
  const b: any = await c.req.json().catch(() => null);
  if (!ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  if (!b || typeof b.starred !== "boolean") return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB, email = c.get("email");
  if (!(await db.prepare("SELECT 1 AS x FROM photos WHERE id = ? AND status = 'ready'").bind(id).first())) return c.json({ error: "not found" }, 404);
  await (b.starred
    ? db.prepare("INSERT OR IGNORE INTO stars (email, photo_id, created_at) VALUES (?, ?, ?)").bind(email, id, Date.now())
    : db.prepare("DELETE FROM stars WHERE email = ? AND photo_id = ?").bind(email, id)
  ).run();
  return c.json({ starred: b.starred });
});

export const isStarred = async (db: D1Database, email: string, id: string) =>
  !!(await db.prepare("SELECT 1 AS x FROM stars WHERE email = ? AND photo_id = ?").bind(email, id).first());
