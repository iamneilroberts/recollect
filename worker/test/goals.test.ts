// Family goals on a batch (progress, done, thanks) and credits on a photo.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const NEIL = "neil@example.com", KAT = "kat@example.com", ELLA = "ella.r@example.com";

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
  await E.DB.exec(
    "DELETE FROM goals; DELETE FROM faces; DELETE FROM assertions; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM batches WHERE id != 'unsorted';",
  );
  await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES ('kat', 'Kat', 'x', 0, 0)").run();
  for (const [email, role, person] of [[NEIL, "admin", null], [KAT, "member", "kat"], [ELLA, "member", null]])
    await E.DB.prepare("INSERT INTO users (email, role, person_id, created_at) VALUES (?, ?, ?, 0)").bind(email, role, person).run();
  for (const id of ["b1", "b2"])
    await E.DB.prepare("INSERT INTO batches (id, title, context, created_by, created_at, updated_at) VALUES (?, ?, '', 'x', 0, 0)").bind(id, id === "b1" ? "Rollins side" : "Other").run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = async (path: string, init: RequestInit = {}, email = NEIL) =>
  app.fetch(new Request(`https://x.test${path}`, { ...init, headers: { "Cf-Access-Jwt-Assertion": await jwt({ email }), "Content-Type": "application/json", ...init.headers } }), E);
const send = (method: string, path: string, body: unknown, email = NEIL) => call(path, { method, body: JSON.stringify(body) }, email);
const get = async (path: string, email = NEIL) => (await call(path, {}, email)).json() as Promise<any>;

let seq = 0;
async function mkPhoto(batch = "b1", o: { discarded?: number; hidden?: boolean } = {}) {
  const id = newId();
  await E.DB.prepare(
    "INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, discarded, batch_id, seq, hidden_at, hidden_by) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 0, ?, ?, ?, ?, ?)",
  ).bind(id, id, o.discarded ?? 0, batch, ++seq, o.hidden ? 1 : null, o.hidden ? KAT : null).run();
  return id;
}
async function mkFace(photo: string, status = "unknown", by: string | null = null) {
  await E.DB.prepare(
    "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, confirmed_by, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, ?, 0, 0)",
  ).bind(newId(), photo, status, ["suggested", "auto", "confirmed"].includes(status) ? "kat" : null, by).run();
}
/** A fact on a photo: a person's (source user, locked, by `by`) or the AI's. */
const fact = (photo: string, field: string, value: unknown, by: string | null = null, source = by ? "user" : "claude") =>
  E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_by, created_at) VALUES ('photo', ?, ?, ?, ?, 'accepted', ?, ?, 0)")
    .bind(photo, field, JSON.stringify(value), source, by ? 1 : 0, by).run();
const date = async (photo: string, by: string | null = null) => { await fact(photo, "date_earliest", "1975-01-01", by); await fact(photo, "date_latest", "1975-12-31", by); };
const setGoal = async (kind: string, batch = "b1", email = NEIL) => (await send("POST", "/api/goals", { batch_id: batch, kind }, email)).json() as Promise<any>;

