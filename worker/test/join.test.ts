// Requests to join and invite links: the only routes open to someone signed in who is not a member.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { MAX_PENDING } from "../src/join";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const ELLA = "ella@example.com", KAT = "kat@example.com", BEA = "bea@example.com", OTTO = "otto@example.com";
const KAT_PERSON = "01JKATPERSON00000000000000", NELL_PERSON = "01JNELLPERSON0000000000000";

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
  await E.DB.exec("DELETE FROM join_requests; DELETE FROM invite_codes; DELETE FROM users; DELETE FROM people; DELETE FROM audit_log;");
  const now = Date.now();
  for (const [id, name] of [[KAT_PERSON, "Kat"], [NELL_PERSON, "Nell"]])
    await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").bind(id, name, ELLA, now, now).run();
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'admin', 0)").bind(ELLA).run();
  await E.DB.prepare("INSERT INTO users (email, role, person_id, created_at) VALUES (?, 'member', ?, 0)").bind(KAT, KAT_PERSON).run();
});

const jwt = (email: string) =>
  new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = async (email: string, path: string, method = "GET", body?: unknown) =>
  app.fetch(new Request(`https://recollect.test${path}`, {
    method, headers: { "Cf-Access-Jwt-Assertion": await jwt(email), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), E);
const ask = (email: string, body: Record<string, unknown> = {}) => call(email, "/api/join/request", "POST", { name: "Bea", relation: "Cousin", ...body });
const row = (email: string) => E.DB.prepare("SELECT * FROM join_requests WHERE email = ?").bind(email).first();
const inviteOf = async (email: string) => (await (await call(email, "/api/invite")).json()) as { code: string; url: string };

describe("not a member", () => {
  it("can ask to join and read the request, and nothing else", async () => {
    expect((await ask(BEA, { detail: "Kat's cousin from Ohio", message: "Hi!" })).status).toBe(200);
    const s = (await (await call(BEA, "/api/join/status")).json()) as any;
    expect(s).toMatchObject({ member: false, request: { name: "Bea", relation: "Cousin", detail: "Kat's cousin from Ohio", message: "Hi!", status: "pending" } });
    for (const [path, method] of [["/api/me", "GET"], ["/api/photos", "GET"], ["/api/people", "GET"], ["/api/invite", "GET"], ["/api/admin/join-requests", "GET"],
      [`/api/admin/join-requests/${encodeURIComponent(BEA)}/approve`, "POST"], ["/api/join/status/", "GET"], ["/api/join/request", "GET"], ["/api/join/status", "POST"]] as const) {
      const r = await call(BEA, path, method, method === "POST" ? {} : undefined);
      expect([path, r.status, ((await r.json()) as any).error]).toEqual([path, 403, "not_a_member"]);
    }
  });

  it("still needs a valid Access identity", async () => {
    const r = await app.fetch(new Request("https://recollect.test/api/join/status"), E);
    expect(r.status).toBe(401);
  });

  it("takes the email from the identity, not the body", async () => {
    await ask(BEA, { email: OTTO });
    expect(await row(BEA)).toMatchObject({ email: BEA, name: "Bea" });
    expect(await row(OTTO)).toBeNull();
  });

  it("keeps one request per email; asking again updates it", async () => {
    await ask(BEA);
    const first = await row(BEA);
    await ask(BEA, { name: "Bea R.", relation: "Friend" });
    const { results } = await E.DB.prepare("SELECT * FROM join_requests").all();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ name: "Bea R.", relation: "Friend", status: "pending", created_at: first.created_at });
  });

  it("caps every field and checks the relation", async () => {
    for (const b of [{ name: "" }, { name: "x".repeat(81) }, { relation: "Pal" }, { detail: "x".repeat(121) }, { message: "x".repeat(1001) }, { name: 5 }, { ref: 7 }])
      expect((await ask(BEA, b)).status).toBe(400);
    expect((await ask(BEA, { name: "x".repeat(80), detail: "x".repeat(120), message: "x".repeat(1000) })).status).toBe(200);
  });

  it("stops new requests while too many wait, but lets one waiting be updated", async () => {
    const now = Date.now();
    for (let i = 0; i < MAX_PENDING - 1; i++)
      await E.DB.prepare("INSERT INTO join_requests (email, name, relation, created_at, updated_at) VALUES (?, 'x', 'Other', ?, ?)").bind(`p${i}@example.com`, now, now).run();
    expect((await ask(BEA)).status).toBe(200);
    expect((await ask(OTTO)).status).toBe(429);
    expect((await ask(BEA, { name: "Bea again" })).status).toBe(200);
  });

  it("a member asking is turned away, and status says they are a member", async () => {
    expect((await ask(KAT)).status).toBe(409);
    expect(await (await call(KAT, "/api/join/status")).json()).toEqual({ member: true, request: null });
  });
});

