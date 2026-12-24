// Smart galleries (#30): a saved search, shown live, publishable as a read-only share link.
// A published gallery is an ordinary share row with target_id 'gallery:<id>' (albums.ts resolves it), so the
// link gets the same egress check, revoke, expiry and rate limit as an album link, and never allows downloads.
// Viewers of a published gallery can suggest a correction (a note for members) or ask for a photo to come out
// (it comes out at once; a member then keeps it out or puts it back).
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { audit, egressStates } from "./egress";
import { findPhotos, parseFilters, type Filters } from "./search";
import { withListFields } from "./shown";
import { newId } from "./ulid";
import { isSensitive, notHidden } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
const MAX_GALLERY = 2000;
export const MAX_SUGGESTION = 1000;

type GalleryRow = { id: string; title: string; filters: string; created_by: string; created_at: number; updated_at: number };

export const getGallery = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare("SELECT * FROM galleries WHERE id = ?").bind(id).first<GalleryRow>() : Promise.resolve(null);

/** The gallery's photo ids now (its search, as its maker's stars), less any taken down; null when it is gone. `only`: check just these. */
export async function galleryPhotoIds(db: D1Database, id: string, only?: string[]): Promise<string[] | null> {
  const g = await getGallery(db, id);
  if (!g) return null;
  const f = parseFilters(JSON.parse(g.filters));
  const hits = f ? await findPhotos(db, f, g.created_by, only) : null;
  if (!hits) return [];
  const { results } = await db.prepare("SELECT photo_id FROM gallery_takedowns WHERE gallery_id = ? AND status != 'restored'")
    .bind(id).all<{ photo_id: string }>();
  const out = new Set(results.map((r) => r.photo_id));
  return hits.map((p) => p.id).filter((p) => !out.has(p)).slice(0, MAX_GALLERY);
}

