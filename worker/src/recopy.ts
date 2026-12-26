// Redo the copies after a batch's kind changes (lane K kinds, #5). The homelab makes the web and thumb copies again
// from the original as the batch's kind says (crop, negative inversion, slide mount) and puts them back; the original is
// only read. A photo whose restored copy someone kept is left alone: redoing would replace the copy they chose.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { badColours, colourStatements } from "./colours";
import { queueFaces } from "./faces";
import { isMedia } from "./ingest";
import { markStale } from "./shown";
import { newId } from "./ulid";
import { notHidden } from "./visibility";

/** Photos of batch ?1 made as another kind than the batch holds now. */
const OTHER_KIND = `FROM photos p JOIN batches b ON b.id = p.batch_id
  WHERE p.batch_id = ?1 AND p.status = 'ready' AND p.discarded = 0 AND COALESCE(p.media, 'print') <> b.media AND ${notHidden("p")}`;
const WORKING = "SELECT 1 FROM jobs j WHERE j.kind = 'recopy' AND j.status IN ('queued','running') AND json_extract(j.payload, '$.recopy_of') = p.id";

async function progress(db: D1Database, batchId: string) {
  const r = await db.prepare(
    `SELECT COUNT(CASE WHEN p.restoration_id IS NULL AND NOT EXISTS (${WORKING}) THEN 1 END) AS to_redo,
            COUNT(CASE WHEN p.restoration_id IS NOT NULL THEN 1 END) AS kept,
            COUNT(CASE WHEN EXISTS (${WORKING}) THEN 1 END) AS working
     ${OTHER_KIND}`,
  ).bind(batchId).first<{ to_redo: number; kept: number; working: number }>();
  return { to_redo: r?.to_redo ?? 0, kept: r?.kept ?? 0, working: r?.working ?? 0 };
}

/** Photos queued per request; the page offers the rest again. */
export const RECOPY_MAX = 500;

export const recopyApi = new Hono<HEnv>();

/** How many photos were made as another kind: to redo, left alone (a kept restoration), being redone now. */
recopyApi.get("/batches/:id/recopy", async (c) => {
  if (!(await c.env.DB.prepare("SELECT 1 FROM batches WHERE id = ?").bind(c.req.param("id")).first())) return c.json({ error: "not found" }, 404);
  return c.json(await progress(c.env.DB, c.req.param("id")));
});

/** Whether stage 0 treats a photo as a Z300 scan, from where ingest got the file (see the note in the recopy route). */
export const fromScanner = (upSource: string | null, sourceName: string) => (upSource !== null ? upSource !== "phone" : sourceName.startsWith("scan-"));

recopyApi.post("/batches/:id/recopy", async (c) => {
  const db = c.env.DB, id = c.req.param("id");
  if (!(await db.prepare("SELECT 1 FROM batches WHERE id = ?").bind(id).first())) return c.json({ error: "not found" }, 404);
  const { results } = await db.prepare(
    `SELECT p.id, p.ext, p.source_name, b.media,
            (SELECT COALESCE(u.source, '') FROM uploads u WHERE u.photo_id = p.id LIMIT 1) AS up_source,
            (SELECT u.quad FROM uploads u WHERE u.photo_id = p.id AND u.source = 'phone' LIMIT 1) AS quad
     ${OTHER_KIND} AND p.restoration_id IS NULL AND NOT EXISTS (${WORKING}) ORDER BY p.seq LIMIT ${RECOPY_MAX}`,
  ).bind(id).all<{ id: string; ext: string; source_name: string; media: string; up_source: string | null; quad: string | null }>();
  const now = Date.now();
  const stmts = results.map((p) => {
    // where the file came from, as ingest decided it (remote.py, daemon.py): an upload keeps the Z300 colour fix unless
    // it is a phone capture (a key upload from the Windows Z300 station keeps it); a homelab file only if it is the
    // scan loop's scan-*. Stage 0 then applies it only where the new kind uses it.
    const scanner = fromScanner(p.up_source, p.source_name);
    const payload = { recopy_of: p.id, batch_id: id, ext: p.ext, media: p.media, scanner, ...(p.quad ? { quad: JSON.parse(p.quad) } : {}) };
    // a second tap (or two at once) never queues a photo twice
    return db.prepare(
      `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
       SELECT ?1, 'recopy', 'queued', ?2, ?3, ?3
       WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'recopy' AND status IN ('queued','running') AND json_extract(payload, '$.recopy_of') = ?4)`,
    ).bind(newId(now), JSON.stringify(payload), now, p.id);
  });
  if (stmts.length) await db.batch(stmts);
  return c.json(await progress(db, id));
});

const inch = (v: unknown) => v === null || (typeof v === "number" && v > 0 && v < 100);
type Colours = { name: string; share: number }[];
type Result = { media: string; enhance: object | null; rotation: number; print_w_in: number | null; print_h_in: number | null; back_score: number | null; colours: Colours | null };

/** A 'recopy' job's result, checked, or null. */
export function recopyResult(r: any, media: string): Result | null {
  if (!r || typeof r !== "object" || r.media !== media || !isMedia(r.media)) return null;
  if (!(r.enhance === null || (typeof r.enhance === "object" && !Array.isArray(r.enhance) && JSON.stringify(r.enhance).length <= 2048))) return null;
  if (![0, 90, 180, 270].includes(r.rotation) || !inch(r.print_w_in) || !inch(r.print_h_in)) return null;
  if (!(r.back_score === null || (typeof r.back_score === "number" && r.back_score >= 0 && r.back_score <= 1)) || badColours(r)) return null;
  return { media: r.media, enhance: r.enhance, rotation: r.rotation, print_w_in: r.print_w_in, print_h_in: r.print_h_in, back_score: r.back_score, colours: r.colours ?? null };
}

/** The new copies are in place: record how they were made and their main colours (none named: the colour backfill
 *  names them), find faces on them again, and let the AI look again. */
export const recopyStatements = (db: D1Database, photoId: string, r: Result) => [
  db.prepare(
    `UPDATE photos SET media = ?, enhance = ?, print_w_in = ?, print_h_in = ?, back_score = ?,
            rotation = CASE WHEN rotation_source = 'user' THEN rotation ELSE ? END,
            rotation_source = CASE WHEN rotation_source = 'user' THEN rotation_source ELSE 'auto' END
     WHERE id = ? AND restoration_id IS NULL`,
  ).bind(r.media, r.enhance ? JSON.stringify(r.enhance) : null, r.print_w_in, r.print_h_in, r.back_score, r.rotation, photoId),
  ...colourStatements(db, photoId, r.colours ?? [], ["restoration_id IS NULL"]),
  ...(r.media === "document" ? [] : [queueFaces(db, photoId)]),
  markStale(db, "id = ?", photoId),
];
