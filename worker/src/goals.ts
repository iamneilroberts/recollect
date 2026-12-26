// Family goals on a batch, and credits on a photo: cooperative nudges, no leaderboard. Goal progress is counted from
// live data (faces confirmed; photos with a date or a place, as the help feed counts them) each time it is shown.
// Hidden photos are left out, as in the batch's own counts; sensitive ones count, but no photo is shown here. People are named by the person their
// account is linked to, or by the part of their email before the @; a full email never leaves this module.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { FRONT, LIVE, NO_DATE, NO_PLACE } from "./help";
import { shownValues } from "./shown";
import { newId } from "./ulid";
import { notHidden } from "./visibility";

const KINDS = ["faces", "dates", "places"] as const;
type Kind = (typeof KINDS)[number];
const ID_RE = /^[0-9A-Z]{26}$/;
const RECENT = 7 * 86_400_000; // a done goal stays on Home this long
/** The photos a goal counts: the batch's fronts, minus hidden ones. */
const COUNTED = `${FRONT} AND ${notHidden("p")}`;

/** SQL: the display name of user `u` (joined to people `pe` on u.person_id). */
export const NAME = "COALESCE(pe.display_name, substr(u.email, 1, instr(u.email, '@') - 1))";
export const MEMBER = (col: string) => `JOIN users u ON u.email = ${col} LEFT JOIN people pe ON pe.id = u.person_id`;
const FIELDS: Record<Exclude<Kind, "faces">, string> = { dates: "'date_earliest','date_latest'", places: "'place'" };

const title = (kind: Kind, batch: string) =>
  kind === "faces" ? `Name everyone in ${batch}` : kind === "dates" ? `Date every photo in ${batch}` : `Add a place to every photo in ${batch}`;

/** How far a batch is toward a goal of this kind: {done, total, auto}. auto: faces auto-tagged and not yet checked
 *  (they are reviewed under Review, not in the help feed). */
export async function progress(db: D1Database, batchId: string, kind: Kind) {
  const sql = kind === "faces"
    ? `SELECT COUNT(*) AS total, COALESCE(SUM(f.status = 'confirmed'), 0) AS done, COALESCE(SUM(f.status = 'auto'), 0) AS auto
       FROM faces f JOIN photos p ON p.id = f.photo_id WHERE p.batch_id = ? AND ${COUNTED} AND f.status != 'ignored'`
    : `SELECT COUNT(*) AS total, COALESCE(SUM(NOT (${kind === "dates" ? NO_DATE : NO_PLACE})), 0) AS done, 0 AS auto
       FROM photos p WHERE p.batch_id = ? AND ${COUNTED}`;
  const r = await db.prepare(sql).bind(batchId).first<{ total: number; done: number; auto: number }>();
  return { done: r?.done ?? 0, total: r?.total ?? 0, auto: r?.auto ?? 0 };
}
const complete = (p: { done: number; total: number }) => p.total > 0 && p.done >= p.total;

/** The members who did this kind of work in the batch: confirmed its faces, or set a date or place on its photos. */
export async function helpers(db: D1Database, batchId: string, kind: Kind): Promise<string[]> {
  const sql = kind === "faces"
    ? `SELECT DISTINCT ${NAME} AS name FROM faces f JOIN photos p ON p.id = f.photo_id ${MEMBER("f.confirmed_by")}
       WHERE p.batch_id = ? AND ${COUNTED} AND f.status = 'confirmed'`
    : `SELECT DISTINCT ${NAME} AS name FROM assertions a JOIN photos p ON p.id = a.subject_id ${MEMBER("a.created_by")}
       WHERE a.subject_type = 'photo' AND p.batch_id = ? AND ${COUNTED} AND a.field IN (${FIELDS[kind]}) AND a.source = 'user' AND ${LIVE}`;
  const { results } = await db.prepare(`${sql} ORDER BY name COLLATE NOCASE LIMIT 30`).bind(batchId).all<{ name: string }>();
  return results.map((r) => r.name);
}

type GoalRow = { id: string; batch_id: string; batch_title: string; kind: Kind; created_by: string; creator: string; created_at: number; done_at: number | null };

async function out(db: D1Database, g: GoalRow, email: string, role: string) {
  const p = await progress(db, g.batch_id, g.kind);
  let doneAt = g.done_at;
  if (doneAt === null && complete(p)) {
    doneAt = Date.now();
    await db.prepare("UPDATE goals SET done_at = ? WHERE id = ? AND done_at IS NULL").bind(doneAt, g.id).run();
  }
  return {
    id: g.id, batch_id: g.batch_id, batch_title: g.batch_title, kind: g.kind, title: title(g.kind, g.batch_title),
    done: p.done, total: p.total, auto: p.auto, done_at: doneAt, created_at: g.created_at, created_by: g.creator,
    can_remove: g.created_by === email || role === "admin",
    thanks: doneAt === null ? null : await helpers(db, g.batch_id, g.kind),
  };
}

