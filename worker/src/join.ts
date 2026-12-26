// Requests to join, and invite links. Cloudflare Access lets anyone with an email sign in; the users table decides who
// is family. Someone signed in who is not on it may do exactly three things, all keyed by the email Access verified:
// ask to join, see their request, and see who invited them. index.ts's userAuth hands only those method + path pairs
// to joinRoute() before its members check; joinRoute answers them itself and never passes the request on.
import { Hono, type Context } from "hono";
import { addUser } from "./admin";
import type { HEnv } from "./batches";
import { audit } from "./egress";
import { queueJoinEmail } from "./notify";

export const RELATIONS = ["Child", "Grandchild", "Parent", "Sibling", "Cousin", "Aunt/Uncle", "Niece/Nephew", "In-law", "Spouse/Partner", "Friend", "Other"];
export const MAX_NAME = 80, MAX_DETAIL = 120, MAX_MESSAGE = 1000;
/** No new uninvited requests while this many wait, so a flood of sign-ins can't bury the admin page. A request with a
 * member's invite code doesn't count and isn't stopped. */
export const MAX_PENDING = 50;
/** A declined email may ask again after this long. */
export const ASK_AGAIN_MS = 30 * 864e5;
const EMAIL_RE = /^[^\s@%]+@[^\s@%]+$/;
const CODE = "[A-Za-z0-9_-]{10,64}";
const REF_PATH = new RegExp(`^/api/join/ref/(${CODE})$`);
const CODE_RE = new RegExp(`^${CODE}$`);

type C = Context<HEnv>;
type JoinHandler = (c: C, email: string) => Promise<Response>;

/** The one exception to "members only": a handler for exactly these three routes, or null for anything else. `email`
 * must come from the verified Access JWT. */
export function joinRoute(method: string, path: string): JoinHandler | null {
  if (method === "GET" && path === "/api/join/status") return status;
  if (method === "POST" && path === "/api/join/request") return request;
  const ref = method === "GET" ? REF_PATH.exec(path) : null;
  return ref ? (c) => inviterOf(c, ref[1]) : null;
}

const isMember = async (db: D1Database, email: string) => !!(await db.prepare("SELECT 1 AS x FROM users WHERE email = ?").bind(email).first());

async function status(c: C, email: string) {
  const db = c.env.DB;
  if (await isMember(db, email)) return c.json({ member: true, request: null });
  const r = await db.prepare("SELECT name, relation, relation_detail AS detail, message, status, created_at, decided_at FROM join_requests WHERE email = ?")
    .bind(email).first<{ status: string; decided_at?: number | null }>();
  // approved and removed since, or declined long enough ago: they may ask again. Who decided is never said.
  const open = r && r.status !== "approved" && !(r.status === "declined" && r.decided_at! <= Date.now() - ASK_AGAIN_MS);
  if (r) delete r.decided_at;
  return c.json({ member: false, request: open ? r : null });
}

/** A trimmed string, "" for missing, null for anything else. */
const text = (v: unknown) => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : null);

async function request(c: C, email: string) {
  const b: any = await c.req.json().catch(() => null);
  const name = text(b?.name), detail = text(b?.detail), message = text(b?.message), ref = text(b?.ref);
  if (!name || name.length > MAX_NAME || !RELATIONS.includes(b?.relation) || detail === null || detail.length > MAX_DETAIL ||
      message === null || message.length > MAX_MESSAGE || ref === null)
    return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB;
  if (await isMember(db, email)) return c.json({ error: "already_member" }, 409);
  const now = Date.now(), again = now - ASK_AGAIN_MS;
  const cur = await db.prepare("SELECT status, decided_at FROM join_requests WHERE email = ?").bind(email).first<{ status: string; decided_at: number | null }>();
  if (cur?.status === "declined" && cur.decided_at! > again) return c.json({ error: "declined" }, 409);
  // an unknown code is ignored: the request goes in without an inviter
  const inviter = CODE_RE.test(ref)
    ? (await db.prepare("SELECT email FROM invite_codes WHERE code = ?").bind(ref).first<{ email: string }>())?.email ?? null : null;
  if (cur?.status !== "pending" && !inviter) {
    const n = (await db.prepare("SELECT COUNT(*) AS n FROM join_requests WHERE status = 'pending' AND invited_by IS NULL").first<{ n: number }>())!.n;
    if (n >= MAX_PENDING) return c.json({ error: "too_many_requests" }, 429);
  }
  await db.prepare(
    `INSERT INTO join_requests (email, name, relation, relation_detail, message, invited_by, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?7)
     ON CONFLICT (email) DO UPDATE SET name = excluded.name, relation = excluded.relation, relation_detail = excluded.relation_detail,
       message = excluded.message, invited_by = COALESCE(excluded.invited_by, join_requests.invited_by),
       created_at = CASE WHEN join_requests.status = 'pending' THEN join_requests.created_at ELSE excluded.created_at END,
       status = 'pending', updated_at = excluded.updated_at, decided_by = NULL, decided_at = NULL
     WHERE join_requests.status != 'declined' OR join_requests.decided_at <= ?8`,
  ).bind(email, name, b.relation, detail || null, message || null, inviter, now, again).run();
  // a new request (not an edit of a waiting one): the admins get an email
  if (cur?.status !== "pending") await queueJoinEmail(db, { name, relation: b.relation, detail: detail || null }, now).catch((e) => console.log(`[join] email: ${e}`));
  return c.json({ ok: true });
}

