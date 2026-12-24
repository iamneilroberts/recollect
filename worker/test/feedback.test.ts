// In-app feedback: members send, admins file to GitHub (mocked) or dismiss.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const NEIL = "neil@example.com", KAT = "kat@example.com";
let github: ((init: RequestInit) => Response) | null = null;
let sent: { url: string; init: RequestInit }[] = [];

beforeAll(async () => {
  key = (await generateKeyPair("RS256", { extractable: true })) as CryptoKeyPair;
  const jwk: JWK = { ...(await exportJWK(key.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    if (url.startsWith("https://api.github.com/")) { sent.push({ url, init: init! }); return github!(init!); }
    return realFetch(input as any, init);
  });
});

beforeEach(async () => {
  github = null;
  sent = [];
  delete E.GITHUB_TOKEN;
  await E.DB.exec("DELETE FROM feedback; DELETE FROM users; DELETE FROM audit_log;");
  for (const [email, role] of [[NEIL, "admin"], [KAT, "member"]])
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, ?, 0)").bind(email, role).run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const post = async (path: string, body: unknown, email = NEIL) =>
  call(path, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": await jwt({ email }), "Content-Type": "application/json" }, body: JSON.stringify(body) });
const list = async (email = NEIL) => call("/api/admin/feedback", { headers: { "Cf-Access-Jwt-Assertion": await jwt({ email }) } });
const send = async () => ((await (await post("/api/feedback", { kind: "bug", body: "The date box is stuck", page: "#/photo/abc" }, KAT)).json()) as any).id as string;
const row = (id: string) => E.DB.prepare("SELECT * FROM feedback WHERE id = ?").bind(id).first();

describe("feedback", () => {
  it("a member sends a report; the page is kept only when it is an app hash", async () => {
    const id = await send();
    expect(await row(id)).toMatchObject({ kind: "bug", body: "The date box is stuck", page: "#/photo/abc", author_email: KAT, status: "new" });
    const r = await post("/api/feedback", { kind: "idea", body: "More albums", page: "javascript:alert(1)" }, KAT);
    expect((await row(((await r.json()) as any).id)).page).toBeNull();
  });

  it("rejects bad input with 400", async () => {
    for (const b of [{ kind: "rant", body: "x" }, { kind: "bug", body: "  " }, { kind: "idea", body: "x".repeat(4001) }, { kind: "bug" }])
      expect((await post("/api/feedback", b, KAT)).status).toBe(400);
  });

  it("admin routes are 403 for members", async () => {
    const id = await send();
    expect((await list(KAT)).status).toBe(403);
    expect((await post(`/api/admin/feedback/${id}/file`, { title: "t", body: "b" }, KAT)).status).toBe(403);
    expect((await post(`/api/admin/feedback/${id}/dismiss`, {}, KAT)).status).toBe(403);
  });

  it("filing without a GitHub token is 503 and leaves the report new", async () => {
    const id = await send();
    const r = await post(`/api/admin/feedback/${id}/file`, { title: "Date box stuck", body: "It is stuck" });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "github_not_configured" });
    expect((await row(id)).status).toBe("new");
    expect(sent).toHaveLength(0);
  });

  it("files the admin's words as a GitHub issue, without the author's email or page", async () => {
    E.GITHUB_TOKEN = "tok";
    github = () => Response.json({ html_url: "https://github.com/iamneilroberts/recollect/issues/7" }, { status: 201 });
    const id = await send();
    const r = await post(`/api/admin/feedback/${id}/file`, { title: "Date box stuck", body: "The date box does not open." });
    expect(await r.json()).toEqual({ issue_url: "https://github.com/iamneilroberts/recollect/issues/7" });
    expect(sent[0].url).toBe("https://api.github.com/repos/iamneilroberts/recollect/issues");
    expect((sent[0].init.headers as any).Authorization).toBe("Bearer tok");
    const gh = JSON.parse(sent[0].init.body as string);
    expect(gh).toEqual({ title: "Date box stuck", body: "The date box does not open.\n\n_Filed from the in-app feedback form._", labels: ["feedback", "bug"] });
    expect(sent[0].init.body).not.toContain(KAT);
    expect(sent[0].init.body).not.toContain("#/photo");
    expect(await row(id)).toMatchObject({ status: "filed", issue_url: "https://github.com/iamneilroberts/recollect/issues/7", handled_by: NEIL });
    expect(await E.DB.prepare("SELECT action FROM audit_log WHERE target_id = ?").bind(id).first()).toEqual({ action: "feedback_file" });
    // filed once: a second try finds no new report
    expect((await post(`/api/admin/feedback/${id}/file`, { title: "again", body: "again" })).status).toBe(404);
  });

  it("a GitHub error is 502 and the report stays new", async () => {
    E.GITHUB_TOKEN = "tok";
    github = () => new Response("nope", { status: 401 });
    const id = await send();
    const r = await post(`/api/admin/feedback/${id}/file`, { title: "t", body: "b" });
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ status: 401 });
    expect((await row(id)).status).toBe("new");
  });

  it("dismiss marks it handled; the list puts new ones first", async () => {
    const a = await send(), b = await send();
    expect((await post(`/api/admin/feedback/${a}/dismiss`, {})).status).toBe(200);
    expect(await row(a)).toMatchObject({ status: "dismissed", handled_by: NEIL });
    const j: any = await (await list()).json();
    expect(j.feedback.map((f: any) => [f.id, f.status])).toEqual([[b, "new"], [a, "dismissed"]]);
    expect(j.github).toBe(false);
  });
});
