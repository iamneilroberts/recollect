import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";

const TEAM = "https://test.cloudflareaccess.com";
const AUD = "test-aud";
const E = env as any;
let good: CryptoKeyPair;
let other: CryptoKeyPair;

beforeAll(async () => {
  good = (await generateKeyPair("RS256", { extractable: true })) as CryptoKeyPair;
  other = (await generateKeyPair("RS256", { extractable: true })) as CryptoKeyPair;
  const jwk: JWK = { ...(await exportJWK(good.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    return realFetch(input as any, init);
  });
});

beforeEach(async () => {
  await E.DB.exec("DELETE FROM photos; DELETE FROM users;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('neil@example.com', 'admin', 0)").run();
});

async function jwt(claims: Record<string, unknown>, opts: { key?: CryptoKey; aud?: string; exp?: number | string } = {}) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(TEAM)
    .setAudience(opts.aud ?? AUD)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "5m")
    .sign(opts.key ?? good.privateKey);
}

const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const asUser = async (email = "neil@example.com") => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const asAgent = async (h: Record<string, string> = {}) => ({
  "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }),
  Authorization: "Bearer test-agent-key",
  ...h,
});

async function sha(b: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const put = (path: string, body: Uint8Array, type: string, h: Record<string, string>) =>
  call(path, { method: "PUT", body, headers: { ...h, "Content-Type": type, "Content-Length": String(body.length) } });

async function createPhoto(orig: Uint8Array, h: Record<string, string>) {
  const r = await call("/agent/photos", {
    method: "POST",
    headers: { ...h, "Content-Type": "application/json" },
    body: JSON.stringify({ sha256: await sha(orig), ext: "png", bytes: orig.length, width: 600, height: 400, dpi: 300, source_name: "a.png", print_w_in: 2, print_h_in: 1.333 }),
  });
  return { http: r.status, ...((await r.json()) as { id: string; status: string }) };
}

const ORIG = new TextEncoder().encode("original-bytes-1");
const WEB = new TextEncoder().encode("web-bytes");
const THUMB = new TextEncoder().encode("thumb-bytes");

describe("user auth", () => {
  it("no JWT -> 401 on /api/photos and /img/thumb", async () => {
    expect((await call("/api/photos")).status).toBe(401);
    expect((await call("/img/thumb/01ARZ3NDEKTSV4RRFFQ69G5FAV")).status).toBe(401);
  });
  it("bad signature -> 401", async () => {
    const t = await jwt({ email: "neil@example.com" }, { key: other.privateKey });
    expect((await call("/api/photos", { headers: { "Cf-Access-Jwt-Assertion": t } })).status).toBe(401);
  });
  it("wrong aud -> 401", async () => {
    const t = await jwt({ email: "neil@example.com" }, { aud: "other" });
    expect((await call("/api/photos", { headers: { "Cf-Access-Jwt-Assertion": t } })).status).toBe(401);
  });
  it("expired -> 401", async () => {
    const t = await jwt({ email: "neil@example.com" }, { exp: Math.floor(Date.now() / 1000) - 120 });
    expect((await call("/api/photos", { headers: { "Cf-Access-Jwt-Assertion": t } })).status).toBe(401);
  });
  it("valid JWT, email not in users -> 403", async () => {
    expect((await call("/api/photos", { headers: await asUser("stranger@example.com") })).status).toBe(403);
  });
  it("allow-listed email (case-insensitive) -> 200 and /api/me", async () => {
    expect((await call("/api/photos", { headers: await asUser() })).status).toBe(200);
    const me = await (await call("/api/me", { headers: await asUser("Neil@Example.com") })).json();
    expect(me).toEqual({ email: "neil@example.com", role: "admin" });
  });
});

describe("agent auth", () => {
  const body = { method: "POST", body: "{}", headers: {} as Record<string, string> };
  it("missing bearer key -> 401", async () => {
    const h = await asAgent();
    delete (h as any).Authorization;
    expect((await call("/agent/photos", { ...body, headers: h })).status).toBe(401);
  });
  it("wrong bearer key -> 401", async () => {
    expect((await call("/agent/photos", { ...body, headers: await asAgent({ Authorization: "Bearer nope" }) })).status).toBe(401);
  });
  it("JWT with wrong common_name -> 401", async () => {
    const h = await asAgent({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "someone-else" }) });
    expect((await call("/agent/photos", { ...body, headers: h })).status).toBe(401);
  });
  it("user JWT (no common_name) cannot use /agent -> 401", async () => {
    const h = await asAgent({ ...(await asUser()) });
    expect((await call("/agent/photos", { ...body, headers: h })).status).toBe(401);
  });
});

