import { Hono } from "hono";
import { safeEqual, verifyAccessJwt } from "./auth";
import type { Env } from "./env";
import { newId } from "./ulid";

type Vars = { email: string; role: string };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

const EXT_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", tif: "image/tiff" };
const ID_RE = /^[0-9A-Z]{26}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

// ---- auth ----

app.use("/api/*", userAuth);
app.use("/img/*", userAuth);

async function userAuth(c: any, next: () => Promise<void>) {
  const payload = await verifyAccessJwt(c.req.header("Cf-Access-Jwt-Assertion"), c.env);
  const email = typeof payload?.email === "string" ? payload.email.toLowerCase() : null;
  if (!email) return c.json({ error: "unauthorized" }, 401);
  const user = await c.env.DB.prepare("SELECT role FROM users WHERE email = ?").bind(email).first();
  if (!user) return c.json({ error: "forbidden" }, 403);
  c.set("email", email);
  c.set("role", user.role as string);
  await next();
}

app.use("/agent/*", async (c, next) => {
  const payload = await verifyAccessJwt(c.req.header("Cf-Access-Jwt-Assertion"), c.env);
  const clientId = c.env.AGENT_CLIENT_ID;
  const key = c.env.AGENT_KEY;
  const bearer = /^Bearer (.+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
  if (!payload || !clientId || !key || !bearer) return c.json({ error: "unauthorized" }, 401);
  const idOk = typeof payload.common_name === "string" && (await safeEqual(payload.common_name, clientId));
  const keyOk = await safeEqual(bearer, key);
  if (!idOk || !keyOk) return c.json({ error: "unauthorized" }, 401);
  await next();
});

// ---- browser routes ----

app.get("/api/me", (c) => c.json({ email: c.get("email"), role: c.get("role") }));

app.get("/api/photos", async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "60", 10) || 60, 1), 200);
  // cursor is "<ready_at>:<id>" so photos sharing a ready_at are not skipped
  const before = c.req.query("before");
  let sql =
    "SELECT id, ready_at, width, height, print_w_in, print_h_in FROM photos WHERE status = 'ready'";
  const args: (string | number)[] = [];
  if (before) {
    const m = /^(\d+):([0-9A-Z]{26})$/.exec(before);
    if (!m) return c.json({ error: "bad cursor" }, 400);
    sql += " AND (ready_at < ? OR (ready_at = ? AND id < ?))";
    args.push(Number(m[1]), Number(m[1]), m[2]);
  }
  sql += " ORDER BY ready_at DESC, id DESC LIMIT ?";
  args.push(limit + 1);
  const { results } = await c.env.DB.prepare(sql).bind(...args).all<{ id: string; ready_at: number }>();
  const photos = results.slice(0, limit);
  const last = photos[photos.length - 1];
  const next = results.length > limit && last ? `${last.ready_at}:${last.id}` : null;
  return c.json({ photos, next });
});

app.get("/img/:kind/:id", async (c) => {
  const { kind, id } = c.req.param();
  if (!["thumb", "web", "original"].includes(kind) || !ID_RE.test(id)) return c.notFound();
  const row = await c.env.DB.prepare("SELECT ext FROM photos WHERE id = ? AND status = 'ready'")
    .bind(id)
    .first<{ ext: string }>();
  if (!row) return c.notFound();
  const key = kind === "original" ? `originals/${id}.${row.ext}` : `${kind}/${id}.webp`;
  const obj = await c.env.BUCKET.get(key);
  if (!obj) return c.notFound();
  return new Response(obj.body, {
    headers: {
      "Content-Type": kind === "original" ? EXT_TYPES[row.ext] : "image/webp",
      "Content-Length": String(obj.size),
      "Cache-Control": "private, max-age=86400",
    },
  });
});

// ---- agent routes ----

type PhotoRow = { id: string; sha256: string; status: string; ext: string; bytes: number };