/** Takes a photo out of a gallery at once, pending a member's review. Idempotent: one open request per photo. */
export async function requestTakedown(db: D1Database, galleryId: string, photoId: string, shareId: string, reason: string | null) {
  const r = await db.prepare(
    `INSERT OR IGNORE INTO gallery_takedowns (id, gallery_id, photo_id, share_id, reason, status, requested_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
  ).bind(newId(), galleryId, photoId, shareId, reason, Date.now()).run();
  if (r.meta.changes) await audit(db, `share:${shareId}`, "takedown_request", "photo", photoId, { gallery_id: galleryId }).run();
}

/** At most this many open suggestions per gallery, so a link can't flood the members' review list. */
export const MAX_OPEN_SUGGESTIONS = 200;
export const openSuggestions = async (db: D1Database, galleryId: string) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM viewer_suggestions WHERE gallery_id = ? AND status = 'open'").bind(galleryId).first<{ n: number }>())!.n;

export const addSuggestion = (db: D1Database, galleryId: string, photoId: string, shareId: string, text: string) =>
  db.prepare("INSERT INTO viewer_suggestions (id, gallery_id, photo_id, share_id, text, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)")
    .bind(newId(), galleryId, photoId, shareId, text, Date.now()).run();

/** The filters to save: only the known ones, and at least one of them set. */
function savedFilters(b: unknown): Filters | null {
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  const f = parseFilters(b as Record<string, unknown>);
  if (!f || !(f.q || f.starred || f.unnamed || f.person || f.decade || f.place || f.event || f.tag || f.colour)) return null;
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v)) as Filters;
}
const validTitle = (t: unknown) => typeof t === "string" && t.trim().length > 0 && t.trim().length <= 200;

async function counts(db: D1Database, id: string) {
  const r = await db.prepare(
    `SELECT (SELECT COUNT(*) FROM viewer_suggestions WHERE gallery_id = ?1 AND status = 'open') AS suggestions,
            (SELECT COUNT(*) FROM gallery_takedowns WHERE gallery_id = ?1 AND status = 'pending') AS takedowns`,
  ).bind(id).first<{ suggestions: number; takedowns: number }>();
  return { open_suggestions: r!.suggestions, pending_takedowns: r!.takedowns };
}
const out = (g: GalleryRow) => ({ id: g.id, title: g.title, filters: JSON.parse(g.filters), created_by: g.created_by, created_at: g.created_at, updated_at: g.updated_at });

export const galleriesApi = new Hono<HEnv>();

galleriesApi.get("/", async (c) => {
  const db = c.env.DB;
  const { results } = await db.prepare("SELECT * FROM galleries ORDER BY updated_at DESC, id DESC LIMIT 200").all<GalleryRow>();
  const list = [];
  for (const g of results) {
    const ids = (await galleryPhotoIds(db, g.id)) ?? [];
    const cover = ids.length ? await db.prepare(`SELECT id, copies_v, rotation, ${isSensitive("photos")} AS sensitive FROM photos WHERE id = ?`).bind(ids[0]).first() : null;
    list.push({ ...out(g), photo_count: ids.length, cover, ...(await counts(db, g.id)) });
  }
  return c.json({ galleries: list });
});

galleriesApi.post("/", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const f = savedFilters(b?.filters);
  if (!b || !validTitle(b.title) || !f) return c.json({ error: "invalid body" }, 400);
  const id = newId(), now = Date.now();
  await c.env.DB.prepare("INSERT INTO galleries (id, title, filters, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, b.title.trim(), JSON.stringify(f), c.get("email"), now, now).run();
  return c.json({ gallery: out((await getGallery(c.env.DB, id))!) });
});

galleriesApi.get("/:id", async (c) => {
  const db = c.env.DB;
  const g = await getGallery(db, c.req.param("id"));
  if (!g) return c.json({ error: "not found" }, 404);
  const ids = (await galleryPhotoIds(db, g.id)) ?? [];
  const rows = ids.length
    ? (await db.prepare("SELECT id, copies_v, rotation, enrich_status FROM photos WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<any>()).results
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const states = await egressStates(db, ids);
  const photos = (await withListFields(db, ids.map((i) => byId.get(i)).filter(Boolean))).map((p) => ({ ...p, egress: states.get(p.id) }));
  const { results: takedowns } = await db.prepare(
    `SELECT t.id, t.photo_id, t.reason, t.status, t.requested_at, p.copies_v, p.rotation, ${isSensitive("p")} AS sensitive FROM gallery_takedowns t JOIN photos p ON p.id = t.photo_id
     WHERE t.gallery_id = ? AND t.status != 'restored' AND ${notHidden("p")} ORDER BY t.requested_at DESC`,
  ).bind(g.id).all<any>();
  const { results: suggestions } = await db.prepare(
    `SELECT s.id, s.photo_id, s.text, s.created_at, p.copies_v, p.rotation, ${isSensitive("p")} AS sensitive FROM viewer_suggestions s JOIN photos p ON p.id = s.photo_id
     WHERE s.gallery_id = ? AND s.status = 'open' AND ${notHidden("p")} ORDER BY s.created_at DESC`,
  ).bind(g.id).all<any>();
  const photo = (r: any) => ({ id: r.photo_id, copies_v: r.copies_v, rotation: r.rotation, sensitive: !!r.sensitive });
  return c.json({
    gallery: out(g), photos,
    takedowns: takedowns.map((t) => ({ id: t.id, reason: t.reason, status: t.status, requested_at: t.requested_at, photo: photo(t) })),
    suggestions: suggestions.map((s) => ({ id: s.id, text: s.text, created_at: s.created_at, photo: photo(s) })),
  });
});

galleriesApi.patch("/:id", async (c) => {
  const db = c.env.DB;
  const g = await getGallery(db, c.req.param("id"));
  if (!g) return c.json({ error: "not found" }, 404);
  if (g.created_by !== c.get("email") && c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  const b: any = await c.req.json().catch(() => null);
  const f = b?.filters === undefined ? undefined : savedFilters(b.filters);
  if (!b || f === null || !(b.title === undefined || validTitle(b.title)) || (b.title === undefined && f === undefined))
    return c.json({ error: "invalid body" }, 400);
  await db.prepare("UPDATE galleries SET title = ?, filters = ?, updated_at = ? WHERE id = ?")
    .bind(b.title?.trim() ?? g.title, f ? JSON.stringify(f) : g.filters, Date.now(), g.id).run();
  return c.json({ gallery: out((await getGallery(db, g.id))!) });
});

galleriesApi.delete("/:id", async (c) => {
  const db = c.env.DB;
  const g = await getGallery(db, c.req.param("id"));
  if (!g) return c.json({ error: "not found" }, 404);
  const email = c.get("email");
  if (g.created_by !== email && c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  const target = `gallery:${g.id}`;
  const { results: live } = await db.prepare("SELECT id FROM shares WHERE target_type = 'album' AND target_id = ? AND revoked_at IS NULL")
    .bind(target).all<{ id: string }>();
  await db.batch([
    db.prepare("UPDATE shares SET revoked_at = ? WHERE target_type = 'album' AND target_id = ? AND revoked_at IS NULL").bind(Date.now(), target),
    ...live.map((s) => audit(db, email, "share_revoke", "share", s.id, { reason: "gallery deleted" })),
    db.prepare("DELETE FROM viewer_suggestions WHERE gallery_id = ?").bind(g.id),
    db.prepare("DELETE FROM gallery_takedowns WHERE gallery_id = ?").bind(g.id),
    db.prepare("DELETE FROM galleries WHERE id = ?").bind(g.id),
  ]);
  return c.json({ ok: true });
});

// a member reviews a removal request: keep the photo out, or put it back
galleriesApi.post("/:id/takedowns/:tid", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!b || !["keep", "restore"].includes(b.decision)) return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB;
  const email = c.get("email");
  const r = await db.prepare("UPDATE gallery_takedowns SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND gallery_id = ? AND status != 'restored'")
    .bind(b.decision === "keep" ? "kept" : "restored", email, Date.now(), c.req.param("tid"), c.req.param("id")).run();
  if (!r.meta.changes) return c.json({ error: "not found" }, 404);
  await audit(db, email, "takedown_decision", "gallery_takedown", c.req.param("tid"), { decision: b.decision }).run();
  return c.json({ ok: true });
});

galleriesApi.post("/:id/suggestions/:sid/done", async (c) => {
  const r = await c.env.DB.prepare("UPDATE viewer_suggestions SET status = 'done', done_by = ?, done_at = ? WHERE id = ? AND gallery_id = ? AND status = 'open'")
    .bind(c.get("email"), Date.now(), c.req.param("sid"), c.req.param("id")).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
});