const SELECT = `SELECT g.id, g.batch_id, b.title AS batch_title, g.kind, g.created_by, g.created_at, g.done_at,
  COALESCE((SELECT ${NAME} FROM users u LEFT JOIN people pe ON pe.id = u.person_id WHERE u.email = g.created_by), 'someone') AS creator
  FROM goals g JOIN batches b ON b.id = g.batch_id`;

export const goalsApi = new Hono<HEnv>();

/** GET /api/goals: open goals and those done in the last week (Home). ?batch_id=: every goal of that batch. */
goalsApi.get("/goals", async (c) => {
  const db = c.env.DB, batch = c.req.query("batch_id");
  const { results } = batch !== undefined
    ? await db.prepare(`${SELECT} WHERE g.batch_id = ? ORDER BY g.done_at IS NOT NULL, g.done_at DESC, g.created_at LIMIT 30`).bind(batch).all<GoalRow>()
    : await db.prepare(`${SELECT} WHERE g.done_at IS NULL OR g.done_at > ? ORDER BY g.done_at IS NOT NULL, g.created_at LIMIT 30`).bind(Date.now() - RECENT).all<GoalRow>();
  const goals = await Promise.all(results.map((g) => out(db, g, c.get("email"), c.get("role"))));
  return c.json({ goals });
});

/** POST /api/goals {batch_id, kind}: set a goal. One open goal of each kind per batch. */
goalsApi.post("/goals", async (c) => {
  const db = c.env.DB, b: any = await c.req.json().catch(() => null);
  if (typeof b?.batch_id !== "string" || !KINDS.includes(b.kind) || Object.keys(b).length !== 2) return c.json({ error: "invalid body" }, 400);
  if (!(await db.prepare("SELECT 1 AS x FROM batches WHERE id = ?").bind(b.batch_id).first())) return c.json({ error: "not found" }, 404);
  if (complete(await progress(db, b.batch_id, b.kind))) return c.json({ error: "Already done" }, 409);
  const id = newId();
  const r = await db.prepare("INSERT OR IGNORE INTO goals (id, batch_id, kind, created_by, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, b.batch_id, b.kind, c.get("email"), Date.now()).run();
  if (!r.meta.changes) return c.json({ error: "This batch already has that goal." }, 409);
  const g = await db.prepare(`${SELECT} WHERE g.id = ?`).bind(id).first<GoalRow>();
  return c.json(await out(db, g!, c.get("email"), c.get("role")));
});

/** DELETE /api/goals/:id: the person who set it, or an admin, takes it away. */
goalsApi.delete("/goals/:id", async (c) => {
  const id = c.req.param("id");
  const g = ID_RE.test(id) ? await c.env.DB.prepare("SELECT created_by FROM goals WHERE id = ?").bind(id).first<{ created_by: string }>() : null;
  if (!g) return c.json({ error: "not found" }, 404);
  if (g.created_by !== c.get("email") && c.get("role") !== "admin") return c.json({ error: "only the person who set this goal, or an admin, can remove it" }, 403);
  await c.env.DB.prepare("DELETE FROM goals WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

type Did = "faces" | "date" | "place";

/**
 * Who did what on a photo, members only: confirmed its faces, or set the date or place it shows. A value a member
 * typed is theirs, a note's facts are the note's writer's; any other value (the AI's, a batch's description, a
 * camera's, a visitor's) is the member's who accepted it, and no one's until then. [{name, did}] in order of first credit.
 */
export async function photoCredits(db: D1Database, photoId: string): Promise<{ name: string; did: Did[] }[]> {
  const shown = (await shownValues(db, [photoId], ["date_earliest", "date_latest", "place"])).get(photoId) ?? {};
  const ids = Object.values(shown).map((s) => s.assertion_id);
  const typer = "a.source = 'user' AND EXISTS (SELECT 1 FROM users m WHERE m.email = a.created_by)";
  const { results } = await db.prepare(
    `SELECT 'faces' AS did, u.email, ${NAME} AS name FROM faces f ${MEMBER("f.confirmed_by")} WHERE f.photo_id = ?1 AND f.status = 'confirmed'
     UNION ALL
     SELECT CASE a.field WHEN 'place' THEN 'place' ELSE 'date' END, u.email, ${NAME} FROM assertions a
       ${MEMBER(`CASE WHEN ${typer} THEN a.created_by ELSE a.accepted_by END`)}
     WHERE a.id IN (SELECT value FROM json_each(?2))`,
  ).bind(photoId, JSON.stringify(ids)).all<{ did: Did; email: string; name: string }>();
  const by = new Map<string, { name: string; did: Did[] }>();
  for (const did of ["faces", "date", "place"] as const)
    for (const r of results.filter((x) => x.did === did)) {
      const p = by.get(r.email) ?? by.set(r.email, { name: r.name, did: [] }).get(r.email)!;
      if (!p.did.includes(did)) p.did.push(did);
    }
  return [...by.values()];
}