app.post("/agent/photos", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const isInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
  // print size comes from the daemon's crop, not from the full scan's pixels
  // settings of the automatic fixes on the copies: a small plain object, or null
  const isEnhance = (v: unknown) =>
    v === null || v === undefined ||
    (typeof v === "object" && !Array.isArray(v) && JSON.stringify(v).length <= 2048);
  const isInch = (v: unknown) => v === null || v === undefined || (typeof v === "number" && v > 0 && v < 100);
  if (
    !b ||
    typeof b.sha256 !== "string" || !SHA_RE.test(b.sha256) ||
    !(b.ext in EXT_TYPES) ||
    !isInt(b.bytes) || !isInt(b.width) || !isInt(b.height) ||
    !(b.dpi === null || b.dpi === undefined || isInt(b.dpi)) ||
    typeof b.source_name !== "string" ||
    !isInch(b.print_w_in) || !isInch(b.print_h_in) ||
    !isEnhance(b.enhance)
  ) {
    return c.json({ error: "invalid body" }, 400);
  }
  const existing = await c.env.DB.prepare("SELECT id, status FROM photos WHERE sha256 = ?")
    .bind(b.sha256).first<{ id: string; status: string }>();
  if (existing) return c.json(existing);
  const id = newId();
  const dpi = b.dpi ?? null;
  try {
    await c.env.DB.prepare(
      `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, dpi, print_w_in, print_h_in, source_name, enhance, created_at)
       VALUES (?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, b.sha256, b.ext, b.bytes, b.width, b.height, dpi, b.print_w_in ?? null, b.print_h_in ?? null, b.source_name, b.enhance ? JSON.stringify(b.enhance) : null, Date.now()).run();
  } catch {
    // lost a race on the sha256 UNIQUE constraint: return the winner
    const winner = await c.env.DB.prepare("SELECT id, status FROM photos WHERE sha256 = ?")
      .bind(b.sha256).first<{ id: string; status: string }>();
    if (winner) return c.json(winner);
    throw new Error("insert failed");
  }
  return c.json({ id, status: "uploading" });
});

async function loadRow(c: any): Promise<PhotoRow | null> {
  const id = c.req.param("id");
  if (!ID_RE.test(id)) return null;
  return c.env.DB.prepare("SELECT id, sha256, status, ext, bytes FROM photos WHERE id = ?").bind(id).first();
}

/** Streams the request body to R2. Needs Content-Length so the stream has a known size. */
async function putStream(c: any, key: string, contentType: string, sha256?: string, expectBytes?: number) {
  const len = Number(c.req.header("Content-Length"));
  if (!Number.isInteger(len) || len <= 0 || !c.req.raw.body) return c.json({ error: "Content-Length required" }, 411);
  if (expectBytes !== undefined && len !== expectBytes) return c.json({ error: "length does not match row bytes" }, 400);
  const { readable, writable } = new FixedLengthStream(len);
  const pipe = c.req.raw.body.pipeTo(writable);
  try {
    await c.env.BUCKET.put(key, readable, {
      httpMetadata: { contentType },
      ...(sha256 ? { sha256 } : {}),
    });
    await pipe;
  } catch (e) {
    return c.json({ error: sha256 ? "upload rejected (sha256 mismatch or stream error)" : "upload failed" }, 422);
  }
  return c.json({ ok: true, key });
}

app.put("/agent/photos/:id/original", async (c) => {
  const row = await loadRow(c);
  if (!row) return c.json({ error: "not found" }, 404);
  if (row.status === "ready") return c.json({ error: "original is immutable once ready" }, 409);
  const ct = (c.req.header("Content-Type") ?? "").split(";")[0].trim();
  if (ct !== EXT_TYPES[row.ext]) return c.json({ error: "content type does not match ext" }, 415);
  return putStream(c, `originals/${row.id}.${row.ext}`, ct, row.sha256, row.bytes);
});

for (const kind of ["web", "thumb"] as const) {
  app.put(`/agent/photos/:id/${kind}`, async (c) => {
    const row = await loadRow(c);
    if (!row) return c.json({ error: "not found" }, 404);
    if ((c.req.header("Content-Type") ?? "").split(";")[0].trim() !== "image/webp")
      return c.json({ error: "content type must be image/webp" }, 415);
    return putStream(c, `${kind}/${row.id}.webp`, "image/webp");
  });
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");

app.post("/agent/photos/:id/complete", async (c) => {
  const row = await loadRow(c);
  if (!row) return c.json({ error: "not found" }, 404);
  if (row.status === "ready") return c.json({ id: row.id, status: "ready", sha256: row.sha256 });
  const [orig, web, thumb] = await Promise.all([
    c.env.BUCKET.head(`originals/${row.id}.${row.ext}`),
    c.env.BUCKET.head(`web/${row.id}.webp`),
    c.env.BUCKET.head(`thumb/${row.id}.webp`),
  ]);
  const missing = [!orig && "original", !web && "web", !thumb && "thumb"].filter(Boolean);
  if (missing.length) return c.json({ error: `missing: ${missing.join(", ")}` }, 409);
  const stored = orig!.checksums.sha256;
  if (!stored || hex(stored) !== row.sha256) return c.json({ error: "original sha256 mismatch" }, 409);
  await c.env.DB.prepare("UPDATE photos SET status = 'ready', ready_at = ? WHERE id = ? AND status = 'uploading'")
    .bind(Date.now(), row.id).run();
  return c.json({ id: row.id, status: "ready", sha256: row.sha256 });
});

export default app;
