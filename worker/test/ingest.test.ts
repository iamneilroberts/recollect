// Lane K: what a batch holds (#5), digital photos' camera details (#6), back pairing (#4), import routes (#32).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";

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
  await E.DB.exec("DELETE FROM uploads; DELETE FROM faces; DELETE FROM assertions; DELETE FROM photos; DELETE FROM users; DELETE FROM jobs; DELETE FROM batch_activations; DELETE FROM batches WHERE id != 'unsorted';");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('kat@example.com', 'member', 0)").run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(good.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const asUser = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ email: "kat@example.com" }) });
const asAgent = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key" });
const json = (h: Record<string, string>, body: unknown, method = "POST") => ({ method, headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify(body) });
const sha = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
const get = async (path: string, h?: Record<string, string>) => (await call(path, { headers: h ?? (await asUser()) })).json() as Promise<any>;

async function newBatch(extra: Record<string, unknown> = {}) {
  return ((await (await call("/api/batches", json(await asUser(), { title: "Box", ...extra }))).json()) as any).id as string;
}

let n = 0;
/** What recollectd does for one file: make the photo, store its three files, complete. */
async function makePhoto(batch: string, extra: Record<string, unknown> = {}) {
  const bytes = new TextEncoder().encode(`photo ${++n}`);
  const h = await asAgent();
  const r = await call("/agent/photos", json(h, {
    sha256: await sha(bytes), ext: "jpg", bytes: bytes.length, width: 1200, height: 1800, dpi: 300, source_name: `IMG_${n}.jpg`,
    print_w_in: 4, print_h_in: 6, batch_id: batch, ...extra,
  }));
  expect(r.status).toBe(200);
  const { id } = (await r.json()) as any;
  for (const [kind, ct] of [["original", "image/jpeg"], ["web", "image/webp"], ["thumb", "image/webp"]])
    await call(`/agent/photos/${id}/${kind}`, { method: "PUT", body: bytes, headers: { ...h, "Content-Type": ct, "Content-Length": String(bytes.length) } });
  expect(((await (await call(`/agent/photos/${id}/complete`, { method: "POST", headers: h })).json()) as any).status).toBe("ready");
  return id as string;
}
const row = (id: string) => E.DB.prepare("SELECT back_of, back_suggest, back_auto, enrich_status FROM photos WHERE id = ?").bind(id).first();

describe("what a batch holds", () => {
  it("is set on the batch, checked, and handed to the homelab for scans and uploads", async () => {
    expect((await call("/api/batches", json(await asUser(), { title: "x", media: "video" }))).status).toBe(400);
    const b = await newBatch({ media: "negative" });
    expect((await get(`/api/batches/${b}`)).media).toBe("negative");
    await call(`/api/batches/${b}`, json(await asUser(), { media: "slide" }, "PATCH"));
    await E.DB.prepare("INSERT INTO batch_activations (batch_id, started_at) VALUES (?, 1000)").bind(b).run();
    const h = await asAgent();
    expect(await get("/agent/batches/active?at=2000", h)).toEqual({ batch_id: b, media: "slide" });
    expect(await get("/agent/batches/active?at=500", h)).toEqual({ batch_id: "unsorted", media: "print" });
    expect((await get("/agent/batches", h)).batches).toEqual([{ id: b, title: "Box", media: "slide" }]);
    expect(await get("/agent/check", h)).toEqual({ ok: true });
    await E.DB.prepare("INSERT INTO uploads (id, batch_id, name, ext, bytes, status, via, created_by, created_at, updated_at) VALUES ('01UPLOAD0000000000000000AA', ?, 'a.jpg', 'jpg', 1, 'received', 'browser', 'kat@example.com', 0, 0)").bind(b).run();
    expect((await get("/agent/uploads/01UPLOAD0000000000000000AA", h)).media).toBe("slide");
  });

  it("a document gets no face search", async () => {
    const b = await newBatch({ media: "document" });
    const doc = await makePhoto(b, { media: "document" });
    const photo = await makePhoto(b, { media: "print" });
    const faceJobs = (await E.DB.prepare("SELECT payload FROM jobs WHERE kind = 'faces'").all()).results.map((j: any) => JSON.parse(j.payload).photo_id);
    expect(faceJobs).toContain(photo);
    expect(faceJobs).not.toContain(doc);
  });
});