describe("admins decide", () => {
  it("approve adds a member through the same path as Add someone, linked to a person", async () => {
    await ask(BEA);
    expect((await call(KAT, `/api/admin/join-requests/${encodeURIComponent(BEA)}/approve`, "POST", {})).status).toBe(403);
    expect(await E.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(BEA).first()).toBeNull();
    const r = await call(ELLA, `/api/admin/join-requests/${encodeURIComponent(BEA)}/approve`, "POST", { person_id: NELL_PERSON });
    expect(r.status).toBe(200);
    expect(await E.DB.prepare("SELECT role, person_id FROM users WHERE email = ?").bind(BEA).first()).toEqual({ role: "member", person_id: NELL_PERSON });
    expect(await row(BEA)).toMatchObject({ status: "approved", decided_by: ELLA });
    expect(await E.DB.prepare("SELECT actor FROM audit_log WHERE action = 'user_add' AND target_id = ?").bind(BEA).first()).toEqual({ actor: ELLA });
    expect((await call(BEA, "/api/me")).status).toBe(200);
    expect(((await (await call(ELLA, "/api/admin/join-requests")).json()) as any).requests).toEqual([]);
  });

  it("approve with a person already linked is refused and leaves the request waiting", async () => {
    await ask(BEA);
    const r = await call(ELLA, `/api/admin/join-requests/${encodeURIComponent(BEA)}/approve`, "POST", { person_id: KAT_PERSON });
    expect(r.status).toBe(409);
    expect(await row(BEA)).toMatchObject({ status: "pending" });
    expect(await E.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(BEA).first()).toBeNull();
  });

  it("decline: the asker sees it, can't ask again, and isn't told who declined", async () => {
    await ask(BEA);
    expect((await call(KAT, `/api/admin/join-requests/${encodeURIComponent(BEA)}/decline`, "POST", {})).status).toBe(403);
    expect((await call(ELLA, `/api/admin/join-requests/${encodeURIComponent(BEA)}/decline`, "POST", {})).status).toBe(200);
    const s = (await (await call(BEA, "/api/join/status")).json()) as any;
    expect(s.request.status).toBe("declined");
    expect(JSON.stringify(s)).not.toContain(ELLA);
    expect((await ask(BEA)).status).toBe(409);
    expect(await E.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(BEA).first()).toBeNull();
  });

  it("the list is admins only", async () => {
    expect((await call(KAT, "/api/admin/join-requests")).status).toBe(403);
  });
});

describe("invite links", () => {
  it("each member's code is stable, unguessable, and has no email in it", async () => {
    const a = await inviteOf(KAT), b = await inviteOf(KAT), c = await inviteOf(ELLA);
    expect(a.code).toBe(b.code);
    expect(a.code).not.toBe(c.code);
    expect(a.code).toMatch(/^[A-Za-z0-9_-]{10,}$/);
    expect(a.url).toBe(`https://recollect.test/join?ref=${a.code}`);
    expect(a.url).not.toMatch(/kat|example/i);
  });

  it("the ref names the inviter to an outsider and is kept with the request; an unknown ref is ignored", async () => {
    const { code } = await inviteOf(KAT);
    expect(await (await call(BEA, `/api/join/ref/${code}`)).json()).toEqual({ known: true, name: "Kat" });
    expect(await (await call(BEA, "/api/join/ref/NoSuchCode123")).json()).toEqual({ known: false, name: null });
    await ask(BEA, { ref: code });
    expect((await row(BEA)).invited_by).toBe(KAT);
    await ask(OTTO, { ref: "NoSuchCode123" });
    expect((await row(OTTO)).invited_by).toBeNull();
    const list = ((await (await call(ELLA, "/api/admin/join-requests")).json()) as any).requests;
    expect(list.find((r: any) => r.email === BEA)).toMatchObject({ inviter_name: "Kat", invited_by: KAT });
  });

  it("removing a member removes their invite code", async () => {
    const { code } = await inviteOf(KAT);
    expect((await call(ELLA, `/api/admin/users/${encodeURIComponent(KAT)}`, "DELETE")).status).toBe(200);
    expect(await E.DB.prepare("SELECT 1 FROM invite_codes WHERE code = ?").bind(code).first()).toBeNull();
    expect(await (await call(BEA, `/api/join/ref/${code}`)).json()).toEqual({ known: false, name: null });
  });
});
