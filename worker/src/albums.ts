// Albums: one virtual album per batch (id 'batch:<batch_id>', follows the batch's photos) plus manual albums.
// Also the share targets (an album or a single photo) used by shares.ts and sharepage.ts.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { audit, egressStates } from "./egress";
import { galleryPhotoIds, getGallery } from "./galleries";
import { dismissMemory } from "./memories";
import { shownValues, withListFields } from "./shown";
import { newId } from "./ulid";
import { isSensitive, notHidden } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
const FRONT = `p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notHidden("p")}`; // hidden (#17) never listed
const MAX_ALBUM = 2000;
const MAX_ADD = 500;

// a memory (#31) is an album the homelab made: read-only, removable by an admin
export type Album = { id: string; title: string; kind: "batch" | "manual" | "memory"; batch_id: string | null; intro?: string | null };

export async function getAlbum(db: D1Database, id: string): Promise<Album | null> {
  if (id.startsWith("batch:")) {
    const b = await db.prepare("SELECT id, title FROM batches WHERE id = ?").bind(id.slice(6)).first<{ id: string; title: string }>();
    return b ? { id, title: b.title, kind: "batch", batch_id: b.id } : null;
  }
  if (!ID_RE.test(id)) return null;
  const a = await db.prepare("SELECT id, title, kind, intro FROM albums WHERE id = ?").bind(id).first<{ id: string; title: string; kind: "manual" | "memory"; intro: string | null }>();
  return a ? { id: a.id, title: a.title, kind: a.kind, batch_id: null, ...(a.kind === "memory" ? { intro: a.intro } : {}) } : null;
}

/** The album's ready, kept front photos in album order: scan order for a batch, position for a manual album. */
async function albumPhotos<T = { id: string; copies_v: number; rotation: number; enrich_status: string | null }>(
  db: D1Database, a: Album, cols = "p.id, p.copies_v, p.rotation, p.enrich_status",
): Promise<T[]> {
  const { results } = a.kind === "batch"
    ? await db.prepare(`SELECT ${cols} FROM photos p WHERE p.batch_id = ? AND ${FRONT} ORDER BY p.seq LIMIT ${MAX_ALBUM}`).bind(a.batch_id).all<T>()
    : await db.prepare(
      `SELECT ${cols} FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = ? AND ${FRONT}
       ORDER BY ap.position, ap.photo_id LIMIT ${MAX_ALBUM}`,
    ).bind(a.id).all<T>();
  return results;
}

/** Photo ids of a share target in display order, or null when the target no longer exists. */
export async function targetPhotoIds(db: D1Database, type: string, id: string): Promise<string[] | null> {
  if (type === "photo") {
    if (!ID_RE.test(id)) return null;
    const p = await db.prepare(`SELECT p.id FROM photos p WHERE p.id = ? AND ${FRONT}`).bind(id).first<{ id: string }>();
    return p ? [p.id] : null;
  }
  if (id.startsWith("gallery:")) return galleryPhotoIds(db, id.slice(8)); // a smart gallery (#30)
  const a = await getAlbum(db, id);
  return a ? (await albumPhotos<{ id: string }>(db, a, "p.id")).map((p) => p.id) : null;
}

/** Whether a photo is (still) in a share target. */
export async function inTarget(db: D1Database, type: string, id: string, photoId: string): Promise<boolean> {
  if (type === "photo") return id === photoId && (await targetPhotoIds(db, "photo", id)) !== null;
  if (id.startsWith("gallery:")) return !!(await galleryPhotoIds(db, id.slice(8), [photoId]))?.length;
  const row = id.startsWith("batch:")
    ? await db.prepare(`SELECT 1 AS x FROM photos p WHERE p.id = ? AND p.batch_id = ? AND ${FRONT}`).bind(photoId, id.slice(6)).first()
    : await db.prepare(`SELECT 1 AS x FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = ? AND p.id = ? AND ${FRONT}`)
      .bind(id, photoId).first();
  return !!row;
}

/** An album's title, or for a photo its shown caption (else "Photo"); null when the target is gone. */
export async function targetTitle(db: D1Database, type: string, id: string): Promise<string | null> {
  if (type === "album" && id.startsWith("gallery:")) return (await getGallery(db, id.slice(8)))?.title ?? null;
  if (type === "album") return (await getAlbum(db, id))?.title ?? null;
  const caption = (await shownValues(db, [id], ["caption"])).get(id)?.caption?.value;
  return typeof caption === "string" ? caption : "Photo";
}

