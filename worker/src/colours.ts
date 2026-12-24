// Search by main colour (issue #1). The homelab names each photo's main colours from its web copy (recollectd/colour.py)
// and sends them with the stage-0 report, or later through the backfill (scripts/backfill_colour.py); one
// photo_colours row per colour. /api/search's colour filter (search.ts) matches a photo when the colour is among them.
// They follow the copy the family sees (#31): a redone copy (recopy.ts) and a kept restoration bring their own, Undo
// puts the plain copy's back (restore.ts). The same-print fingerprint (dhash) stays the scan's.
import { Hono } from "hono";
import type { HEnv } from "./batches";

const ID_RE = /^[0-9A-Z]{26}$/;
export const COLOURS = ["red", "orange", "yellow", "green", "blue", "purple", "pink", "brown", "sepia", "bw"];

/** The colours of an agent body are wrong (missing or null is fine): up to 3 distinct {name, share 0..1}. */
export const badColours = (b: any) => {
  const c = b?.colours;
  if (c == null) return false;
  return !Array.isArray(c) || c.length > 3 || new Set(c.map((x: any) => x?.name)).size !== c.length ||
    !c.every((x: any) => x && COLOURS.includes(x.name) && typeof x.share === "number" && x.share >= 0 && x.share <= 1);
};

/** Statements that store a photo's colours in place of any it had. With `when` (a condition on its photos row, then
 *  that condition's arguments), only if it holds when they run. */
export const colourStatements = (db: D1Database, id: string, colours: { name: string; share: number }[], when: [string, ...unknown[]] = ["1 = 1"]) => {
  const [cond, ...args] = when, holds = `EXISTS (SELECT 1 FROM photos WHERE id = ? AND ${cond})`;
  return [
    db.prepare(`DELETE FROM photo_colours WHERE photo_id = ? AND ${holds}`).bind(id, id, ...args),
    ...colours.map((c) => db.prepare(`INSERT INTO photo_colours (photo_id, name, share) SELECT ?, ?, ? WHERE ${holds}`).bind(id, c.name, c.share, id, ...args)),
  ];
};

export const coloursAgent = new Hono<HEnv>();

/** Photos with no colours yet, for scripts/backfill_colour.py: 200 at a time in id order, after `after`. all=1 lists
 *  every photo, coloured or not, so a changed colour.py can redo them all (backfill_colour.py --all). */
coloursAgent.get("/colours/missing", async (c) => {
  const after = c.req.query("after") ?? "";
  if (after && !ID_RE.test(after)) return c.json({ error: "bad cursor" }, 400);
  const missing = c.req.query("all") === "1" ? "" : "AND NOT EXISTS (SELECT 1 FROM photo_colours WHERE photo_id = p.id)";
  const { results } = await c.env.DB.prepare(
    `SELECT id FROM photos p WHERE status = 'ready' AND discarded = 0 AND back_of IS NULL AND id > ?
        ${missing} ORDER BY id LIMIT 200`,
  ).bind(after).all();
  return c.json({ photos: results });
});

/** {colours} from the backfill; [] = nothing to name. */
coloursAgent.post("/photos/:id/colours", async (c) => {
  const id = c.req.param("id"), b: any = await c.req.json().catch(() => null);
  if (!ID_RE.test(id) || !Array.isArray(b?.colours) || badColours(b)) return c.json({ error: "invalid body" }, 400);
  if (!(await c.env.DB.prepare("SELECT 1 FROM photos WHERE id = ?").bind(id).first())) return c.json({ error: "not found" }, 404);
  await c.env.DB.batch(colourStatements(c.env.DB, id, b.colours));
  return c.json({ ok: true });
});
