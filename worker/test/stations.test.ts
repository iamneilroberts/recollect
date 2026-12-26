// Lane P: scan station keys for the Windows scan station app, and the one batch each member scans into.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { KEY_DAILY_CAP } from "../src/uploads";
import { NO_BATCH } from "../src/stations";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let good: CryptoKeyPair;

beforeAll(async () => {
  good = (await generateKeyPair("RS256", { extractable: true })) as CryptoKeyPair;
  const jwk: JWK = { ...(await exportJWK(good.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    return realFetch(input as any, init);
  });
});

beforeEach(async () => {
  await E.DB.exec("DELETE FROM uploads; DELETE FROM upload_keys; DELETE FROM station_keys; DELETE FROM scan_targets; DELETE FROM users; DELETE FROM jobs; DELETE FROM batches WHERE id != 'unsorted';");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('neil@example.com', 'admin', 0), ('kat@example.com', 'member', 0)").run();
  const { objects } = await E.BUCKET.list({ prefix: "incoming/" });
  for (const o of objects) await E.BUCKET.delete(o.key);
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(good.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const asUser = async (email = "kat@example.com") => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const json = (h: Record<string, string>, body: unknown, method = "POST") => ({ method, headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify(body) });
const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5]);
const send = (key: string, name = "scan.png", body = PNG) =>
  call(`/u/upload?name=${name}`, { method: "PUT", body, headers: { ...bearer(key), "Content-Length": String(body.length) } });
// an iPhone HEIC starts with an 'ftyp' box: size, "ftyp", brand
const HEIC = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypheic"), 0, 0, 0, 0, 1, 2, 3]);

async function newBatch(title: string, h?: Record<string, string>) {
  const r = await call("/api/batches", json(h ?? (await asUser()), { title }));
  return ((await r.json()) as { id: string }).id;
}
async function makeKey(h?: Record<string, string>) {
  const r = await call("/api/station-keys", json(h ?? (await asUser()), { label: "Laptop" }));
  expect(r.status).toBe(200);
  return (await r.json()) as { id: string; key: string };
}
const scanInto = async (batch_id: string | null, h?: Record<string, string>) => call("/api/scan-target", json(h ?? (await asUser()), { batch_id }, "PUT"));
const check = async (key: string) => call("/u/check", { headers: bearer(key) });

describe("scan station keys", () => {
  it("only its hash is stored; with no batch chosen, /u/check gives no title and an upload is refused with the message", async () => {
    const k = await makeKey();
    expect(k.key).toMatch(/^rs_/);
    expect(JSON.stringify(await E.DB.prepare("SELECT * FROM station_keys").all())).not.toContain(k.key);
    expect(await (await check(k.key)).json()).toEqual({ batch_title: null });
    const r = await send(k.key);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: NO_BATCH });
    expect((await E.BUCKET.list({ prefix: "incoming/" })).objects).toHaveLength(0);
  });

  it("uploads into the member's chosen batch, which they can change; /u/check gives only its title", async () => {
    const a = await newBatch("Box A"), b = await newBatch("Box B");
    const k = await makeKey();
    expect((await scanInto(a)).status).toBe(200);
    expect(await (await check(k.key)).json()).toEqual({ batch_title: "Box A" });
    const r1 = await send(k.key);
    expect(r1.status).toBe(200);
    await scanInto(b);
    expect(await (await call("/api/scan-target", { headers: await asUser() })).json()).toEqual({ batch_id: b, title: "Box B", keys: 1 });
    const r2 = await send(k.key);
    const rows = await E.DB.prepare("SELECT id, batch_id, created_by, via, key_id FROM uploads ORDER BY created_at, id").all();
    expect(rows.results.map((x: any) => x.batch_id).sort()).toEqual([a, b].sort());
    expect(rows.results.every((x: any) => x.created_by === "kat@example.com" && x.via === "key" && x.key_id === k.id)).toBe(true);
    expect(((await r2.json()) as any).id).toBeTruthy();
    const keys = ((await (await call("/api/station-keys", { headers: await asUser() })).json()) as any).keys;
    expect(keys).toMatchObject([{ id: k.id, label: "Laptop" }]);
    expect(keys[0].last_used_at).toBeGreaterThan(0);
    // each member has their own batch: Neil chose none
    const nk = await makeKey(await asUser("neil@example.com"));
    expect((await send(nk.key)).status).toBe(409);
    // turning it off stops scanning
    await scanInto(null);
    expect((await send(k.key)).status).toBe(409);
  });

  it("the built-in unsorted batch and a missing batch cannot be chosen; a chosen batch that is gone counts as none", async () => {
    expect((await scanInto("unsorted")).status).toBe(400);
    expect((await scanInto("NOPE")).status).toBe(400);
    const a = await newBatch("Box A");
    const k = await makeKey();
    await scanInto(a);
    await E.DB.prepare("DELETE FROM batches WHERE id = ?").bind(a).run();
    expect(await (await check(k.key)).json()).toEqual({ batch_title: null });
    expect((await send(k.key)).status).toBe(409);
  });

  it("is upload-only, revocable, and dies when its member is removed (and stays dead if they are added back)", async () => {
    const a = await newBatch("Box A");
    const k = await makeKey();
    await scanInto(a);
    expect((await call("/api/photos", { headers: bearer(k.key) })).status).toBe(401);
    expect((await call("/api/scan-target", json(bearer(k.key), { batch_id: null }, "PUT"))).status).toBe(401);
    expect((await check(k.key + "x")).status).toBe(401);
    // an admin can turn it off; someone who is not a member cannot
    expect((await call(`/api/station-keys/${k.id}`, { method: "DELETE", headers: await asUser("neil@example.com") })).status).toBe(200);
    expect((await check(k.key)).status).toBe(401);
    const k2 = await makeKey();
    expect((await call(`/api/station-keys/${k2.id}`, { method: "DELETE", headers: { "Cf-Access-Jwt-Assertion": await jwt({ email: "kat2@example.com" }) } })).status).toBe(403);
    await E.DB.prepare("DELETE FROM users WHERE email = 'kat@example.com'").run();
    expect((await check(k2.key)).status).toBe(401);
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('kat@example.com', 'member', ?)").bind(Date.now() + 1).run();
    expect((await check(k2.key)).status).toBe(401);
  });

  it("a member cannot turn off another member's key", async () => {
    const k = await makeKey(await asUser("neil@example.com"));
    expect((await call(`/api/station-keys/${k.id}`, { method: "DELETE", headers: await asUser() })).status).toBe(404);
    expect((await check(k.key)).status).toBe(200);
  });

  it("has the same daily cap as an upload key", async () => {
    const a = await newBatch("Box A");
    const k = await makeKey();
    await scanInto(a);
    await E.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO uploads (id, batch_id, name, ext, bytes, status, created_by, via, key_id, created_at, updated_at)
       SELECT 'X' || i, ?, 'a.png', 'png', 1, 'ingested', 'kat@example.com', 'key', ?, ?, 0 FROM n`,
    ).bind(KEY_DAILY_CAP, a, k.id, Date.now()).run();
    expect((await send(k.key)).status).toBe(429);
  });

  it("takes HEIC photos (stored as heic, served to the homelab as image/heic); a .heic that isn't one is refused", async () => {
    const a = await newBatch("Box A");
    const k = await makeKey();
    await scanInto(a);
    const r = await send(k.key, "IMG_0001.HEIC", HEIC);
    expect(r.status).toBe(200);
    const id = ((await r.json()) as any).id;
    expect(await E.DB.prepare("SELECT ext FROM uploads WHERE id = ?").bind(id).first()).toEqual({ ext: "heic" });
    expect((await send(k.key, "b.heif", HEIC)).status).toBe(200);
    expect((await send(k.key, "fake.heic", PNG)).status).toBe(415);
    expect((await send(k.key, "fake.png", HEIC)).status).toBe(415);
  });
});

describe("GET /api/me has_scanned", () => {
  const scanned = async (email = "kat@example.com") => ((await (await call("/api/me", { headers: await asUser(email) })).json()) as any).has_scanned;
  it("is true for admins, and for a member once they make a batch, a station key or an upload key, or upload a scan", async () => {
    expect(await scanned("neil@example.com")).toBe(true);
    expect(await scanned()).toBe(false);
    const a = await newBatch("Box A", await asUser("neil@example.com")); // someone else's batch does not count
    expect(await scanned()).toBe(false);
    await makeKey();
    expect(await scanned()).toBe(true);
    await E.DB.exec("DELETE FROM station_keys");
    await E.DB.prepare("INSERT INTO upload_keys (id, token_hash, email, batch_id, label, created_at) VALUES ('k', 'h', 'kat@example.com', ?, 'x', 0)").bind(a).run();
    expect(await scanned()).toBe(true);
    await E.DB.exec("DELETE FROM upload_keys");
    await E.DB.prepare("INSERT INTO uploads (id, batch_id, name, ext, bytes, status, created_by, via, created_at, updated_at) VALUES ('u', ?, 'a.jpg', 'jpg', 1, 'received', 'kat@example.com', 'browser', 0, 0)").bind(a).run();
    expect(await scanned()).toBe(true);
    await E.DB.exec("DELETE FROM uploads");
    expect(await scanned()).toBe(false);
    await newBatch("Box B");
    expect(await scanned()).toBe(true);
  });
});
