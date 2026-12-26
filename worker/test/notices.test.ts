// Home's notices (GET /api/home/notices, seen state) and bulk decisions on sharing requests (POST /api/requests/bulk).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const ELLA = "ella@example.com", KAT = "kat@example.com", SAL = "sal@example.com";
let kat: string, sal: string;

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

const person = async (name: string, pref: string | null = null) => {
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, egress_pref, created_by, created_at, updated_at) VALUES (?, ?, ?, 'x', 0, 0)").bind(id, name, pref).run();
  return id;
};

beforeEach(async () => {
  await E.DB.exec(
    "DELETE FROM questions; DELETE FROM feed_skips; DELETE FROM settings; DELETE FROM faces; DELETE FROM egress_overrides; DELETE FROM egress_requests; DELETE FROM audit_log; DELETE FROM photos; DELETE FROM users; DELETE FROM people;",
  );
  kat = await person("Kat");
  sal = await person("Sal");
  // linked accounts, so both default to 'ask'
  for (const [email, role, pid] of [[ELLA, "admin", null], [KAT, "member", kat], [SAL, "member", sal]])
    await E.DB.prepare("INSERT INTO users (email, role, created_at, person_id) VALUES (?, ?, 0, ?)").bind(email, role, pid).run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const as = async (email: string) => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const post = async (path: string, body: unknown, email: string) =>
  call(path, { method: "POST", headers: { ...(await as(email)), "Content-Type": "application/json" }, body: JSON.stringify(body) });
const get = async (path: string, email: string) => (await call(path, { headers: await as(email) })).json() as Promise<any>;

/** A ready photo with these people tagged (confirmed). */
async function photo(people: string[], o: { hidden?: boolean; sensitive?: boolean } = {}) {
  const id = newId();
  await E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, hidden_by, hidden_at, sensitive_by, sensitive_at) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 0, ?, ?, ?, ?)")
    .bind(id, id, o.hidden ? ELLA : null, o.hidden ? 1 : null, o.sensitive ? ELLA : null, o.sensitive ? 1 : null).run();
  for (const p of people)
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, 'confirmed', ?, 0, 0)")
      .bind(newId(), id, p).run();
  return id;
}
async function request(photoId: string, personId: string, at = 1000, by = ELLA) {
  const id = newId();
  await E.DB.prepare("INSERT INTO egress_requests (id, photo_id, person_id, purpose, status, requested_by, created_at) VALUES (?, ?, ?, 'download', 'pending', ?, ?)")
    .bind(id, photoId, personId, by, at).run();
  return id;
}
async function question(photoId: string, to: string, at = 1000) {
  const id = newId();
  await E.DB.prepare("INSERT INTO questions (id, photo_id, text, asked_by, ask_to, status, created_at) VALUES (?, ?, 'Who is this?', ?, ?, 'open', ?)").bind(id, photoId, SAL, to, at).run();
  return id;
}
const statusOf = async (id: string) => E.DB.prepare("SELECT status FROM egress_requests WHERE id = ?").bind(id).first("status");

