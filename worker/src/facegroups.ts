// Unknown-face groups (issue #9): the homelab groups unnamed faces that look alike, so one answer names them all.
// Only face ids come from the homelab, never embeddings. Naming a group is a person's confirmation of each face
// they left ticked; the ones they untick are recorded as "not this person", like a rejected suggestion.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { insertPerson, queueMatchFocus, recountOfFaces, validatePerson } from "./faces";
import { logFaces } from "./activity";
import { markStale } from "./shown";
import { newId } from "./ulid";
import { FACES_TO_NAME, isSensitive, toNameFront } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
const MAX_GROUPED = 50000;
const CHUNK = 500;
const LIST_GROUPS = 100;
const LIST_FACES = 200; // per group
/** A queued group job waits until this long after the last one finished, so a scanning session regroups every few minutes, not after every photo. */
export const GROUP_COOLDOWN_MS = 3 * 60 * 1000;

/** Queue a group job unless one is already queued. Run after new faces arrive and after matching changes which faces are unknown. */
export const queueGroup = (db: D1Database) => {
  const now = Date.now();
  return db.prepare(
    `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
     SELECT ?1, 'group', 'queued', '{}', ?2, ?2
     WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'group' AND status = 'queued')`,
  ).bind(newId(now), now);
};

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/** `{groups: [[face_id, ...], ...]}`: each group has 2 or more faces, and a face is in at most one group. */
export function validateGroupResult(r: unknown): Result<string[][]> {
  const bad = (error: string) => ({ ok: false as const, error });
  const groups = (r as any)?.groups;
  if (!Array.isArray(groups)) return bad("groups must be a list");
  const seen = new Set<string>();
  for (const g of groups) {
    if (!Array.isArray(g) || g.length < 2) return bad("a group needs 2 or more faces");
    for (const id of g) {
      if (typeof id !== "string" || !ID_RE.test(id)) return bad("bad face id");
      if (seen.has(id)) return bad("a face is in more than one group");
      seen.add(id);
    }
    if (seen.size > MAX_GROUPED) return bad("too many faces");
  }
  return { ok: true, value: groups as string[][] };
}

/** Replaces every group. Faces that are no longer unknown (named or redetected since the job started) are left out. */
export async function applyGroupResult(db: D1Database, groups: string[][]): Promise<void> {
  const now = Date.now();
  const rows = groups.flatMap((g) => { const gid = [...g].sort()[0]; return g.map((f) => ({ f, g: gid })); });
  const stmts: D1PreparedStatement[] = [db.prepare("DELETE FROM face_groups")];
  for (let i = 0; i < rows.length; i += CHUNK) {
    stmts.push(db.prepare(
      `INSERT INTO face_groups (face_id, group_id, created_at)
       SELECT f.id, json_extract(j.value, '$.g'), ?2 FROM json_each(?1) j JOIN faces f ON f.id = json_extract(j.value, '$.f')
       WHERE f.status = 'unknown'`,
    ).bind(JSON.stringify(rows.slice(i, i + CHUNK)), now));
  }
  await db.batch(stmts);
}

// ---- agent ----

export const groupAgent = new Hono<HEnv>();

const SHOWN = toNameFront("p"); // the photos FACES_TO_NAME counts, so grouped faces never outnumber faces to name