// ---- routes (/api/albums) ----

export const albums = new Hono<HEnv>();

const cover = (r: any) => (r.c_id ? { id: r.c_id, copies_v: r.c_v, rotation: r.c_rot, sensitive: !!r.c_sens } : null);

albums.get("/", async (c) => {
  const db = c.env.DB;
  const [batch, manual] = await Promise.all([
    db.prepare(
      `SELECT b.id, b.title, b.updated_at,
              (SELECT COUNT(*) FROM photos p WHERE p.batch_id = b.id AND ${FRONT}) AS photo_count,
              (SELECT MAX(p.ready_at) FROM photos p WHERE p.batch_id = b.id AND ${FRONT}) AS last_ready,
              cp.id AS c_id, cp.copies_v AS c_v, cp.rotation AS c_rot, ${isSensitive("cp")} AS c_sens
       FROM batches b
       LEFT JOIN photos cp ON cp.id = (SELECT p.id FROM photos p WHERE p.batch_id = b.id AND ${FRONT} ORDER BY p.seq LIMIT 1)`,
    ).all<any>(),
    db.prepare(
      `SELECT a.id, a.title, a.kind, a.intro, a.updated_at,
              (SELECT COUNT(*) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND ${FRONT}) AS photo_count,
              cp.id AS c_id, cp.copies_v AS c_v, cp.rotation AS c_rot, ${isSensitive("cp")} AS c_sens
       FROM albums a
       LEFT JOIN photos cp ON cp.id = (SELECT p.id FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
                                       WHERE ap.album_id = a.id AND ${FRONT} ORDER BY ap.position, ap.photo_id LIMIT 1)`,
    ).all<any>(),
  ]);
  const list = [
    ...batch.results.filter((r) => r.photo_count > 0).map((r) => ({
      id: `batch:${r.id}`, title: r.title, kind: "batch", batch_id: r.id, photo_count: r.photo_count, cover: cover(r),
      updated_at: Math.max(r.updated_at, r.last_ready ?? 0),
    })),
    ...manual.results.filter((r) => r.kind === "manual" || r.photo_count > 0).map((r) => ({
      id: r.id, title: r.title, kind: r.kind, batch_id: null, photo_count: r.photo_count, cover: cover(r), updated_at: r.updated_at,
      ...(r.kind === "memory" ? { intro: r.intro } : {}),
    })),
  ].sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? 1 : -1));
  return c.json({ albums: list });
});

albums.get("/:id", async (c) => {
  const a = await getAlbum(c.env.DB, c.req.param("id"));
  if (!a) return c.json({ error: "not found" }, 404);
  const photos = await albumPhotos(c.env.DB, a);
  const states = await egressStates(c.env.DB, photos.map((p) => p.id));
  const listed = await withListFields(c.env.DB, photos);
  return c.json({ album: a, photos: listed.map((p) => ({ ...p, egress: states.get(p.id) })) });
});

const validTitle = (t: unknown) => typeof t === "string" && t.trim().length > 0 && t.trim().length <= 200;
const validIds = (ids: unknown): ids is string[] =>
  Array.isArray(ids) && ids.length >= 1 && ids.length <= MAX_ADD && ids.every((x) => typeof x === "string" && ID_RE.test(x));

/** Statements that append photos to a manual album in the given order; null when any id is not a ready, kept front photo. */
async function addStatements(db: D1Database, albumId: string, ids: string[], email: string): Promise<D1PreparedStatement[] | null> {
  const uniq = [...new Set(ids)];
  const { results } = await db.prepare(`SELECT p.id FROM photos p WHERE p.id IN (SELECT value FROM json_each(?)) AND ${FRONT}`)
    .bind(JSON.stringify(uniq)).all<{ id: string }>();
  if (results.length !== uniq.length) return null;
  const now = Date.now();
  return uniq.map((pid, i) => db.prepare(
    `INSERT OR IGNORE INTO album_photos (album_id, photo_id, position, added_by, added_at)
     VALUES (?1, ?2, (SELECT COALESCE(MAX(position), 0) FROM album_photos WHERE album_id = ?1) + 1, ?3, ?4)`,
  ).bind(albumId, pid, email, now + i));
}