describe("goals", () => {
  it("a faces goal counts confirmed faces against every face not ignored, in that batch only, leaving hidden photos out", async () => {
    const a = await mkPhoto(), hidden = await mkPhoto("b1", { hidden: true }), gone = await mkPhoto("b1", { discarded: 1 }), other = await mkPhoto("b2");
    await mkFace(a, "confirmed", KAT); await mkFace(a, "suggested"); await mkFace(a, "auto"); await mkFace(a, "ignored");
    await mkFace(hidden, "confirmed", ELLA); await mkFace(hidden, "unknown");
    await mkFace(gone, "unknown"); await mkFace(other, "unknown");
    const g = await setGoal("faces");
    // the hidden photo's two faces (one confirmed by Ella) count for no one, and Ella is not thanked for it
    expect(g).toMatchObject({ kind: "faces", title: "Name everyone in Rollins side", done: 1, total: 3, auto: 1, done_at: null, thanks: null, created_by: "neil" });
    await E.DB.prepare("UPDATE faces SET status = 'confirmed', confirmed_by = ? WHERE status IN ('suggested','auto')").bind(KAT).run();
    expect((await get("/api/goals?batch_id=b1")).goals[0]).toMatchObject({ done: 3, total: 3, thanks: ["Kat"] });
  });

  it("a dates goal is marked done when every photo has a date, and thanks the members who dated them by name", async () => {
    const [a, b, c] = [await mkPhoto(), await mkPhoto(), await mkPhoto()];
    await date(a, KAT); await date(b, ELLA); await mkPhoto("b2");
    const g = await setGoal("dates");
    expect(g).toMatchObject({ done: 2, total: 3, done_at: null });
    await date(c); // the AI's date counts toward the goal, but the AI is not thanked
    const [done] = (await get("/api/goals?batch_id=b1")).goals;
    expect(done).toMatchObject({ id: g.id, done: 3, total: 3, thanks: ["ella.r", "Kat"] });
    expect(done.done_at).toBeGreaterThan(0);
    expect(JSON.stringify(done)).not.toContain("@");
  });

  it("allows one open goal of each kind per batch", async () => {
    await setGoal("places");
    expect((await send("POST", "/api/goals", { batch_id: "b1", kind: "places" }, KAT)).status).toBe(409);
    expect((await send("POST", "/api/goals", { batch_id: "b2", kind: "places" }, KAT)).status).toBe(200);
    expect((await send("POST", "/api/goals", { batch_id: "nope", kind: "places" })).status).toBe(404);
    expect((await send("POST", "/api/goals", { batch_id: "b1", kind: "captions" })).status).toBe(400);
  });

  it("will not set a goal the batch has already reached", async () => {
    await date(await mkPhoto(), KAT);
    const r = await send("POST", "/api/goals", { batch_id: "b1", kind: "dates" });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "Already done" });
    expect((await get("/api/goals")).goals).toEqual([]);
  });

  it("only the person who set a goal, or an admin, can remove it", async () => {
    const g = await setGoal("dates", "b1", KAT);
    expect((await send("DELETE", `/api/goals/${g.id}`, null, ELLA)).status).toBe(403);
    expect((await send("DELETE", `/api/goals/${g.id}`, null, KAT)).status).toBe(200);
    const h = await setGoal("dates", "b1", KAT);
    expect((await send("DELETE", `/api/goals/${h.id}`, null, NEIL)).status).toBe(200);
    expect((await get("/api/goals")).goals).toEqual([]);
  });

  it("Home's list shows open goals and goals done in the last week, not older ones", async () => {
    const p = await mkPhoto();
    const open = await setGoal("faces");
    await mkFace(p, "unknown");
    const fresh = await setGoal("dates");
    await date(p, KAT); // reached now: done on the next read
    const old = await setGoal("dates", "b2");
    await E.DB.prepare("UPDATE goals SET done_at = ? WHERE id = ?").bind(Date.now() - 30 * 86_400_000, old.id).run();
    const ids = (await get("/api/goals", KAT)).goals.map((g: any) => g.id);
    expect(ids).toEqual([open.id, fresh.id]);
  });
});