/** The faces to group: unknown faces on photos that are shown. */
groupAgent.get("/faces/unknown", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT f.id AS face_id, f.photo_id FROM faces f JOIN photos p ON p.id = f.photo_id
     WHERE f.status = 'unknown' AND f.manual = 0 AND ${SHOWN} ORDER BY f.id`,
  ).all();
  return c.json({ faces: results });
});

// ---- browser ----

export const groupApi = new Hono<HEnv>();

const LIVE = `SELECT g.group_id, f.id AS face_id, f.photo_id, p.copies_v, p.rotation, f.x, f.y, f.w, f.h, ${isSensitive("p")} AS sensitive
  FROM face_groups g JOIN faces f ON f.id = g.face_id JOIN photos p ON p.id = f.photo_id
  WHERE f.status = 'unknown' AND ${SHOWN}`;

/** Groups with 2 or more faces still unknown, how many faces they hold, and how many faces are left to name in all (FACES_TO_NAME, the count every page shows). */
const totals = (db: D1Database) => db.prepare(
  `WITH sized AS (SELECT group_id, COUNT(*) AS n FROM (${LIVE}) GROUP BY group_id HAVING n >= 2)
   SELECT COUNT(*) AS groups, COALESCE(SUM(n), 0) AS grouped_faces,
          ${FACES_TO_NAME} AS to_name
   FROM sized`,
).first<{ groups: number; grouped_faces: number; to_name: number }>();

groupApi.get("/face-groups/count", async (c) => c.json(await totals(c.env.DB)));

/** Groups, largest first, each with its faces as crops. ?preview=1: only each group's first face (the Faces wall's
 *  tiles); ?group=id: just that group, with all its faces (the wall's sheet, when it opens). */
groupApi.get("/face-groups", async (c) => {
  const db = c.env.DB;
  const one = c.req.query("group"), preview = c.req.query("preview") === "1";
  if (one !== undefined && !ID_RE.test(one)) return c.json({ error: "bad group id" }, 400);
  const q = one ? db.prepare(`${LIVE} AND g.group_id = ? ORDER BY g.group_id, f.id`).bind(one) : db.prepare(`${LIVE} ORDER BY g.group_id, f.id`);
  const [{ results }, t] = await Promise.all([q.all<any>(), totals(db)]);
  const byGroup = new Map<string, any[]>();
  for (const { group_id, ...face } of results) byGroup.set(group_id, [...(byGroup.get(group_id) ?? []), { ...face, sensitive: !!face.sensitive }]);
  const groups = [...byGroup].filter(([, fs]) => fs.length >= 2)
    .sort(([a, fa], [b, fb]) => fb.length - fa.length || (a < b ? -1 : 1))
    .slice(0, LIST_GROUPS)
    .map(([id, fs]) => ({ id, size: fs.length, faces: fs.slice(0, preview ? 1 : LIST_FACES) }));
  return c.json({ groups, totals: t });
});

const LIST_SINGLES = 300;

/** Unknown faces in no look-alike group of 2 or more, newest first, as crops: the wall shows each as one face to name. */
groupApi.get("/face-groups/singles", async (c) => {
  const { results } = await c.env.DB.prepare(
    `WITH live AS (${LIVE}), big AS (SELECT group_id FROM live GROUP BY group_id HAVING COUNT(*) >= 2)
     SELECT f.id AS face_id, f.photo_id, p.copies_v, p.rotation, f.x, f.y, f.w, f.h, ${isSensitive("p")} AS sensitive
     FROM faces f JOIN photos p ON p.id = f.photo_id
     WHERE f.status = 'unknown' AND f.manual = 0 AND ${SHOWN}
       AND f.id NOT IN (SELECT face_id FROM live WHERE group_id IN (SELECT group_id FROM big))
     ORDER BY f.id DESC LIMIT ?`,
  ).bind(LIST_SINGLES).all<any>();
  return c.json({ faces: results.map((f) => ({ ...f, sensitive: !!f.sensitive })) });
});

const idList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= 500 && v.every((x) => typeof x === "string" && ID_RE.test(x));

/**
 * Name a group: `{face_ids, not_ids?, person_id}` or `{face_ids, not_ids?, person: {display_name, ...}}`.
 * face_ids (the ticked faces) are confirmed as the person, except faces already named or ignored, faces placed by hand,
 * and faces someone already said are not this person: those are skipped. not_ids (unticked) are recorded as not this
 * person, so they are never suggested as them, and leave the group until the next grouping.
 */
groupApi.post("/face-groups/name", async (c) => {
  const db = c.env.DB;
  const b: any = await c.req.json().catch(() => null);
  if (!b || !idList(b.face_ids) || !b.face_ids.length || !(b.not_ids === undefined || idList(b.not_ids)))
    return c.json({ error: "invalid body" }, 400);
  const yes = [...new Set(b.face_ids as string[])], no = [...new Set((b.not_ids ?? []) as string[])];
  if (no.some((x) => yes.includes(x))) return c.json({ error: "a face can't be both in and out" }, 400);
  const email = c.get("email");
  const stmts: D1PreparedStatement[] = [];
  let personId: string;
  if (b.person_id !== undefined) {
    if (typeof b.person_id !== "string" || !ID_RE.test(b.person_id) ||
        !(await db.prepare("SELECT 1 AS x FROM people WHERE id = ?").bind(b.person_id).first())) return c.json({ error: "unknown person" }, 400);
    personId = b.person_id;
  } else {
    const v = validatePerson(b.person, false);
    if (!v.ok) return c.json({ error: "invalid body" }, 400);
    const p = insertPerson(db, { display_name: v.value.display_name, relation_to_me: v.value.relation_to_me, birth_year: v.value.birth_year }, email);
    stmts.push(p.stmt);
    personId = p.id;
  }
  const { results: named } = await db.prepare(
    `SELECT id, photo_id, person_id FROM faces WHERE id IN (SELECT value FROM json_each(?1)) AND manual = 0 AND status IN ('unknown','suggested','auto')
       AND NOT EXISTS (SELECT 1 FROM face_rejections r WHERE r.face_id = faces.id AND r.person_id = ?2)`,
  ).bind(JSON.stringify(yes), personId).all<{ id: string; photo_id: string; person_id: string | null }>();
  if (!named.length) return c.json({ error: "none of these faces can be named now", named: 0, skipped: yes.length }, 409);

  const now = Date.now();
  const ids = JSON.stringify(named.map((f) => f.id)), outs = JSON.stringify(no);
  const photos = [...new Set(named.map((f) => f.photo_id))];
  // one naming is one thing known from memory (kudos): one face not suggested as this person gets the credit
  const fresh = named.find((f) => f.person_id !== personId)?.id ?? null;
  stmts.push(
    db.prepare(
      `UPDATE faces SET status = 'confirmed', person_id = ?2,
              match_score = CASE WHEN person_id = ?2 THEN match_score END, match_basis = CASE WHEN person_id = ?2 THEN match_basis END,
              unprompted = id IS ?5, confirmed_by = ?3, confirmed_at = ?4, updated_at = ?4
       WHERE id IN (SELECT value FROM json_each(?1)) AND status IN ('unknown','suggested','auto')`,
    ).bind(ids, personId, email, now, fresh),
    db.prepare(
      `INSERT OR IGNORE INTO face_rejections (face_id, person_id, created_at)
       SELECT id, ?2, ?3 FROM faces WHERE id IN (SELECT value FROM json_each(?1)) AND status IN ('unknown','suggested','auto')`,
    ).bind(outs, personId, now),
    db.prepare(
      `UPDATE faces SET status = 'unknown', person_id = NULL, match_score = NULL, match_basis = NULL, updated_at = ?3
       WHERE id IN (SELECT value FROM json_each(?1)) AND status IN ('suggested','auto') AND person_id = ?2`,
    ).bind(outs, personId, now),
    db.prepare("DELETE FROM face_groups WHERE face_id IN (SELECT value FROM json_each(?1)) OR face_id IN (SELECT value FROM json_each(?2))").bind(ids, outs),
    recountOfFaces(db, [...named.map((f) => f.id), ...no]),
    ...queueMatchFocus(db, photos.slice(0, 100)), // a newly named face starts matching from its own batch, place and period
    markStale(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(photos)),
    logFaces(db, email, named.map((f) => f.id), now),
  );
  await db.batch(stmts);
  return c.json({ person_id: personId, named: named.length, skipped: yes.length - named.length });
});