describe("digital photos (#6)", () => {
  it("records the camera details and shows the camera's date as a fact a person can still correct", async () => {
    const b = await newBatch({ media: "digital" });
    const id = await makePhoto(b, { media: "digital", dpi: null, print_w_in: null, print_h_in: null, taken_at: "2009-07-04T14:03:11", camera: "Canon PowerShot A80", gps_lat: 41.5, gps_lon: -73.26 });
    const d = await get(`/api/photos/${id}`);
    expect(d.photo).toMatchObject({ batch_id: b, media: "digital", taken_at: "2009-07-04T14:03:11", camera: "Canon PowerShot A80", gps_lat: 41.5, gps_lon: -73.26 });
    const date = d.assertions.filter((a: any) => a.field.startsWith("date_"));
    expect(date.map((a: any) => [a.field, a.value, a.source, a.locked])).toEqual([
      ["date_earliest", "2009-07-04", "rule", false], ["date_latest", "2009-07-04", "rule", false], ["date_precision", "day", "rule", false]]);
    expect(date[0].evidence[0]).toContain("camera clock");
    expect((await get(`/api/batches/${b}/photos`)).photos[0].date_label).toBe("2009");
  });

  it("a camera date inside the batch's range shows instead of the range", async () => {
    const b = await newBatch({ media: "digital" });
    const priors = { people: [], place: null, date_earliest: "2005-01-01", date_latest: "2012-12-31", event: null, evidence: { people: null, place: null, dates: "typed", event: null } };
    await call(`/api/batches/${b}`, json(await asUser(), { priors }, "PATCH"));
    const id = await makePhoto(b, { media: "digital", taken_at: "2009-07-04T14:03:11" });
    expect((await get(`/api/batches/${b}/photos`)).photos.find((p: any) => p.id === id).date_label).toBe("2009");
  });

  it("refuses bad camera details and unknown import batches", async () => {
    const h = await asAgent();
    const base = { sha256: "a".repeat(64), ext: "heic", bytes: 10, width: 10, height: 10, source_name: "x.heic" };
    for (const bad of [{ taken_at: "2009-13-01T00:00:00" }, { gps_lat: 41 }, { gps_lat: 91, gps_lon: 0 }, { back_score: 2 }, { media: "video" }])
      expect((await call("/agent/photos", json(h, { ...base, ...bad }))).status).toBe(400);
    expect((await call("/agent/photos", json(h, { ...base, batch_id: "01NOBATCH0000000000000000A" }))).status).toBe(400);
    expect((await call("/agent/photos", json(h, base))).status).toBe(200); // HEIC from the folder import is accepted
  });
});

describe("pairing backs (#4)", () => {
  it("pairs a confident back with the print before it, and a person can undo it", async () => {
    const b = await newBatch();
    const front = await makePhoto(b, { back_score: 0 });
    const back = await makePhoto(b, { back_score: 0.97, print_w_in: 4.05, print_h_in: 5.98 });
    expect(await row(back)).toMatchObject({ back_of: front, back_auto: 1, enrich_status: null });
    expect((await get(`/api/photos/${front}`)).back).toMatchObject({ id: back, back_auto: 1 });
    await call(`/api/photos/${back}`, json(await asUser(), { back_of: null }, "PATCH"));
    expect(await row(back)).toMatchObject({ back_of: null, back_auto: 0, enrich_status: "queued" });
  });

  it("pairs a back scanned just before its print", async () => {
    const b = await newBatch();
    const back = await makePhoto(b, { back_score: 0.99 });
    expect(await row(back)).toMatchObject({ back_of: null, enrich_status: "queued" });
    const front = await makePhoto(b, { back_score: 0.01, print_w_in: 6, print_h_in: 4 }); // fed in the other way round
    expect(await row(back)).toMatchObject({ back_of: front, back_auto: 1, enrich_status: null });
    expect((await row(front)).enrich_status).toBe("queued");
  });

  it("asks when less sure, and 'no' reads it as a photo", async () => {
    const b = await newBatch();
    const front = await makePhoto(b, { back_score: 0.1 });
    const back = await makePhoto(b, { back_score: 0.7 });
    expect(await row(back)).toMatchObject({ back_of: null, back_suggest: front, enrich_status: null });
    expect((await get(`/api/photos/${back}`)).suggested_front).toMatchObject({ id: front, seq: 1 });
    expect((await get(`/api/batches/${b}/photos`)).photos.find((p: any) => p.id === back).back_suggest).toBe(front);
    await call(`/api/photos/${back}`, json(await asUser(), { back_suggest: null }, "PATCH"));
    expect(await row(back)).toMatchObject({ back_suggest: null, enrich_status: "queued" });
  });

  it("'yes' pairs them", async () => {
    const b = await newBatch();
    const front = await makePhoto(b, { back_score: 0.1 });
    const back = await makePhoto(b, { back_score: 0.7 });
    await call(`/api/photos/${back}`, json(await asUser(), { back_of: front }, "PATCH"));
    expect(await row(back)).toMatchObject({ back_of: front, back_suggest: null, back_auto: 0 });
  });

  it("leaves different-sized prints, two blank scans, and a front that has its back alone", async () => {
    const b = await newBatch();
    await makePhoto(b, { back_score: 0 });
    const small = await makePhoto(b, { back_score: 0.97, print_w_in: 3.5, print_h_in: 5 });
    expect(await row(small)).toMatchObject({ back_of: null, back_suggest: null });
    const blank = await makePhoto(b, { back_score: 0.95, print_w_in: 3.5, print_h_in: 5 });
    expect(await row(blank)).toMatchObject({ back_of: null, back_suggest: null });

    const b2 = await newBatch();
    const front = await makePhoto(b2, { back_score: 0 });
    await makePhoto(b2, { back_score: 0.97 });
    const third = await makePhoto(b2, { back_score: 0.97 }); // the scan before it is a back already
    expect(await row(third)).toMatchObject({ back_of: null, back_suggest: null });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE back_of = ?").bind(front).first()).n).toBe(1);
  });
});
