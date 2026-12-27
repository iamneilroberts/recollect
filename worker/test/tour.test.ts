// The quick start tour: whether it opens on its own, kept on the server (GET /api/me show_tour, POST /api/tour/*).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const KAT = "kat@example.com", SAL = "sal@example.com";

beforeAll(async () => {
  key = (await generateKeyPair("RS256", { extractable: true })) as CryptoKeyPair;
  const jwk: JWK = { ...(await exportJWK(key.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    return realFetch(input as any, init);
  });
});

beforeEach(async () => {
  await E.DB.exec("DELETE FROM users;");
  for (const email of [KAT, SAL]) await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'member', 0)").bind(email).run();
});

const jwt = (email: string) =>
  new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = async (path: string, email: string, method = "GET") =>
  app.fetch(new Request(`https://x.test${path}`, { method, headers: { "Cf-Access-Jwt-Assertion": await jwt(email) } }), E);
const showTour = async (email = KAT) => ((await (await call("/api/me", email)).json()) as any).show_tour;
const mark = (what: "shown" | "done", email = KAT) => call(`/api/tour/${what}`, email, "POST");

describe("quick start tour", () => {
  it("opens on its own for someone new, and still after it has opened once", async () => {
    expect(await showTour()).toBe(true);
    expect((await mark("shown")).status).toBe(200);
    expect(await showTour()).toBe(true);
  });

  it("stops for good after Done or Don't show again, for that person only", async () => {
    expect((await mark("done")).status).toBe(200);
    expect(await showTour()).toBe(false);
    expect(await showTour(SAL)).toBe(true);
  });

  it("opens on its own at most 3 times, then counts as done", async () => {
    await mark("shown");
    await mark("shown");
    expect(await showTour()).toBe(true);
    await mark("shown");
    expect(await showTour()).toBe(false);
    const row = await E.DB.prepare("SELECT tour_done_at, tour_shown FROM users WHERE email = ?").bind(KAT).first();
    expect(row.tour_shown).toBe(3);
    expect(row.tour_done_at).toBeGreaterThan(0);
  });

  it("is only for family members", async () => {
    expect((await mark("done", "stranger@example.com")).status).toBe(403);
    expect((await app.fetch(new Request("https://x.test/api/tour/done", { method: "POST" }), E)).status).toBe(401);
  });
});