describe("upload flow", () => {
  it("happy path: create, PUT x3, complete, listed, thumb streams bytes", async () => {
    const h = await asAgent();
    const c = await createPhoto(ORIG, h);
    expect(c.http).toBe(200);
    expect(c.id).toMatch(/^[0-9A-Z]{26}$/);
    expect((await put(`/agent/photos/${c.id}/original`, ORIG, "image/png", h)).status).toBe(200);
    expect((await put(`/agent/photos/${c.id}/web`, WEB, "image/webp", h)).status).toBe(200);
    expect((await put(`/agent/photos/${c.id}/thumb`, THUMB, "image/webp", h)).status).toBe(200);
    // not listed or served until ready
    const u = await asUser();
    expect((await call(`/img/thumb/${c.id}`, { headers: u })).status).toBe(404);
    const done = await call(`/agent/photos/${c.id}/complete`, { method: "POST", headers: h });
    expect(await done.json()).toEqual({ id: c.id, status: "ready", sha256: await sha(ORIG) });
    const list = (await (await call("/api/photos", { headers: u })).json()) as any;
    expect(list.photos.map((p: any) => p.id)).toEqual([c.id]);
    expect(list.photos[0].print_w_in).toBe(2);
    const img = await call(`/img/thumb/${c.id}`, { headers: u });
    expect(img.headers.get("Content-Type")).toBe("image/webp");
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(THUMB);
  });

  it("sha256 mismatch on original PUT is rejected", async () => {
    const h = await asAgent();
    const c = await createPhoto(ORIG, h);
    const tampered = new TextEncoder().encode("original-bytes-X"); // same length, different bytes
    expect((await put(`/agent/photos/${c.id}/original`, tampered, "image/png", h)).status).toBe(422);
    expect(await E.BUCKET.head(`originals/${c.id}.png`)).toBeNull();
  });

  it("PUT original after ready -> 409", async () => {
    const h = await asAgent();
    const c = await createPhoto(ORIG, h);
    await put(`/agent/photos/${c.id}/original`, ORIG, "image/png", h);
    await put(`/agent/photos/${c.id}/web`, WEB, "image/webp", h);
    await put(`/agent/photos/${c.id}/thumb`, THUMB, "image/webp", h);
    await call(`/agent/photos/${c.id}/complete`, { method: "POST", headers: h });
    expect((await put(`/agent/photos/${c.id}/original`, ORIG, "image/png", h)).status).toBe(409);
  });

  it("complete with a missing object -> 409", async () => {
    const h = await asAgent();
    const c = await createPhoto(ORIG, h);
    await put(`/agent/photos/${c.id}/original`, ORIG, "image/png", h);
    const r = await call(`/agent/photos/${c.id}/complete`, { method: "POST", headers: h });
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).error).toContain("web");
  });

  it("same sha256 twice returns the same id", async () => {
    const h = await asAgent();
    const a = await createPhoto(ORIG, h);
    const b = await createPhoto(ORIG, h);
    expect(b.id).toBe(a.id);
  });
});

describe("enhancement settings (slice ME)", () => {
  const body = async (orig: Uint8Array, enhance: unknown) =>
    JSON.stringify({ sha256: await sha(orig), ext: "png", bytes: orig.length, width: 600, height: 400, dpi: 300, source_name: "e.png", enhance });
  it("stores the settings sent with the photo", async () => {
    const h = await asAgent();
    const orig = new TextEncoder().encode("enhance-1");
    const r = await call("/agent/photos", { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: await body(orig, { v: 1, gamma: 0.55 }) });
    const { id } = (await r.json()) as { id: string };
    const row = await E.DB.prepare("SELECT enhance FROM photos WHERE id = ?").bind(id).first();
    expect(JSON.parse(row.enhance)).toEqual({ v: 1, gamma: 0.55 });
  });
  it("refuses settings that are not a small object", async () => {
    const h = await asAgent();
    for (const bad of ["v1", [1], { x: "y".repeat(3000) }]) {
      const r = await call("/agent/photos", { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: await body(new TextEncoder().encode(`bad-${String(bad).length}`), bad) });
      expect(r.status).toBe(400);
    }
  });
});