describe("bulk request decisions", () => {
  it("applies only the caller's own requests and reports the rest as skipped", async () => {
    const both = await photo([kat, sal]), mine = await photo([kat]);
    const r1 = await request(both, kat), r2 = await request(both, sal), r3 = await request(mine, kat);
    const res = await post("/api/requests/bulk", { ids: [r1, r2, r3, "NOTANID"], decision: "approve" }, KAT);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ done: [r1, r3], skipped: [{ id: r2, error: "forbidden" }, { id: "NOTANID", error: "not found" }] });
    expect([await statusOf(r1), await statusOf(r2), await statusOf(r3)]).toEqual(["approved", "pending", "approved"]);
    // Kat's OK doesn't decide for Sal: the shared photo still waits on Sal
    expect((await get(`/api/photos/${both}/egress`, KAT)).state).toBe("pending");
    expect((await E.DB.prepare("SELECT action, target_id FROM audit_log ORDER BY id").all()).results).toEqual([
      { action: "request_decision", target_id: r1 }, { action: "request_decision", target_id: r3 },
    ]);
    // a decided request is not decided again
    expect(await (await post("/api/requests/bulk", { ids: [r1], decision: "deny" }, KAT)).json()).toEqual({ done: [], skipped: [{ id: r1, error: "already decided" }] });
  });

  it("decline keeps the photo in, and allow never overrides someone else's never", async () => {
    await E.DB.prepare("UPDATE people SET egress_pref = 'never' WHERE id = ?").bind(sal).run();
    const p = await photo([kat, sal]), q = await photo([kat]);
    const rp = await request(p, kat), rq = await request(q, kat);
    expect(((await (await post("/api/requests/bulk", { ids: [rp], decision: "approve" }, KAT)).json()) as any).done).toEqual([rp]);
    expect((await get(`/api/photos/${p}/egress`, KAT)).state).toBe("blocked");
    expect(((await (await post("/api/requests/bulk", { ids: [rq], decision: "deny" }, KAT)).json()) as any).done).toEqual([rq]);
    expect(await statusOf(rq)).toBe("denied");
    expect((await get(`/api/photos/${q}/egress`, KAT)).state).toBe("blocked");
  });

  it("won't approve for someone who has since chosen never, by either route", async () => {
    const p = await photo([sal]);
    const r = await request(p, sal);
    await E.DB.prepare("UPDATE people SET egress_pref = 'never' WHERE id = ?").bind(sal).run();
    const single = await post(`/api/requests/${r}`, { decision: "approve" }, SAL);
    expect(single.status).toBe(409);
    expect(await single.json()).toEqual({ error: "no longer waiting" });
    expect(await (await post("/api/requests/bulk", { ids: [r], decision: "approve" }, SAL)).json()).toEqual({ done: [], skipped: [{ id: r, error: "no longer waiting" }] });
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM egress_overrides").first("n")).toBe(0);
    expect(await statusOf(r)).toBe("pending");
    expect((await get(`/api/photos/${p}/egress`, SAL)).state).toBe("blocked");
  });

  it("rejects a bad or oversized batch", async () => {
    expect((await post("/api/requests/bulk", { ids: [], decision: "approve" }, KAT)).status).toBe(400);
    expect((await post("/api/requests/bulk", { ids: ["x"], decision: "maybe" }, KAT)).status).toBe(400);
    expect((await post("/api/requests/bulk", { ids: Array.from({ length: 51 }, (_, i) => `id${i}`), decision: "deny" }, KAT)).status).toBe(400);
  });
});

describe("home notices", () => {
  it("lists this person's requests and questions as new until seen; something newer is new again", async () => {
    const p = await photo([kat]), other = await photo([sal]);
    const r = await request(p, kat, 1000), qid = await question(p, KAT, 2000);
    await request(other, sal, 3000); // Sal's, not Kat's
    await question(other, SAL, 3000);
    let n = await get("/api/home/notices", KAT);
    expect(n.seen).toBe(0);
    expect(n.items.map((x: any) => [x.kind, x.id, x.new])).toEqual([["question", qid, true], ["request", r, true]]);
    expect(n.items[0]).toMatchObject({ from: "Sal", text: "Who is this?", photo: { id: p } });
    expect(n.items[1]).toMatchObject({ from: ELLA, purpose: "download", person: { id: kat, name: "Kat" } });

    expect((await post("/api/home/notices/seen", { at: 2000 }, KAT)).status).toBe(200);
    expect((await post("/api/home/notices/seen", { at: 500 }, KAT)).status).toBe(200); // never moves back
    n = await get("/api/home/notices", KAT);
    expect(n.seen).toBe(2000);
    expect(n.items.map((x: any) => x.new)).toEqual([false, false]);
    expect((await get("/api/home/notices", SAL)).seen).toBe(0); // per person

    const later = await request(await photo([kat]), kat, 2500);
    n = await get("/api/home/notices", KAT);
    expect(n.items.filter((x: any) => x.new).map((x: any) => x.id)).toEqual([later]);
  });

  it("leaves out hidden and sensitive photos and questions the person skipped", async () => {
    const hidden = await photo([kat], { hidden: true }), sensitive = await photo([kat], { sensitive: true }), ok = await photo([kat]);
    for (const h of [hidden, sensitive]) { await request(h, kat); await question(h, KAT); }
    const skipped = await question(ok, KAT);
    expect((await post("/api/feed/skip", { key: `q:${skipped}` }, KAT)).status).toBe(200);
    expect((await get("/api/home/notices", KAT)).items).toEqual([]);
  });

  it("shows an admin only the requests they decide as themselves or as steward", async () => {
    const r = await request(await photo([kat]), kat);
    expect((await get("/api/home/notices", ELLA)).items).toEqual([]);
    expect((await get("/api/requests", ELLA)).requests.map((x: any) => x.id)).toEqual([r]); // the family queue stays on the Requests page
    await E.DB.prepare("UPDATE people SET steward_email = ? WHERE id = ?").bind(ELLA, kat).run();
    expect((await get("/api/home/notices", ELLA)).items.map((x: any) => x.id)).toEqual([r]);
  });

  it("never records a seen time past now", async () => {
    const before = Date.now();
    expect((await post("/api/home/notices/seen", { at: before + 1e9 }, KAT)).status).toBe(200);
    const { seen } = await get("/api/home/notices", KAT);
    expect(seen).toBeGreaterThanOrEqual(before);
    expect(seen).toBeLessThanOrEqual(Date.now());
  });
});
