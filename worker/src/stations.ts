// Lane P: scan station keys for the Windows scan station app (windows-station/).
// A station key belongs to one member and is not tied to a batch: /u/upload puts each scan into the batch that
// member has chosen to scan into (one per member, set from any batch page). The /u routes live in uploads.ts.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { sha256Hex } from "./priors";
import { newToken } from "./shares";
import { newId } from "./ulid";

/** What /u/upload answers when the key's member has not chosen a batch; the app shows it as is. */
export const NO_BATCH = "Pick a batch to scan into on recollect.family";

/** For /u: the key's id and member, and the batch that member scans into (null if none, or it is gone).
 * The member must still be in users and must have been added before the key was made, so a key dies when its
 * member is removed and does not come back if the same email is added again later. */
export const stationKeyRow = async (db: D1Database, key: string) =>
  db.prepare(
    `SELECT k.id, k.email, b.id AS batch_id, b.title FROM station_keys k
     JOIN users u ON u.email = k.email AND u.created_at <= k.created_at
     LEFT JOIN scan_targets t ON t.email = k.email
     LEFT JOIN batches b ON b.id = t.batch_id AND b.id != 'unsorted'
     WHERE k.token_hash = ? AND k.revoked_at IS NULL`,
  ).bind(await sha256Hex(key)).first<{ id: string; email: string; batch_id: string | null; title: string | null }>();

export const stationKeyUsed = (db: D1Database, id: string) =>
  db.prepare("UPDATE station_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), id).run();

const target = (db: D1Database, email: string) =>
  db.prepare(
    `SELECT b.id AS batch_id, b.title FROM scan_targets t JOIN batches b ON b.id = t.batch_id AND b.id != 'unsorted' WHERE t.email = ?`,
  ).bind(email).first<{ batch_id: string; title: string }>();

export const stationsApi = new Hono<HEnv>();

/** The batch this member's scan station sends into: { batch_id, title } (both null if none), and how many station
 * keys they have, so the batch page shows its "Scan into this batch" switch only to members who scan this way. */
stationsApi.get("/scan-target", async (c) => {
  const email = c.get("email");
  const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM station_keys WHERE email = ? AND revoked_at IS NULL").bind(email).first<{ n: number }>();
  return c.json({ ...((await target(c.env.DB, email)) ?? { batch_id: null, title: null }), keys: n?.n ?? 0 });
});

/** Choose the batch to scan into ({ batch_id }), or stop scanning into any ({ batch_id: null }). */
stationsApi.put("/scan-target", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const email = c.get("email");
  if (b?.batch_id === null) {
    await c.env.DB.prepare("DELETE FROM scan_targets WHERE email = ?").bind(email).run();
    return c.json({ batch_id: null, title: null });
  }
  if (typeof b?.batch_id !== "string") return c.json({ error: "invalid body" }, 400);
  const batch = b.batch_id === "unsorted" ? null : await c.env.DB.prepare("SELECT id, title FROM batches WHERE id = ?").bind(b.batch_id).first<{ id: string; title: string }>();
  if (!batch) return c.json({ error: "choose a batch first" }, 400);
  await c.env.DB.prepare(
    "INSERT INTO scan_targets (email, batch_id, updated_at) VALUES (?, ?, ?) ON CONFLICT (email) DO UPDATE SET batch_id = excluded.batch_id, updated_at = excluded.updated_at",
  ).bind(email, batch.id, Date.now()).run();
  return c.json({ batch_id: batch.id, title: batch.title });
});

stationsApi.get("/station-keys", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, label, created_at, last_used_at FROM station_keys WHERE email = ? AND revoked_at IS NULL ORDER BY created_at DESC",
  ).bind(c.get("email")).all();
  return c.json({ keys: results });
});

stationsApi.post("/station-keys", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const label = typeof b?.label === "string" ? b.label.trim() : "";
  if (!label || label.length > 100) return c.json({ error: "invalid body" }, 400);
  const key = "rs_" + newToken();
  const id = newId();
  await c.env.DB.prepare("INSERT INTO station_keys (id, token_hash, email, label, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, await sha256Hex(key), c.get("email"), label, Date.now()).run();
  // the key is shown this once; only its hash is kept
  return c.json({ id, key, label });
});

/** Turn a key off. Your own keys; an admin can turn off anyone's. */
stationsApi.delete("/station-keys/:id", async (c) => {
  const r = await c.env.DB.prepare("UPDATE station_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND (email = ? OR ? = 'admin')")
    .bind(Date.now(), c.req.param("id"), c.get("email"), c.get("role")).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
});
