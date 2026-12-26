// Admin page (#29): add, change and remove users. Admins only, checked here on every route.
// Signing in also needs the Cloudflare Access allow policy (dashboard); this only manages the users table.
// Removing a user deletes only their users row: tags, notes, albums and shares keep their email as the author.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { audit } from "./egress";

const ID_RE = /^[0-9A-Z]{26}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLES = ["admin", "member"];

export const adminApi = new Hono<HEnv>();

adminApi.use("*", async (c, next) => {
  if (c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  await next();
});

const userOut = (db: D1Database, email: string) => db.prepare(
  `SELECT u.email, u.role, u.person_id, pe.display_name AS person_name, u.created_at
   FROM users u LEFT JOIN people pe ON pe.id = u.person_id WHERE u.email = ?`,
).bind(email).first();

adminApi.get("/users", async (c) => {
  const db = c.env.DB;
  const [users, people] = await Promise.all([
    db.prepare(
      `SELECT u.email, u.role, u.person_id, pe.display_name AS person_name, u.created_at
       FROM users u LEFT JOIN people pe ON pe.id = u.person_id ORDER BY u.email`,
    ).all(),
    db.prepare(
      `SELECT pe.id, pe.display_name, pe.steward_email, (SELECT u.email FROM users u WHERE u.person_id = pe.id) AS linked_email
       FROM people pe ORDER BY pe.display_name COLLATE NOCASE, pe.id`,
    ).all(),
  ]);
  return c.json({ users: users.results, people: people.results });
});

/** 400/409 for a person_id that is malformed, unknown, or linked to another account; null when fine. */
async function personProblem(db: D1Database, pid: unknown, email: string): Promise<[string, 400 | 409] | null> {
  if (pid === undefined || pid === null) return null;
  if (typeof pid !== "string" || !ID_RE.test(pid)) return ["invalid body", 400];
  if (!(await db.prepare("SELECT 1 AS x FROM people WHERE id = ?").bind(pid).first())) return ["unknown person", 400];
  if (await db.prepare("SELECT 1 AS x FROM users WHERE person_id = ? AND email != ?").bind(pid, email).first())
    return ["person already linked to another account", 409];
  return null;
}

/** Adds a user: "Add someone" on the Admin page and approving a request to join (join.ts, via "join") both come here.
 * Any request to join from that email is marked approved in the same batch. Returns the error and status to send, or
 * null when the user was added. */
export async function addUser(db: D1Database, actor: string, rawEmail: unknown, role: unknown, personId: unknown, via?: string): Promise<[string, 400 | 409] | null> {
  const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > 254 || typeof role !== "string" || !ROLES.includes(role)) return ["invalid body", 400];
  if (await db.prepare("SELECT 1 AS x FROM users WHERE email = ?").bind(email).first()) return ["already a user", 409];
  const bad = await personProblem(db, personId, email);
  if (bad) return bad;
  const now = Date.now();
  try {
    await db.batch([
      db.prepare("INSERT INTO users (email, role, person_id, created_at) VALUES (?, ?, ?, ?)").bind(email, role, personId ?? null, now),
      audit(db, actor, "user_add", "user", email, { role, person_id: personId ?? null, ...(via ? { via } : {}) }),
      db.prepare("UPDATE join_requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE email = ? AND status != 'approved'").bind(actor, now, email),
    ]);
  } catch (e) {
    // two admins adding the same email at once: the second loses the race on users.email UNIQUE
    if (/UNIQUE constraint failed: users\.email/.test(String(e))) return ["already a user", 409];
    throw e;
  }
  return null;
}

adminApi.post("/users", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const bad = await addUser(c.env.DB, c.get("email"), b?.email, b?.role, b?.person_id);
  if (bad) return c.json({ error: bad[0] }, bad[1]);
  return c.json({ user: await userOut(c.env.DB, b.email.trim().toLowerCase()) });
});

/** SQL guard, part of the write itself so two racing admins can't both pass it: this row is not the last admin. */
const NOT_LAST_ADMIN = "(role != 'admin' OR (SELECT COUNT(*) FROM users o WHERE o.role = 'admin' AND o.email != users.email) >= 1)";
const LAST_ADMIN = { error: "there must be at least one admin" };

adminApi.patch("/users/:email", async (c) => {
  const email = decodeURIComponent(c.req.param("email")).toLowerCase();
  const db = c.env.DB;
  const cur = await db.prepare("SELECT role FROM users WHERE email = ?").bind(email).first<{ role: string }>();
  if (!cur) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  if (!b || !(b.role === undefined || ROLES.includes(b.role)) || (b.role === undefined && b.person_id === undefined))
    return c.json({ error: "invalid body" }, 400);
  const bad = await personProblem(db, b.person_id, email);
  if (bad) return c.json({ error: bad[0] }, bad[1]);
  const sets: string[] = [], args: unknown[] = [];
  if (b.role !== undefined) { sets.push("role = ?"); args.push(b.role); }
  if (b.person_id !== undefined) { sets.push("person_id = ?"); args.push(b.person_id); }
  const guard = b.role === "member" ? ` AND ${NOT_LAST_ADMIN}` : "";
  const r = await db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE email = ?${guard}`).bind(...args, email).run();
  if (!r.meta.changes) return c.json(LAST_ADMIN, 409);
  await audit(db, c.get("email"), "user_change", "user", email, { role: b.role, person_id: b.person_id }).run();
  return c.json({ user: await userOut(db, email) });
});

adminApi.delete("/users/:email", async (c) => {
  const email = decodeURIComponent(c.req.param("email")).toLowerCase();
  if (email === c.get("email")) return c.json({ error: "you can't remove yourself" }, 400);
  const db = c.env.DB;
  const cur = await db.prepare("SELECT role FROM users WHERE email = ?").bind(email).first<{ role: string }>();
  if (!cur) return c.json({ error: "not found" }, 404);
  const r = await db.prepare(`DELETE FROM users WHERE email = ? AND ${NOT_LAST_ADMIN}`).bind(email).run();
  if (!r.meta.changes) return c.json(LAST_ADMIN, 409);
  await db.batch([
    db.prepare("DELETE FROM notify_prefs WHERE email = ?").bind(email),
    db.prepare("DELETE FROM settings WHERE key = ?").bind(`home_seen:${email}`), // Home's notices (home.ts)
    db.prepare("DELETE FROM invite_codes WHERE email = ?").bind(email), // their invite link stops working (join.ts)
    db.prepare("DELETE FROM join_requests WHERE email = ?").bind(email), // they may ask to join again
    db.prepare("DELETE FROM settings WHERE key = ?").bind(`activity_seen:${email}`), // the bell (activity.ts)
    db.prepare("DELETE FROM activity WHERE actor_email = ?").bind(email),
    audit(db, c.get("email"), "user_remove", "user", email, { role: cur.role }),
  ]);
  return c.json({ ok: true });
});
