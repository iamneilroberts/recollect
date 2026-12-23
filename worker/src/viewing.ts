// Viewing and exporting: timeline (#14), map (#14), slideshow (#35), album exports (#36), metadata in downloads (#8).
// Neil, 2026-12-22: "Honor the never setting for anything". Every path here that shows or sends out a full image
// goes through egressStates/checkEgress (egress.ts), the one shared check: a photo blocked by a never, a per-photo
// deny (or any flag that check learns) is left out of slideshows and exports and refused as an export image.
import { Hono } from "hono";
import { FRONT, getAlbum, targetPhotoIds } from "./albums";
import type { HEnv } from "./batches";
import { audit, checkEgress, egressPeople, egressStates } from "./egress";
import { photoYears } from "./faces";
import { shownLinks } from "./records";
import { shownValues, withListFields } from "./shown";
import { buildXmp, withXmp, type XmpMeta } from "./xmp";
import { isSensitive, notFlagged } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
const EXT_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", tif: "image/tiff", heic: "image/heic" };

/** List items for these ids (in this order), with their year range. */
async function items(db: D1Database, ids: string[]) {
  if (!ids.length) return [];
  const { results } = await db.prepare("SELECT id, copies_v, rotation, width, height FROM photos WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids)).all<{ id: string }>();
  const byId = new Map(results.map((r) => [r.id, r]));
  const years = await photoYears(db, ids);
  return (await withListFields(db, ids.map((i) => byId.get(i)!).filter(Boolean)))
    .map((p) => ({ ...p, year_lo: years.get(p.id)?.year_lo ?? null, year_hi: years.get(p.id)?.year_hi ?? null }));
}

/** Oldest first by year range (a wide range sorts by its middle); undated last; ties keep the given order. */
const byDate = <T extends { year_lo: number | null; year_hi: number | null }>(list: T[]) => {
  const mid = (p: T) => (p.year_lo === null ? Infinity : (p.year_lo + (p.year_hi ?? p.year_lo)) / 2);
  return list.map((p, i) => [p, i] as const).sort(([a, i], [b, j]) => mid(a) - mid(b) || (a.year_lo ?? 0) - (b.year_lo ?? 0) || i - j).map(([p]) => p);
};

// ---- XMP for a copy of an original that passed egress (#8) ----

const parse = (v: unknown) => (typeof v === "string" ? v : null);
const words = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string") : typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : [];

/** What a downloaded copy says about itself. People: only confirmed or auto-tagged people whose egress allows it. */
export async function photoXmp(db: D1Database, id: string): Promise<string> {
  const s = (await shownValues(db, [id], ["caption", "description", "date_earliest", "date_latest", "place", "tags"])).get(id) ?? {};
  const photo = await db.prepare(
    "SELECT p.scanned_at, p.source_name, b.title AS batch FROM photos p LEFT JOIN batches b ON b.id = p.batch_id WHERE p.id = ?",
  ).bind(id).first<{ scanned_at: number | null; source_name: string | null; batch: string | null }>();
  const { results: named } = await db.prepare("SELECT DISTINCT person_id FROM faces WHERE photo_id = ? AND status IN ('confirmed','auto')")
    .bind(id).all<{ person_id: string }>();
  const ok = new Set(named.map((r) => r.person_id));
  const people = ((await egressPeople(db, [id])).get(id) ?? []).filter((p) => ok.has(p.person_id) && p.decision === "allow").map((p) => p.name);
  const place = s.place?.value;
  const meta: XmpMeta = {
    caption: parse(s.caption?.value), description: parse(s.description?.value),
    date_earliest: parse(s.date_earliest?.value), date_latest: parse(s.date_latest?.value),
    place: place && typeof place === "object" ? (place as XmpMeta["place"]) : typeof place === "string" ? { name: place } : null,
    people, keywords: words(s.tags?.value),
    provenance: { photo_id: id, batch: photo?.batch ?? null, scanned_at: photo?.scanned_at ?? null, source_name: photo?.source_name ?? null, exported_at: Date.now() },
  };
  return buildXmp(meta);
}

/**
 * The response for an original that already passed egress: a copy with the details embedded (JPEG APP1 / PNG iTXt),
 * or for a TIFF the untouched original (its details are at /img/xmp/:id as a sidecar). R2 is only read.
 */
export async function originalResponse(env: HEnv["Bindings"], id: string, ext: string, headers: Record<string, string>): Promise<Response | null> {
  const key = `originals/${id}.${ext}`;
  // a JPEG copy loses its camera GPS (xmp.ts); any other file with a GPS position is not rewritten here, so a copy
  // with no EXIF leaves instead of the original's bytes: the full-pixel view copy (#7) where there is one, else the web copy
  const r = await env.DB.prepare("SELECT gps_lat IS NOT NULL AS g, view_copy FROM photos WHERE id = ?").bind(id).first<{ g: number; view_copy: number }>();
  const gps = !!r?.g;
  const copy = !gps || ext === "jpg" ? await withXmp(env.BUCKET, key, ext, await photoXmp(env.DB, id)) : null;
  if (copy) return new Response(copy.body, { headers: { "Content-Type": EXT_TYPES[ext], "Content-Length": String(copy.size), ...headers } });
  if (gps) {
    const view = r?.view_copy ? await env.BUCKET.get(`view/${id}.jpg`) : null;
    const safe = view ?? (await env.BUCKET.get(`web/${id}.webp`));
    if (!safe) return null;
    const [type, dot] = view ? ["image/jpeg", ".jpg"] : ["image/webp", ".webp"];
    const cd = headers["Content-Disposition"];
    return new Response(safe.body, {
      headers: {
        ...headers, "Content-Type": type, "Content-Length": String(safe.size),
        ...(cd ? { "Content-Disposition": cd.replace(/\.[a-z]+"$/, `${dot}"`) } : {}),
        "X-Recollect-Copy": `${view ? "view" : "web"} copy: the original file holds the camera's position, which does not leave the vault`,
      },
    });
  }
  const obj = await env.BUCKET.get(key);
  return obj ? new Response(obj.body, { headers: { "Content-Type": EXT_TYPES[ext], "Content-Length": String(obj.size), ...headers } }) : null;
}

// ---- routes (/api) ----

export const viewingApi = new Hono<HEnv>();

// #14 timeline: every listed photo with a date, oldest first; the app groups them by decade and year
viewingApi.get("/timeline", async (c) => {
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT p.id FROM photos p WHERE ${FRONT} ORDER BY p.ready_at, p.id`).all<{ id: string }>();
  const all = results.map((r) => r.id);
  const years = await photoYears(db, all);
  const dated = all.filter((i) => years.get(i)?.year_lo != null);
  return c.json({ photos: byDate(await items(db, dated)), undated: all.length - dated.length });
});

// #14 map: places with photos or a position. Positions are typed in by a person (see DESIGN.md "Map").
viewingApi.get("/map", async (c) => {
  const db = c.env.DB;
  const [{ results }, links] = await Promise.all([
    db.prepare("SELECT id, name, city, state, country, lat, lon FROM places ORDER BY name IS NULL, name COLLATE NOCASE, city COLLATE NOCASE, id").all<any>(),
    shownLinks(db, "place"),
  ]);
  const places = [];
  for (const p of results) {
    const ids = links.get(p.id) ?? [];
    if (!ids.length && p.lat === null) continue;
    const cover = ids.length ? await db.prepare(`SELECT id, copies_v, rotation, ${isSensitive("photos")} AS sensitive FROM photos WHERE id = ?`).bind(ids[0]).first() : null;
    places.push({ ...p, photo_count: ids.length, cover });
  }
  return c.json({ places });
});

viewingApi.put("/places/:id/position", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  if (!ID_RE.test(id) || !(await db.prepare("SELECT 1 AS x FROM places WHERE id = ?").bind(id).first())) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  const num = (v: unknown, max: number) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= max;
  const clear = b && b.lat === null && b.lon === null;
  if (!b || !(clear || (num(b.lat, 90) && num(b.lon, 180)))) return c.json({ error: "invalid body" }, 400);
  await db.prepare("UPDATE places SET lat = ?, lon = ?, updated_at = ? WHERE id = ?").bind(b.lat, b.lon, Date.now(), id).run();
  return c.json({ ok: true, lat: b.lat, lon: b.lon });
});

// #35 slideshow of an album (a batch is album 'batch:<id>') or a person, oldest to newest; blocked photos left out
viewingApi.get("/slideshow", async (c) => {
  const db = c.env.DB;
  const album = c.req.query("album"), person = c.req.query("person");
  let ids: string[] | null = null, title: string | null = null;
  if (album && !album.startsWith("gallery:")) {
    const a = await getAlbum(db, album);
    if (a) { ids = await targetPhotoIds(db, "album", album); title = a.title; }
  } else if (person && ID_RE.test(person)) {
    const pe = await db.prepare("SELECT display_name FROM people WHERE id = ?").bind(person).first<{ display_name: string }>();
    if (pe) {
      title = pe.display_name;
      ids = (await db.prepare(
        `SELECT DISTINCT p.id FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.person_id = ? AND f.status IN ('confirmed','auto') AND ${FRONT}
         ORDER BY p.ready_at, p.id LIMIT 2000`,
      ).bind(person).all<{ id: string }>()).results.map((r) => r.id);
    }
  }
  if (!ids) return c.json({ error: "not found" }, 404);
  const states = await egressStates(db, ids);
  const shown = ids.filter((i) => states.get(i) !== "blocked");
  return c.json({ title, photos: byDate(await items(db, shown)), left_out: ids.length - shown.length });
});

// #36 the photos of an album that may leave the vault for a collage, contact sheet or PDF. Pending ones are
// asked for (the normal request flow) and left out until someone says yes.
viewingApi.post("/exports", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!b || typeof b.album_id !== "string" || b.album_id.startsWith("gallery:")) return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB;
  const a = await getAlbum(db, b.album_id);
  const ids = a && (await targetPhotoIds(db, "album", b.album_id));
  if (!a || !ids) return c.json({ error: "not found" }, 404);
  const states = await checkEgress(db, ids, "download", { requested_by: c.get("email") });
  const ok = ids.filter((i) => states.get(i) === "allowed");
  const n = (st: string) => ids.filter((i) => states.get(i) === st).length;
  await audit(db, c.get("email"), "export", "album", b.album_id, { photos: ok.length }).run();
  return c.json({ title: a.title, photos: await items(db, ok), blocked: n("blocked"), pending: n("pending") });
});

// ---- images (/img/export, /img/xmp): each checked again on every request ----

export const exportImg = new Hono<HEnv>();

/** The front photo for an id, after the download egress check; an error response when it may not leave. */
async function mayLeave(c: any): Promise<{ id: string; ext: string } | Response> {
  const id = c.req.param("id");
  const row = ID_RE.test(id)
    ? await c.env.DB.prepare(`SELECT id, ext FROM photos p WHERE id = ? AND status = 'ready' AND back_of IS NULL AND ${notFlagged("p")}`).bind(id).first()
    : null;
  if (!row) return c.json({ error: "not found" }, 404);
  const state = (await checkEgress(c.env.DB, [id], "download", { requested_by: c.get("email") })).get(id);
  if (state !== "allowed")
    return c.json({ error: state === "blocked" ? "someone in this photo does not allow it to leave" : "waiting for someone in this photo to allow it", state }, 403);
  return row;
}

// the web copy, for a collage or PDF made in the browser
exportImg.get("/export/:id", async (c) => {
  const r = await mayLeave(c);
  if (r instanceof Response) return r;
  const obj = await c.env.BUCKET.get(`web/${r.id}.webp`);
  if (!obj) return c.json({ error: "not found" }, 404);
  return new Response(obj.body, { headers: { "Content-Type": "image/webp", "Content-Length": String(obj.size), "Cache-Control": "private, no-store" } });
});

// the details of an original as a sidecar .xmp (for a TIFF, whose download is the untouched original)
exportImg.get("/xmp/:id", async (c) => {
  const r = await mayLeave(c);
  if (r instanceof Response) return r;
  return new Response(await photoXmp(c.env.DB, r.id), {
    headers: { "Content-Type": "application/rdf+xml", "Content-Disposition": `attachment; filename="${r.id}.xmp"`, "Cache-Control": "private, no-store" },
  });
});
