// #40 Home: "what's new this week" for the signed-in landing page, in one request.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { isSensitive, notHidden } from "./visibility";
import { requestList } from "./shares";
import { questionList } from "./help";

export const WEEK = 7 * 24 * 60 * 60 * 1000;
const LIVE = `status = 'ready' AND discarded = 0 AND back_of IS NULL AND ${notHidden("photos")}`; // hidden photos (#17) never count

export const homeApi = new Hono<HEnv>();

homeApi.get("/home", async (c) => {
  const db = c.env.DB, since = Date.now() - WEEK;
  const [me, added, recent, enriched, named, places, events, notes] = await Promise.all([
    db.prepare("SELECT pe.display_name AS name FROM users u JOIN people pe ON pe.id = u.person_id WHERE u.email = ?")
      .bind(c.get("email")).first<{ name: string }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM photos WHERE ${LIVE} AND ready_at >= ?`).bind(since).first<{ n: number }>(),
    db.prepare(`SELECT id, rotation, copies_v, ${isSensitive("photos")} AS sensitive FROM photos WHERE ${LIVE} AND ready_at >= ? ORDER BY ready_at DESC, id DESC LIMIT 8`)
      .bind(since).all(),
    db.prepare(`SELECT COUNT(*) AS n FROM photos WHERE ${LIVE} AND enriched_at >= ?`).bind(since).first<{ n: number }>(),
    // people a person named this week, and in how many photos
    db.prepare(
      `SELECT pe.id, pe.display_name AS name, COUNT(DISTINCT f.photo_id) AS photos
       FROM faces f JOIN people pe ON pe.id = f.person_id
       WHERE f.status = 'confirmed' AND f.confirmed_at >= ? AND f.photo_id IN (SELECT id FROM photos WHERE ${LIVE})
       GROUP BY pe.id ORDER BY photos DESC, pe.display_name LIMIT 5`,
    ).bind(since).all(),
    db.prepare("SELECT id, name, city, state FROM places WHERE created_at >= ? ORDER BY created_at DESC LIMIT 5").bind(since).all(),
    db.prepare("SELECT id, name FROM events WHERE created_at >= ? ORDER BY created_at DESC LIMIT 5").bind(since).all(),
    db.prepare(
      `SELECT n.id, n.text, n.target_type, n.target_id, (SELECT COUNT(DISTINCT np.photo_id) FROM note_photos np WHERE np.note_id = n.id AND np.photo_id IN (SELECT id FROM photos WHERE ${LIVE})) AS photos
       FROM notes n WHERE n.status = 'applied' AND n.applied_at >= ? ORDER BY n.applied_at DESC LIMIT 5`,
    ).bind(since).all(),
  ]);
  return c.json({
    name: me?.name ?? null,
    added: added?.n ?? 0,
    recent: recent.results.map((r: any) => ({ ...r, sensitive: !!r.sensitive })),
    enriched: enriched?.n ?? 0,
    named: named.results,
    places: places.results,
    events: events.results,
    notes: notes.results,
  });
});

// Notices: what waits on this person personally (sharing requests they decide, family questions to them). Home shows
// the new ones in full once; `seen` (the newest time shown, per person in `settings`) tells new from old.
const seenKey = (email: string) => `home_seen:${email}`;

homeApi.get("/home/notices", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const [requests, questions, seen] = await Promise.all([
    requestList(db, email, "member"), // an admin's own and stewarded requests only; the Requests page has the family's
    questionList(db, email),
    db.prepare("SELECT value FROM settings WHERE key = ?").bind(seenKey(email)).first<{ value: string }>().then((r) => Number(r?.value ?? 0)),
  ]);
  const asked = [...new Set(requests.map((r) => r.requested_by))];
  const names = new Map((await db.prepare(
    "SELECT u.email, pe.display_name AS name FROM users u JOIN people pe ON pe.id = u.person_id WHERE u.email IN (SELECT value FROM json_each(?))",
  ).bind(JSON.stringify(asked)).all<{ email: string; name: string }>()).results.map((r) => [r.email, r.name]));
  const items = [
    ...requests.map((r) => ({ kind: "request" as const, ...r, from: names.get(r.requested_by) ?? r.requested_by })),
    ...questions.map((q) => ({ kind: "question" as const, id: q.id, photo: { id: q.photo_id, copies_v: q.copies_v, rotation: q.rotation }, text: q.text, from: q.asker, created_at: q.created_at })),
  ].sort((a, b) => b.created_at - a.created_at).map((x) => ({ ...x, new: x.created_at > seen }));
  return c.json({ seen, items });
});

/** {at}: the newest notice time Home has shown this person. Never moves back, never past now. */
homeApi.post("/home/notices/seen", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!Number.isInteger(b?.at) || b.at < 0) return c.json({ error: "invalid body" }, 400);
  const email = c.get("email"), now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (key) DO UPDATE SET value = CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT), updated_at = excluded.updated_at`,
  ).bind(seenKey(email), String(Math.min(b.at, now)), email, now).run();
  return c.json({ ok: true });
});