albums.post("/", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!b || !validTitle(b.title) || !(b.photo_ids === undefined || validIds(b.photo_ids))) return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB;
  const id = newId();
  const now = Date.now();
  const adds = b.photo_ids ? await addStatements(db, id, b.photo_ids, c.get("email")) : [];
  if (!adds) return c.json({ error: "unknown photo" }, 400);
  await db.batch([
    db.prepare("INSERT INTO albums (id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").bind(id, b.title.trim(), c.get("email"), now, now),
    ...adds,
  ]);
  return c.json({ album: await getAlbum(db, id) });
});

/** The manual album named in the path, or an error response (404 unknown, 400 for a batch album). */
async function manualAlbum(c: any): Promise<Album | Response> {
  const a = await getAlbum(c.env.DB, c.req.param("id"));
  if (!a) return c.json({ error: "not found" }, 404);
  if (a.kind !== "manual") return c.json({ error: a.kind === "memory" ? "a memory cannot be changed" : "a batch album follows its batch" }, 400);
  return a;
}

albums.patch("/:id", async (c) => {
  const a = await manualAlbum(c);
  if (a instanceof Response) return a;
  const b: any = await c.req.json().catch(() => null);
  if (!b || !validTitle(b.title)) return c.json({ error: "invalid body" }, 400);
  await c.env.DB.prepare("UPDATE albums SET title = ?, updated_at = ? WHERE id = ?").bind(b.title.trim(), Date.now(), a.id).run();
  return c.json({ album: await getAlbum(c.env.DB, a.id) });
});

albums.delete("/:id", async (c) => {
  const found = await getAlbum(c.env.DB, c.req.param("id"));
  const a = found?.kind === "memory" ? found : await manualAlbum(c);
  if (a instanceof Response) return a;
  const db = c.env.DB;
  const email = c.get("email");
  const owner = await db.prepare("SELECT created_by FROM albums WHERE id = ?").bind(a.id).first<{ created_by: string }>();
  if ((a.kind === "memory" || owner!.created_by !== email) && c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  const now = Date.now();
  const { results: live } = await db.prepare("SELECT id FROM shares WHERE target_type = 'album' AND target_id = ? AND revoked_at IS NULL")
    .bind(a.id).all<{ id: string }>();
  // its links stop working at once (they would 404 anyway); revoking makes that visible in the share list
  await db.batch([
    db.prepare("UPDATE shares SET revoked_at = ? WHERE target_type = 'album' AND target_id = ? AND revoked_at IS NULL").bind(now, a.id),
    ...live.map((s) => audit(db, email, "share_revoke", "share", s.id, { reason: "album deleted" })),
    db.prepare("DELETE FROM album_photos WHERE album_id = ?").bind(a.id),
    db.prepare("DELETE FROM albums WHERE id = ?").bind(a.id),
    ...(a.kind === "memory" ? [dismissMemory(db, a.title, email)] : []),
  ]);
  return c.json({ ok: true });
});

albums.post("/:id/photos", async (c) => {
  const a = await manualAlbum(c);
  if (a instanceof Response) return a;
  const b: any = await c.req.json().catch(() => null);
  if (!b || !validIds(b.photo_ids) || !(b.remove === undefined || typeof b.remove === "boolean")) return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB;
  const stmts = b.remove
    ? [db.prepare("DELETE FROM album_photos WHERE album_id = ? AND photo_id IN (SELECT value FROM json_each(?))").bind(a.id, JSON.stringify(b.photo_ids))]
    : await addStatements(db, a.id, b.photo_ids, c.get("email"));
  if (!stmts) return c.json({ error: "unknown photo" }, 400);
  const res = await db.batch([...stmts, db.prepare("UPDATE albums SET updated_at = ? WHERE id = ?").bind(Date.now(), a.id)]);
  const count = res.slice(0, stmts.length).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  const total = await db.prepare(`SELECT COUNT(*) AS n FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = ? AND ${FRONT}`)
    .bind(a.id).first<{ n: number }>();
  return c.json({ count, photo_count: total!.n });
});

// the "listed in the vault" condition, so new lists (timeline, map, slideshow) follow any change to it
export { FRONT };