/** Only the inviter's name (their linked person), never their email. known: false for a code that matches no one. */
async function inviterOf(c: C, code: string) {
  const r = await c.env.DB.prepare(
    `SELECT pe.display_name AS name FROM invite_codes ic JOIN users u ON u.email = ic.email LEFT JOIN people pe ON pe.id = u.person_id
     WHERE ic.code = ?`,
  ).bind(code).first<{ name: string | null }>();
  return c.json(r ? { known: true, name: r.name } : { known: false, name: null });
}

// ---- members: my invite link ----

/** 12 url-safe characters from 9 random bytes (72 bits). */
const newCode = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(9)))).replace(/\+/g, "-").replace(/\//g, "_");

/** The member's invite code, made the first time it is asked for and the same ever after. */
export async function inviteCode(db: D1Database, email: string) {
  const get = () => db.prepare("SELECT code FROM invite_codes WHERE email = ?").bind(email).first<{ code: string }>();
  for (let i = 0; i < 3; i++) {
    const r = await get();
    if (r) return r.code;
    await db.prepare("INSERT OR IGNORE INTO invite_codes (code, email, created_at) VALUES (?, ?, ?)").bind(newCode(), email, Date.now()).run();
  }
  return (await get())!.code;
}

export const inviteApi = new Hono<HEnv>();

inviteApi.get("/invite", async (c) => {
  const code = await inviteCode(c.env.DB, c.get("email"));
  return c.json({ code, url: `${new URL(c.req.url).origin}/join?ref=${code}` });
});

// ---- admins: requests to join ----

export const joinAdmin = new Hono<HEnv>();

joinAdmin.use("*", async (c, next) => {
  if (c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  await next();
});

joinAdmin.get("/join-requests", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT r.email, r.name, r.relation, r.relation_detail AS detail, r.message, r.invited_by, r.created_at, r.updated_at,
       (SELECT pe.display_name FROM users u JOIN people pe ON pe.id = u.person_id WHERE u.email = r.invited_by) AS inviter_name
     FROM join_requests r WHERE r.status = 'pending' AND r.email NOT IN (SELECT email FROM users) ORDER BY r.created_at`,
  ).all();
  return c.json({ requests: results });
});

/** The :email param (already decoded by Hono), or null when it can't be an email. */
const emailParam = (c: C) => { const e = c.req.param("email")!.toLowerCase(); return EMAIL_RE.test(e) && e.length <= 254 ? e : null; };

joinAdmin.post("/join-requests/:email/approve", async (c) => {
  const db = c.env.DB, email = emailParam(c);
  if (!email) return c.json({ error: "invalid email" }, 400);
  const req = await db.prepare("SELECT status FROM join_requests WHERE email = ?").bind(email).first<{ status: string }>();
  if (req?.status === "approved") return c.json({ error: "already a user" }, 409); // a second tap, or another admin got there first
  if (req?.status !== "pending") return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => ({}));
  // addUser marks the request approved in the same batch
  const bad = await addUser(db, c.get("email"), email, "member", b?.person_id ?? null, "join");
  if (bad) return c.json({ error: bad[0] }, bad[1]);
  return c.json({ ok: true });
});

const decline = (db: D1Database, actor: string, where: string, ...args: unknown[]) =>
  db.prepare(`UPDATE join_requests SET status = 'declined', decided_by = ?, decided_at = ? WHERE status = 'pending' AND ${where}`).bind(actor, Date.now(), ...args).run();

joinAdmin.post("/join-requests/:email/decline", async (c) => {
  const db = c.env.DB, email = emailParam(c);
  if (!email) return c.json({ error: "invalid email" }, 400);
  if (!(await decline(db, c.get("email"), "email = ?", email)).meta.changes) return c.json({ error: "not found" }, 404);
  await audit(db, c.get("email"), "join_decline", "user", email).run();
  return c.json({ ok: true });
});

/** Closes every waiting request that came without an invite code (e.g. a flood from strangers). They may ask again
 * after ASK_AGAIN_MS, like any declined request. */
joinAdmin.post("/join-requests/decline-uninvited", async (c) => {
  const db = c.env.DB;
  const n = (await decline(db, c.get("email"), "invited_by IS NULL")).meta.changes;
  if (n) await audit(db, c.get("email"), "join_decline_uninvited", "user", "*", { count: n }).run();
  return c.json({ declined: n });
});
