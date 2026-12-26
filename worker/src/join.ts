// Requests to join, and invite links. Cloudflare Access lets anyone with an email sign in; the users table decides who
// is family. Someone signed in who is not on it may do exactly three things, all keyed by the email Access verified:
// ask to join, see their request, and see who invited them. index.ts's userAuth hands only those method + path pairs
// to joinRoute() before its members check; joinRoute answers them itself and never passes the request on.
import { Hono, type Context } from "hono";
import { addUser } from "./admin";
import type { HEnv } from "./batches";
import { audit } from "./egress";

export const RELATIONS = ["Child", "Grandchild", "Parent", "Sibling", "Cousin", "Aunt/Uncle", "Niece/Nephew", "In-law", "Spouse/Partner", "Friend", "Other"];
export const MAX_NAME = 80, MAX_DETAIL = 120, MAX_MESSAGE = 1000;
/** No new requests while this many wait, so a flood of sign-ins can't bury the admin page. */
export const MAX_PENDING = 50;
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
  const r = await db.prepare("SELECT name, relation, relation_detail AS detail, message, status, created_at FROM join_requests WHERE email = ?")
    .bind(email).first<{ status: string }>();
  // approved, then removed later: they may ask again. Who decided is never said.
  return c.json({ member: false, request: r && r.status !== "approved" ? r : null });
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
  const cur = await db.prepare("SELECT status FROM join_requests WHERE email = ?").bind(email).first<{ status: string }>();
  if (cur?.status === "declined") return c.json({ error: "declined" }, 409);
  if (cur?.status !== "pending") {
    const n = (await db.prepare("SELECT COUNT(*) AS n FROM join_requests WHERE status = 'pending'").first<{ n: number }>())!.n;
    if (n >= MAX_PENDING) return c.json({ error: "too_many_requests" }, 429);
  }
  // an unknown code is ignored: the request goes in without an inviter
  const inviter = CODE_RE.test(ref)
    ? (await db.prepare("SELECT email FROM invite_codes WHERE code = ?").bind(ref).first<{ email: string }>())?.email ?? null : null;
  const now = Date.now();
  await db.prepare(
    `INSERT INTO join_requests (email, name, relation, relation_detail, message, invited_by, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?7)
     ON CONFLICT (email) DO UPDATE SET name = excluded.name, relation = excluded.relation, relation_detail = excluded.relation_detail,
       message = excluded.message, invited_by = COALESCE(excluded.invited_by, join_requests.invited_by),
       created_at = CASE WHEN join_requests.status = 'pending' THEN join_requests.created_at ELSE excluded.created_at END,
       status = 'pending', updated_at = excluded.updated_at, decided_by = NULL, decided_at = NULL
     WHERE join_requests.status != 'declined'`,
  ).bind(email, name, b.relation, detail || null, message || null, inviter, now).run();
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
     FROM join_requests r WHERE r.status = 'pending' ORDER BY r.created_at`,
  ).all();
  return c.json({ requests: results });
});

const pending = (db: D1Database, email: string) =>
  db.prepare("SELECT email FROM join_requests WHERE email = ? AND status = 'pending'").bind(email).first<{ email: string }>();

joinAdmin.post("/join-requests/:email/approve", async (c) => {
  const db = c.env.DB, email = decodeURIComponent(c.req.param("email")).toLowerCase();
  if (!(await pending(db, email))) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => ({}));
  const decided = db.prepare("UPDATE join_requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE email = ?").bind(c.get("email"), Date.now(), email);
  const bad = await addUser(db, c.get("email"), email, "member", b?.person_id ?? null, [decided]);
  // added by hand meanwhile: nothing left to do but close the request
  if (bad?.[0] === "already a user") await decided.run();
  else if (bad) return c.json({ error: bad[0] }, bad[1]);
  return c.json({ ok: true });
});

joinAdmin.post("/join-requests/:email/decline", async (c) => {
  const db = c.env.DB, email = decodeURIComponent(c.req.param("email")).toLowerCase();
  const r = await db.prepare("UPDATE join_requests SET status = 'declined', decided_by = ?, decided_at = ? WHERE email = ? AND status = 'pending'")
    .bind(c.get("email"), Date.now(), email).run();
  if (!r.meta.changes) return c.json({ error: "not found" }, 404);
  await audit(db, c.get("email"), "join_decline", "user", email).run();
  return c.json({ ok: true });
});
