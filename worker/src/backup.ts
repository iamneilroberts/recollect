// Second backup (#19): the homelab pulls these (agent auth, outbound only) into local storage, see docs/backup.md.
// A full copy of the vault for its owner, not a share: every ready photo and every row, hidden or not.
import { Hono } from "hono";
import type { HEnv } from "./batches";

const ID_RE = /^[0-9A-Z]{26}$/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const backupAgent = new Hono<HEnv>();

const limitOf = (v: string | undefined, def: number, max: number) => Math.min(Math.max(parseInt(v ?? "", 10) || def, 1), max);

backupAgent.get("/backup/photos", async (c) => {
  const after = c.req.query("after") ?? "";
  if (after && !ID_RE.test(after)) return c.json({ error: "bad after" }, 400);
  const limit = limitOf(c.req.query("limit"), 500, 1000);
  const { results } = await c.env.DB.prepare(
    "SELECT id, ext, sha256, bytes FROM photos WHERE status = 'ready' AND id > ? ORDER BY id LIMIT ?",
  ).bind(after, limit + 1).all<{ id: string }>();
  const photos = results.slice(0, limit);
  return c.json({ photos, next: results.length > limit ? photos[photos.length - 1].id : null });
});

backupAgent.get("/backup/original/:id", async (c) => {
  const id = c.req.param("id");
  const row = ID_RE.test(id) ? await c.env.DB.prepare("SELECT ext FROM photos WHERE id = ? AND status = 'ready'").bind(id).first<{ ext: string }>() : null;
  const obj = row && (await c.env.BUCKET.get(`originals/${id}.${row.ext}`));
  if (!obj) return c.json({ error: "not found" }, 404);
  return new Response(obj.body, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(obj.size) } });
});

const SCHEMA_SQL = "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'";

backupAgent.get("/backup/schema", async (c) => {
  const { results } = await c.env.DB.prepare(`${SCHEMA_SQL} ORDER BY type = 'table' DESC, name`).all();
  return c.json({ schema: results });
});

backupAgent.get("/backup/rows", async (c) => {
  const table = c.req.query("table") ?? "";
  const after = parseInt(c.req.query("after") ?? "0", 10) || 0;
  const limit = limitOf(c.req.query("limit"), 1000, 5000);
  // only a table named in the schema, so the name can be put into the SQL
  const known = NAME_RE.test(table) && (await c.env.DB.prepare(`${SCHEMA_SQL} AND type = 'table' AND name = ?`).bind(table).first());
  if (!known) return c.json({ error: "unknown table" }, 400);
  const [columns, ...rows] = (await c.env.DB.prepare(`SELECT rowid AS rowid_, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`)
    .bind(after, limit + 1).raw({ columnNames: true })) as unknown[][];
  const page = rows.slice(0, limit);
  return c.json({ columns: columns ?? [], rows: page, next: rows.length > limit ? (page[page.length - 1][0] as number) : null });
});