describe("credits", () => {
  it("credits the members who confirmed faces and set the date and place a photo shows, grouped by person", async () => {
    const p = await mkPhoto();
    await mkFace(p, "confirmed", KAT); await mkFace(p, "confirmed", ELLA); await mkFace(p, "suggested");
    await date(p, KAT);
    const r = await send("PATCH", `/api/photos/${p}/fields`, { field: "place", value: { name: "Lake Morton" } }, ELLA);
    expect(r.status).toBe(200);
    expect((await get(`/api/photos/${p}`)).credits).toEqual([{ name: "Kat", did: ["faces", "date"] }, { name: "ella.r", did: ["faces", "place"] }]);
  });

  it("credits the member who accepted the date or place the photo shows, on its ✓ or on Changes", async () => {
    const p = await mkPhoto();
    await date(p); // AI
    await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, pending, created_at) VALUES ('photo', ?, 'place', ?, 'claude', 'proposed', 0, 1, 0)")
      .bind(p, JSON.stringify({ name: "Lake Morton" })).run();
    const id = async (field: string) => ((await E.DB.prepare("SELECT id FROM assertions WHERE field = ?").bind(field).first()) as any).id;
    for (const field of ["date_earliest", "date_latest"])
      expect((await send("PATCH", `/api/photos/${p}/fields`, { field, accept: await id(field) }, KAT)).status).toBe(200);
    expect((await send("POST", "/api/changes", { assertion_ids: [await id("place")], action: "accept" }, ELLA)).status).toBe(200);
    expect((await get(`/api/photos/${p}`)).credits).toEqual([{ name: "Kat", did: ["date"] }, { name: "ella.r", did: ["place"] }]);
  });

  it("names the member on a value they typed or accepted, for its ✓ chip; an AI value no one accepted has none (#5)", async () => {
    const p = await mkPhoto();
    await date(p); // AI
    expect((await send("PATCH", `/api/photos/${p}/fields`, { field: "place", value: { name: "Lake Morton" } }, ELLA)).status).toBe(200);
    const { id } = (await E.DB.prepare("SELECT id FROM assertions WHERE field = 'date_latest'").first()) as any;
    expect((await send("PATCH", `/api/photos/${p}/fields`, { field: "date_latest", accept: id }, KAT)).status).toBe(200);
    const s = (await get(`/api/photos/${p}`)).shown;
    expect([s.place.by, s.date_latest.by, s.date_earliest.by]).toEqual(["ella.r", "Kat", null]);
  });

  it("a value a member typed stays theirs when someone else accepts it", async () => {
    const p = await mkPhoto();
    await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, evidence, status, locked, created_by, created_at) VALUES ('photo', ?, 'place', ?, 'user', '[]', 'proposed', 0, ?, 0)")
      .bind(p, JSON.stringify({ name: "Home" }), KAT).run(); // read from Kat's note, not yet confirmed
    const { id } = (await E.DB.prepare("SELECT id FROM assertions").first()) as any;
    expect((await send("PATCH", `/api/photos/${p}/fields`, { field: "place", accept: id }, ELLA)).status).toBe(200);
    expect((await get(`/api/photos/${p}`)).credits).toEqual([{ name: "Kat", did: ["place"] }]);
  });

  it("does not credit the AI, a batch's description, an AI value no one recorded accepting, or someone who is not a member", async () => {
    const p = await mkPhoto();
    await date(p); // AI
    await fact(p, "place", { name: "Home" }, null, "batch_context");
    await E.DB.prepare("UPDATE assertions SET locked = 1 WHERE field = 'date_earliest'").run(); // accepted before 0033: no one recorded
    await mkFace(p, "confirmed", "visitor@example.com");
    expect((await get(`/api/photos/${p}`)).credits).toEqual([]);
  });
});

describe("feed for one batch", () => {
  it("basics and faces cards can be limited to one batch; other kinds cannot", async () => {
    const a = await mkPhoto("b1"), b = await mkPhoto("b2");
    await mkFace(a); await mkFace(b);
    const batches = (cards: any[]) => [...new Set(cards.map((c: any) => c.batch?.id ?? c.photo.id))];
    expect(batches((await get("/api/feed?kind=basics&batch=b2")).cards)).toEqual(["b2"]);
    expect((await get("/api/feed?kind=faces&batch=b1")).cards.map((c: any) => c.photo.id)).toEqual([a]);
    expect((await call("/api/feed?kind=changes&batch=b1")).status).toBe(400);
  });
});
