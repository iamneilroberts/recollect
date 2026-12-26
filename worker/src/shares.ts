// Share links (/api/shares) and the people side of egress (/api/photos/:id/egress, /api/requests).
import { Hono } from "hono";
import { targetPhotoIds, targetTitle } from "./albums";
import type { HEnv } from "./batches";
import { audit, canDecide, checkEgress, decidable, egressPeople, egressStates, flaggedPhotos, myRequests, stateOf } from "./egress";
import { sha256Hex } from "./priors";
import { liveComments } from "./sharecomments";
import { newId } from "./ulid";

const ID_RE = /^[0-9A-Z]{26}$/;
const DAY = 86_400_000;

/** 128 random bits, base64url (22 chars). Only its SHA-256 is stored. */
export function newToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

type ShareRow = {
  id: string; target_type: string; target_id: string; allow_download: number; expires_at: number; revoked_at: number | null;
  created_by: string; created_at: number; view_count: number; last_viewed_at: number | null; allow_comments: number;
};
const SHARE_COLS = "id, target_type, target_id, allow_download, expires_at, revoked_at, created_by, created_at, view_count, last_viewed_at, allow_comments";

/** A share as the app sees it, with how many of its photos would show, wait, or stay hidden right now. */
async function shareOut(db: D1Database, s: ShareRow) {
  const ids = (await targetPhotoIds(db, s.target_type, s.target_id)) ?? [];
  const states = [...(await egressStates(db, ids)).values()];
  const n = (st: string) => states.filter((x) => x === st).length;
  return {
    ...s, allow_download: !!s.allow_download, title: await targetTitle(db, s.target_type, s.target_id),
    visible: n("allowed"), pending: n("pending"), blocked: n("blocked"),
    allow_comments: !!s.allow_comments, visitor_comments: await liveComments(db, s.id),
  };
}

/** A smart gallery's link is read-only: never any download of originals (#30). */
const readOnly = (b: { target_id: string }) => b.target_id.startsWith("gallery:");

export const sharesApi = new Hono<HEnv>();

