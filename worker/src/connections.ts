// Connections: who appears with whom. Only confirmed faces count, and only on photos a member sees listed anywhere
// else (ready fronts, not hidden), so a hidden photo never adds to a pair. Sensitive photos are listed and flagged
// (blurred in the app), like /api/people and the timeline.
import { Hono } from "hono";
import { FRONT } from "./albums";
import type { HEnv } from "./batches";
import { withListFields } from "./shown";
import { isSensitive } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
/** (person, photo) once per confirmed person on a listed photo. */
const SEEN = `SELECT DISTINCT f.person_id, f.photo_id FROM faces f JOIN photos p ON p.id = f.photo_id
              WHERE f.status = 'confirmed' AND f.person_id IS NOT NULL AND ${FRONT}`;

export const connectionsApi = new Hono<HEnv>();

connectionsApi.get("/connections", async (c) => {
  const db = c.env.DB;
  const [people, pairs] = await Promise.all([
    db.prepare(
      `WITH cf AS (${SEEN})
       SELECT pe.id, pe.display_name AS name, k.n,
              cv.photo_id AS c_photo, cp.copies_v AS c_v, cp.rotation AS c_rot, cv.x AS c_x, cv.y AS c_y, cv.w AS c_w, cv.h AS c_h, ${isSensitive("cp")} AS c_sens
       FROM people pe JOIN (SELECT person_id, COUNT(*) AS n FROM cf GROUP BY person_id) k ON k.person_id = pe.id
       LEFT JOIN faces cv ON cv.id = (SELECT f.id FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.person_id = pe.id AND f.status = 'confirmed' AND ${FRONT}
                                      ORDER BY f.id IS pe.cover_face_id DESC, f.w * f.h >= 1, f.w * f.h DESC, f.id LIMIT 1)
       LEFT JOIN photos cp ON cp.id = cv.photo_id
       ORDER BY k.n DESC, pe.display_name COLLATE NOCASE, pe.id`,
    ).all<any>(),
    db.prepare(
      `WITH cf AS (${SEEN})
       SELECT x.person_id AS a, y.person_id AS b, COUNT(DISTINCT x.photo_id) AS n
       FROM cf x JOIN cf y ON y.photo_id = x.photo_id AND x.person_id < y.person_id
       GROUP BY x.person_id, y.person_id ORDER BY n DESC, a, b`,
    ).all<{ a: string; b: string; n: number }>(),
  ]);
  return c.json({
    people: people.results.map((r) => ({
      id: r.id, name: r.name, n: r.n,
      cover: r.c_photo ? { photo_id: r.c_photo, copies_v: r.c_v, rotation: r.c_rot, x: r.c_x, y: r.c_y, w: r.c_w, h: r.c_h, sensitive: !!r.c_sens } : null,
    })),
    pairs: pairs.results,
  });
});

/** The listed photos where both people are confirmed, oldest scan first. */
connectionsApi.get("/connections/photos", async (c) => {
  const a = c.req.query("a") ?? "", b = c.req.query("b") ?? "";
  if (!ID_RE.test(a) || !ID_RE.test(b) || a === b) return c.json({ error: "bad people" }, 400);
  const both = (k: string) => `EXISTS (SELECT 1 FROM faces f WHERE f.photo_id = p.id AND f.person_id = ${k} AND f.status = 'confirmed')`;
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.copies_v, p.rotation, p.width, p.height FROM photos p WHERE ${FRONT} AND ${both("?1")} AND ${both("?2")} ORDER BY p.ready_at, p.id`,
  ).bind(a, b).all<{ id: string }>();
  return c.json({ photos: await withListFields(c.env.DB, results) });
});
