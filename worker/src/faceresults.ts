// Validation and application of `faces` and `match` job results (docs/summaries/m2-plan.md "Jobs").
import { queueGroup } from "./facegroups";
import { autoStatusStatements, recountOfFaces, recountPhotos } from "./faces";

const ID_RE = /^[0-9A-Z]{26}$/;
const MAX_FACES = 200;
const MAX_UPDATES = 5000;
const CHUNK = 500;
const ROTATIONS = [0, 90, 180, 270];

type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const near = (v: unknown): v is number => isNum(v) && v >= -0.5 && v <= 1.5; // detector boxes can run past the edge
const clampSpan = (p: number, len: number): [number, number] => { const a = Math.max(0, p); return [a, Math.min(1, p + len) - a]; };
const numOrNull = (v: unknown) => v === null || v === undefined || isNum(v);
const idOrNull = (v: unknown) => v === null || v === undefined || (typeof v === "string" && ID_RE.test(v));
const basisOk = (v: unknown) => v === null || v === undefined || (isObj(v) && JSON.stringify(v).length <= 1024);

type NewFace = {
  id: string; x: number; y: number; w: number; h: number; det_score: number; age_estimate: number | null;
  person_id: string | null; match_score: number | null; match_basis: string | null;
};
export type FacesResult = { faces: NewFace[]; rotation: number | null };

export function validateFacesResult(r: unknown): Result<FacesResult> {
  const bad = (error: string) => ({ ok: false as const, error });
  if (!isObj(r) || !Array.isArray(r.faces)) return bad("faces must be a list");
  if (r.faces.length > MAX_FACES) return bad("at most 200 faces per photo");
  if (!(r.rotation === null || r.rotation === undefined || ROTATIONS.includes(r.rotation as number))) return bad("bad rotation");
  const seen = new Set<string>();
  const faces: NewFace[] = [];
  for (const f of r.faces) {
    if (!isObj(f) || typeof f.id !== "string" || !ID_RE.test(f.id)) return bad("bad face id");
    if (seen.has(f.id)) return bad("duplicate face id");
    seen.add(f.id);
    if (!near(f.x) || !near(f.y) || !near(f.w) || !near(f.h)) return bad("box is outside the image");
    const [bx, bw] = clampSpan(f.x, f.w);
    const [by, bh] = clampSpan(f.y, f.h);
    if (bw <= 0 || bh <= 0) return bad("box is empty after clamping to the image");
    if (!isNum(f.det_score) || !numOrNull(f.age_estimate) || !numOrNull(f.match_score)) return bad("scores must be numbers");
    if (!idOrNull(f.person_id)) return bad("bad person_id");
    if (!basisOk(f.match_basis)) return bad("bad match_basis");
    const pid = (f.person_id as string | null | undefined) ?? null;
    faces.push({
      id: f.id, x: bx, y: by, w: bw, h: bh, det_score: f.det_score,
      age_estimate: (f.age_estimate as number | null | undefined) ?? null,
      person_id: pid,
      match_score: pid ? ((f.match_score as number | null | undefined) ?? null) : null,
      match_basis: pid && f.match_basis ? JSON.stringify(f.match_basis) : null,
    });
  }
  return { ok: true, value: { faces, rotation: (r.rotation as number | null | undefined) ?? null } };
}

type Update = { face_id: string; person_id: string | null; score: number | null; basis: string | null };

export function validateMatchResult(r: unknown): Result<Update[]> {
  const bad = (error: string) => ({ ok: false as const, error });
  if (!isObj(r) || !Array.isArray(r.updates)) return bad("updates must be a list");
  if (r.updates.length > MAX_UPDATES) return bad("too many updates");
  const seen = new Set<string>();
  const out: Update[] = [];
  for (const u of r.updates) {
    if (!isObj(u) || typeof u.face_id !== "string" || !ID_RE.test(u.face_id)) return bad("bad face_id");
    if (seen.has(u.face_id)) return bad("duplicate face_id");
    seen.add(u.face_id);
    if (!idOrNull(u.person_id)) return bad("bad person_id");
    if (!numOrNull(u.match_score)) return bad("match_score must be a number");
    if (!basisOk(u.match_basis)) return bad("bad match_basis");
    const pid = (u.person_id as string | null | undefined) ?? null;
    out.push({
      face_id: u.face_id, person_id: pid,
      score: pid ? ((u.match_score as number | null | undefined) ?? null) : null,
      basis: pid && u.match_basis ? JSON.stringify(u.match_basis) : null,
    });
  }
  return { ok: true, value: out };
}

/** Every person id must exist. */
async function missingPerson(db: D1Database, ids: (string | null)[]): Promise<boolean> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return false;
  const r = await db.prepare("SELECT COUNT(*) AS n FROM people WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(want)).first<{ n: number }>();
  return r!.n !== want.length;
}

const iou = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) => {
  const iw = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const ih = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  return inter / (a.w * a.h + b.w * b.h - inter);
};

/** Checks that need the database; returns an error message or null. */
export async function checkFacesResult(db: D1Database, photoId: string, r: FacesResult): Promise<string | null> {
  if (r.faces.length) {
    const { results } = await db.prepare("SELECT id FROM faces WHERE photo_id != ? AND id IN (SELECT value FROM json_each(?))")
      .bind(photoId, JSON.stringify(r.faces.map((f) => f.id))).all();
    if (results.length) return "face id belongs to another photo";
  }
  if (await missingPerson(db, r.faces.map((f) => f.person_id))) return "unknown person_id";
  return null;
}
export async function checkMatchResult(db: D1Database, u: Update[]): Promise<string | null> {
  return (await missingPerson(db, u.map((x) => x.person_id))) ? "unknown person_id" : null;
}