sharesApi.post("/", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const days = b?.expires_days ?? 30;
  if (!b || !["album", "photo"].includes(b.target_type) || typeof b.target_id !== "string" || b.target_id.length > 100 ||
      !(Number.isInteger(days) && days >= 1 && days <= 365) || !(b.allow_download === undefined || typeof b.allow_download === "boolean") ||
      !(b.allow_comments === undefined || typeof b.allow_comments === "boolean"))
    return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB;
  const ids = await targetPhotoIds(db, b.target_type, b.target_id);
  if (!ids) return c.json({ error: "unknown target" }, 400);
  const token = newToken();
  const id = newId();
  const now = Date.now();
  const email = c.get("email");
  const expires = now + days * DAY;
  await db.batch([
    db.prepare(
      `INSERT INTO shares (id, token_hash, target_type, target_id, allow_download, expires_at, created_by, created_at, allow_comments)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, await sha256Hex(token), b.target_type, b.target_id, readOnly(b) ? 0 : b.allow_download ? 1 : 0, expires, email, now, b.allow_comments === false ? 0 : 1),
    audit(db, email, "share_create", "share", id, { target_type: b.target_type, target_id: b.target_id, expires_at: expires, allow_download: !readOnly(b) && !!b.allow_download, allow_comments: b.allow_comments !== false }),
  ]);
  // the people a photo waits on are asked now, before anyone opens the link
  await checkEgress(db, ids, "share", { requested_by: email, share_id: id });
  const row = await db.prepare(`SELECT ${SHARE_COLS} FROM shares WHERE id = ?`).bind(id).first<ShareRow>();
  return c.json({ share: await shareOut(db, row!), url: `${new URL(c.req.url).origin}/s/${token}` });
});

sharesApi.get("/", async (c) => {
  const where: string[] = [];
  const args: string[] = [];
  if (c.get("role") !== "admin") { where.push("created_by = ?"); args.push(c.get("email")); }
  for (const k of ["target_type", "target_id"]) {
    const v = c.req.query(k);
    if (v) { where.push(`${k} = ?`); args.push(v); }
  }
  const { results } = await c.env.DB.prepare(
    `SELECT ${SHARE_COLS} FROM shares ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT 200`,
  ).bind(...args).all<ShareRow>();
  const shares = [];
  for (const s of results) shares.push(await shareOut(c.env.DB, s));
  return c.json({ shares });
});

sharesApi.post("/:id/revoke", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const s = ID_RE.test(id) ? await db.prepare("SELECT id, created_by, revoked_at FROM shares WHERE id = ?").bind(id).first<any>() : null;
  if (!s) return c.json({ error: "not found" }, 404);
  if (s.created_by !== c.get("email") && c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  if (s.revoked_at === null)
    await db.batch([
      db.prepare("UPDATE shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(Date.now(), id),
      audit(db, c.get("email"), "share_revoke", "share", id),
    ]);
  return c.json({ ok: true });
});

// ---- per-photo egress and requests (/api) ----

export const egressApi = new Hono<HEnv>();

async function photoEgress(db: D1Database, photoId: string, email: string, role: string) {
  const people = (await egressPeople(db, [photoId])).get(photoId) ?? [];
  const can = await decidable(db, people.map((p) => p.person_id), email, role);
  // hidden or sensitive blocks it whatever the people allow
  const state = (await flaggedPhotos(db, [photoId])).size ? "blocked" : stateOf(people);
  return { state, people: people.map((p) => ({ ...p, can_edit: can.has(p.person_id) })) };
}

const readyPhoto = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare("SELECT id FROM photos WHERE id = ? AND status = 'ready'").bind(id).first() : Promise.resolve(null);

egressApi.get("/photos/:id/egress", async (c) => {
  const id = c.req.param("id");
  if (!(await readyPhoto(c.env.DB, id))) return c.json({ error: "not found" }, 404);
  return c.json(await photoEgress(c.env.DB, id, c.get("email"), c.get("role")));
});

egressApi.put("/photos/:id/egress", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  if (!(await readyPhoto(db, id))) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  if (!b || typeof b.person_id !== "string" || !ID_RE.test(b.person_id) || !(b.decision === null || ["allow", "deny"].includes(b.decision)))
    return c.json({ error: "invalid body" }, 400);
  if (!(await db.prepare("SELECT 1 AS x FROM people WHERE id = ?").bind(b.person_id).first())) return c.json({ error: "unknown person" }, 400);
  const email = c.get("email");
  if (!(await canDecide(db, b.person_id, email, c.get("role")))) return c.json({ error: "forbidden" }, 403);
  const now = Date.now();
  await db.batch([
    b.decision === null
      ? db.prepare("DELETE FROM egress_overrides WHERE photo_id = ? AND person_id = ?").bind(id, b.person_id)
      : db.prepare(
        `INSERT INTO egress_overrides (photo_id, person_id, decision, decided_by, decided_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (photo_id, person_id) DO UPDATE SET decision = excluded.decision, decided_by = excluded.decided_by, decided_at = excluded.decided_at`,
      ).bind(id, b.person_id, b.decision, email, now),
    // a direct decision answers a request waiting on it
    ...(b.decision === null ? [] : [db.prepare(
      "UPDATE egress_requests SET status = ?, decided_by = ?, decided_at = ? WHERE photo_id = ? AND person_id = ? AND status = 'pending'",
    ).bind(b.decision === "allow" ? "approved" : "denied", email, now, id, b.person_id)]),
    audit(db, email, "egress_override", "photo", id, { person_id: b.person_id, decision: b.decision }),
  ]);
  return c.json(await photoEgress(db, id, email, c.get("role")));
});

/** The requests this user can decide, as GET /api/requests lists them (Home's notices reuse it). */
export async function requestList(db: D1Database, email: string, role: string) {
  const rows = await myRequests(db, email, role);
  const titles = new Map<string, string | null>();
  for (const sid of new Set(rows.map((r) => r.share_id).filter(Boolean))) {
    const s = await db.prepare("SELECT target_type, target_id FROM shares WHERE id = ?").bind(sid).first<any>();
    titles.set(sid, s ? await targetTitle(db, s.target_type, s.target_id) : null);
  }
  // from: who asked, as their linked person's name when they have one, else their email
  const names = new Map((await db.prepare(
    "SELECT u.email, pe.display_name AS name FROM users u JOIN people pe ON pe.id = u.person_id WHERE u.email IN (SELECT value FROM json_each(?))",
  ).bind(JSON.stringify([...new Set(rows.map((r) => r.requested_by))])).all<{ email: string; name: string }>()).results.map((r) => [r.email, r.name]));
  return rows.map((r) => ({
    id: r.id as string, photo: { id: r.photo_id as string, copies_v: r.copies_v, rotation: r.rotation }, person: { id: r.person_id as string, name: r.name as string },
    purpose: r.purpose as string, share_title: r.share_id ? titles.get(r.share_id) ?? null : null, requested_by: r.requested_by as string, from: names.get(r.requested_by) ?? (r.requested_by as string), created_at: r.created_at as number,
  }));
}

egressApi.get("/requests", async (c) => c.json({ requests: await requestList(c.env.DB, c.get("email"), c.get("role")) }));

type Verdict = { ok: true } | { error: string; status: 403 | 404 | 409 };

/** One decision on one request, with the checks POST /api/requests/:id makes. The bulk route loops over this. */
async function decideRequest(db: D1Database, id: string, decision: "approve" | "deny", email: string, role: string): Promise<Verdict> {
  const r = ID_RE.test(id) ? await db.prepare("SELECT id, photo_id, person_id, status FROM egress_requests WHERE id = ?").bind(id).first<any>() : null;
  if (!r) return { error: "not found", status: 404 };
  if (!(await canDecide(db, r.person_id, email, role))) return { error: "forbidden", status: 403 };
  if (r.status !== "pending") return { error: "already decided", status: 409 };
  // an OK only answers a person still waiting to be asked: one who has since chosen "never" stays never
  if (decision === "approve" && (await egressPeople(db, [r.photo_id])).get(r.photo_id)?.find((p) => p.person_id === r.person_id)?.decision !== "ask")
    return { error: "no longer waiting", status: 409 };
  const now = Date.now();
  const override = decision === "approve" ? "allow" : "deny";
  // one transaction, both writes guarded on the request still pending, so of two racing deciders only one wins
  const [, upd] = await db.batch([
    db.prepare(
      `INSERT INTO egress_overrides (photo_id, person_id, decision, decided_by, decided_at)
       SELECT photo_id, person_id, ?, ?, ? FROM egress_requests WHERE id = ? AND status = 'pending'
       ON CONFLICT (photo_id, person_id) DO UPDATE SET decision = excluded.decision, decided_by = excluded.decided_by, decided_at = excluded.decided_at`,
    ).bind(override, email, now, id),
    db.prepare("UPDATE egress_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
      .bind(decision === "approve" ? "approved" : "denied", email, now, id),
  ]);
  if (upd.meta.changes !== 1) return { error: "already decided", status: 409 };
  await audit(db, email, "request_decision", "egress_request", id, { decision, photo_id: r.photo_id, person_id: r.person_id }).run();
  return { ok: true };
}

const MAX_BULK = 50; // each id is about five queries

/** {ids, decision}: each id goes through the single decision above; ids this user can't decide are skipped, not applied. */
egressApi.post("/requests/bulk", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!b || !["approve", "deny"].includes(b.decision) || !Array.isArray(b.ids) || !b.ids.length || b.ids.length > MAX_BULK || !b.ids.every((x: unknown) => typeof x === "string"))
    return c.json({ error: "invalid body" }, 400);
  const done: string[] = [], skipped: { id: string; error: string }[] = [];
  for (const id of new Set<string>(b.ids)) {
    const v = await decideRequest(c.env.DB, id, b.decision, c.get("email"), c.get("role"));
    if ("ok" in v) done.push(id); else skipped.push({ id, error: v.error });
  }
  return c.json({ done, skipped });
});

egressApi.post("/requests/:id", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!b || !["approve", "deny"].includes(b.decision)) return c.json({ error: "invalid body" }, 400);
  const v = await decideRequest(c.env.DB, c.req.param("id"), b.decision, c.get("email"), c.get("role"));
  return "ok" in v ? c.json({ ok: true }) : c.json({ error: v.error }, v.status);
});
