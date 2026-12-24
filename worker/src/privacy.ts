// Hide-in-vault (#17) and the sensitive flag (#20).
// Hidden: left out of every list, search, album, count and share for everyone; only the person who hid it and the
// admins can open it (from the Hidden photos page). Who can hide: anyone who decides for a person tagged in the photo
// (the linked user or the steward), when someone else confirmed that tag, and any admin. Who can unhide: the person who hid it, or an admin.
// Sensitive: any member can flag it; it stays listed (blurred until tapped); only an admin clears it.
// Both block every egress path (egress.ts flaggedPhotos). A back follows its front.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { audit, decidable } from "./egress";
import { withListFields } from "./shown";
import { notFlagged } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;

export type Flags = { id: string; hidden_by: string | null; hidden_at: number | null; sensitive_by: string | null; sensitive_at: number | null };

/** The flags of a ready photo's front (the photo itself, or the front it is the back of); null when not found. */
export const frontFlags = (db: D1Database, id: string) =>
  ID_RE.test(id)
    ? db.prepare(
      `SELECT f.id, f.hidden_by, f.hidden_at, f.sensitive_by, f.sensitive_at
       FROM photos p JOIN photos f ON f.id = COALESCE(p.back_of, p.id) WHERE p.id = ? AND p.status = 'ready'`,
    ).bind(id).first<Flags>()
    : Promise.resolve(null);

/** Whether this user may open the photo at all. */
export const canSee = (f: Flags, email: string, role: string) => f.hidden_at === null || role === "admin" || f.hidden_by === email;

/**
 * Admins always. Otherwise only for a person confirmed in the photo by someone else (so tagging any face as yourself
 * and then hiding the photo doesn't work), and only if this user is that person's linked account or steward.
 */
async function canHide(db: D1Database, photoId: string, email: string, role: string) {
  if (role === "admin") return true;
  const { results } = await db.prepare(
    "SELECT DISTINCT person_id FROM faces WHERE photo_id = ? AND person_id IS NOT NULL AND status = 'confirmed' AND confirmed_by IS NOT ?",
  ).bind(photoId, email).all<{ person_id: string }>();
  return (await decidable(db, results.map((r) => r.person_id), email, role)).size > 0;
}

/** The privacy block of the photo detail. Who flagged a photo sensitive is shown to admins only. */
export async function privacyOf(db: D1Database, f: Flags, email: string, role: string) {
  const admin = role === "admin";
  return {
    hidden: f.hidden_at !== null, hidden_by: f.hidden_by, hidden_at: f.hidden_at,
    can_hide: f.hidden_at === null && (await canHide(db, f.id, email, role)),
    can_unhide: f.hidden_at !== null && (admin || f.hidden_by === email),
    sensitive: f.sensitive_at !== null, sensitive_by: admin ? f.sensitive_by : null, sensitive_at: f.sensitive_at,
    can_clear_sensitive: f.sensitive_at !== null && admin,
  };
}

/** 404 for a photo this user may not see, on every /api/photos/:id route. */
export async function photoGuard(c: any, next: () => Promise<void>) {
  const f = await frontFlags(c.env.DB, c.req.param("id"));
  if (f && !canSee(f, c.get("email"), c.get("role"))) return c.json({ error: "not found" }, 404);
  await next();
}

export const privacyApi = new Hono<HEnv>();

type Change = (db: D1Database, f: Flags, email: string, role: string) =>
  Promise<{ forbidden?: true; stmt?: D1PreparedStatement; action?: string }>;

/**
 * The AI does not read a hidden or sensitive photo: one waiting to be read stops waiting, and one never read goes back
 * in line once neither flag is set.
 */
export const enrichFollows = (db: D1Database, id: string) => [
  db.prepare(`UPDATE photos SET enrich_status = NULL WHERE id = ? AND enrich_status = 'queued' AND NOT ${notFlagged("photos")}`).bind(id),
  db.prepare(
    `UPDATE photos SET enrich_status = 'queued' WHERE id = ? AND enrich_status IS NULL AND enriched_at IS NULL
       AND status = 'ready' AND discarded = 0 AND back_of IS NULL AND ${notFlagged("photos")}`,
  ).bind(id),
];

/** A flag change on the photo's front: 404 when the user can't see it, audited, answers with the new privacy block. */
function change(fn: Change) {
  return async (c: any) => {
    const db: D1Database = c.env.DB;
    const email = c.get("email"), role = c.get("role");
    const f = await frontFlags(db, c.req.param("id"));
    if (!f || !canSee(f, email, role)) return c.json({ error: "not found" }, 404);
    const r = await fn(db, f, email, role);
    if (r.forbidden) return c.json({ error: "forbidden" }, 403);
    if (r.stmt) await db.batch([r.stmt, audit(db, email, r.action!, "photo", f.id), ...enrichFollows(db, f.id)]);
    return c.json({ privacy: await privacyOf(db, (await frontFlags(db, f.id))!, email, role) });
  };
}

privacyApi.post("/photos/:id/hide", change(async (db, f, email, role) => {
  if (f.hidden_at !== null) return {};
  if (!(await canHide(db, f.id, email, role))) return { forbidden: true };
  return { stmt: db.prepare("UPDATE photos SET hidden_by = ?, hidden_at = ? WHERE id = ? AND hidden_at IS NULL").bind(email, Date.now(), f.id), action: "hide" };
}));

privacyApi.post("/photos/:id/unhide", change(async (db, f, email, role) => {
  if (f.hidden_at === null) return {};
  if (role !== "admin" && f.hidden_by !== email) return { forbidden: true };
  return { stmt: db.prepare("UPDATE photos SET hidden_by = NULL, hidden_at = NULL WHERE id = ?").bind(f.id), action: "unhide" };
}));

privacyApi.post("/photos/:id/sensitive", change(async (db, f, email) =>
  f.sensitive_at !== null ? {}
    : { stmt: db.prepare("UPDATE photos SET sensitive_by = ?, sensitive_at = ? WHERE id = ? AND sensitive_at IS NULL").bind(email, Date.now(), f.id), action: "flag_sensitive" }));

privacyApi.delete("/photos/:id/sensitive", change(async (db, f, _email, role) => {
  if (role !== "admin") return { forbidden: true };
  if (f.sensitive_at === null) return {};
  return { stmt: db.prepare("UPDATE photos SET sensitive_by = NULL, sensitive_at = NULL WHERE id = ?").bind(f.id), action: "clear_sensitive" };
}));

/** Hidden photos this user can see: the ones they hid, or all of them for an admin. */
privacyApi.get("/hidden", async (c) => {
  const admin = c.get("role") === "admin";
  const { results } = await c.env.DB.prepare(
    `SELECT id, ready_at, width, height, rotation, copies_v, batch_id, faces_total, identified_count, unidentified_count, ignored_count,
            enrich_status, hidden_by, hidden_at
     FROM photos WHERE status = 'ready' AND discarded = 0 AND back_of IS NULL AND hidden_at IS NOT NULL ${admin ? "" : "AND hidden_by = ?"}
     ORDER BY hidden_at DESC, id DESC LIMIT 500`,
  ).bind(...(admin ? [] : [c.get("email")])).all<{ id: string }>();
  return c.json({ photos: await withListFields(c.env.DB, results) });
});