export async function applyFacesResult(db: D1Database, photoId: string, r: FacesResult): Promise<boolean> {
  const photo = await db.prepare("SELECT id FROM photos WHERE id = ?").bind(photoId).first();
  if (!photo) return false;
  const { results: kept } = await db.prepare(
    "SELECT id, x, y, w, h, manual FROM faces WHERE photo_id = ? AND status IN ('confirmed','ignored')",
  ).bind(photoId).all<{ id: string; x: number; y: number; w: number; h: number; manual: number }>();
  // a person tagged on the whole photo (bulk apply) has no face box, so it never stands in for a detected face
  const wholePhoto = (k: { w: number; h: number; manual: number }) => !!k.manual && k.w * k.h >= 1;
  const fresh = r.faces.filter((f) => !kept.some((k) => k.id === f.id || (!wholePhoto(k) && iou(f, k) >= 0.5)));
  const now = Date.now();
  // Redetection gives new face ids. A "not this person" answer moves to the new face at the same place
  // (boxes are in stored-image coordinates, so they survive a rotation change), and a suggestion of a
  // rejected person is dropped.
  const { results: oldRej } = await db.prepare(
    `SELECT f.x, f.y, f.w, f.h, r.person_id FROM face_rejections r JOIN faces f ON f.id = r.face_id
     WHERE f.photo_id = ? AND f.status IN ('unknown','suggested','auto')`,
  ).bind(photoId).all<{ x: number; y: number; w: number; h: number; person_id: string }>();
  const carried: { face_id: string; person_id: string }[] = [];
  for (const f of fresh) {
    for (const o of oldRej) {
      if (iou(f, o) < 0.5) continue;
      carried.push({ face_id: f.id, person_id: o.person_id });
      if (f.person_id === o.person_id) Object.assign(f, { person_id: null, match_score: null, match_basis: null });
    }
  }
  const stmts: D1PreparedStatement[] = [
    db.prepare(
      `DELETE FROM face_rejections WHERE face_id IN (SELECT id FROM faces WHERE photo_id = ? AND status IN ('unknown','suggested','auto'))`,
    ).bind(photoId),
    db.prepare("DELETE FROM faces WHERE photo_id = ? AND status IN ('unknown','suggested','auto')").bind(photoId),
  ];
  if (fresh.length) {
    stmts.push(db.prepare(
      `INSERT INTO faces (id, photo_id, x, y, w, h, det_score, age_estimate, status, person_id, match_score, match_basis, created_at, updated_at)
       SELECT json_extract(value, '$.id'), ?2, json_extract(value, '$.x'), json_extract(value, '$.y'), json_extract(value, '$.w'),
              json_extract(value, '$.h'), json_extract(value, '$.det_score'), json_extract(value, '$.age_estimate'),
              CASE WHEN json_extract(value, '$.person_id') IS NULL THEN 'unknown' ELSE 'suggested' END,
              json_extract(value, '$.person_id'), json_extract(value, '$.match_score'), json_extract(value, '$.match_basis'), ?3, ?3
       FROM json_each(?1)`,
    ).bind(JSON.stringify(fresh), photoId, now));
  }
  if (carried.length) {
    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO face_rejections (face_id, person_id, created_at)
       SELECT json_extract(value, '$.face_id'), json_extract(value, '$.person_id'), ? FROM json_each(?)`,
    ).bind(now, JSON.stringify(carried)));
  }
  const rot = r.rotation !== null
    ? db.prepare("UPDATE photos SET faces_at = ?, rotation = CASE WHEN rotation_source IS NULL THEN ? ELSE rotation END, rotation_source = COALESCE(rotation_source, 'auto') WHERE id = ?").bind(now, r.rotation, photoId)
    : db.prepare("UPDATE photos SET faces_at = ? WHERE id = ?").bind(now, photoId);
  stmts.push(rot, recountPhotos(db, [photoId]), ...autoStatusStatements(db), queueGroup(db));
  await db.batch(stmts);
  return true;
}

export async function applyMatchResult(db: D1Database, updates: Update[]): Promise<void> {
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < updates.length; i += CHUNK) {
    const chunk = updates.slice(i, i + CHUNK);
    const json = JSON.stringify(chunk.map((u) => ({ face_id: u.face_id, person_id: u.person_id, score: u.score, basis: u.basis })));
    stmts.push(db.prepare(
      `WITH u AS (SELECT json_extract(value, '$.face_id') AS face_id, json_extract(value, '$.person_id') AS person_id,
                         json_extract(value, '$.score') AS score, json_extract(value, '$.basis') AS basis FROM json_each(?1))
       UPDATE faces SET person_id = u.person_id,
              status = CASE WHEN u.person_id IS NULL THEN 'unknown' ELSE 'suggested' END,
              match_score = u.score, match_basis = u.basis, updated_at = ?2
       FROM u
       WHERE faces.id = u.face_id AND faces.status IN ('unknown','suggested','auto')
         AND (u.person_id IS NULL OR NOT EXISTS (SELECT 1 FROM face_rejections r WHERE r.face_id = faces.id AND r.person_id = u.person_id))`,
    ).bind(json, now));
    stmts.push(recountOfFaces(db, chunk.map((u) => u.face_id)));
  }
  if (stmts.length) await db.batch([...stmts, ...autoStatusStatements(db), queueGroup(db)]);
}
