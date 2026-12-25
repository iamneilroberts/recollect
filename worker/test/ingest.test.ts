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
  await E.DB.exec("DELETE FROM uploads; DELETE FROM faces; DELETE FROM assertions; DELETE FROM photo_colours; DELETE FROM photos; DELETE FROM users; DELETE FROM jobs; DELETE FROM batch_activations; DELETE FROM batches WHERE id != 'unsorted';");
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
async function makePhoto(batch: string, extra: Record<string, unknown> = {}, complete?: unknown) {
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
  expect(((await (await call(`/agent/photos/${id}/complete`, complete === undefined ? { method: "POST", headers: h } : json(h, complete))).json()) as any).status).toBe("ready");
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

describe("redoing the copies after a batch's kind changes", () => {
  it("queues the photos made as another kind, leaves a kept restoration alone, and shows progress until done", async () => {
    const b = await newBatch();
    const [p1, p2, kept] = [await makePhoto(b, { media: "print" }), await makePhoto(b, { media: "print" }), await makePhoto(b, { media: "print" })];
    await E.DB.prepare("UPDATE photos SET restoration_id = 'R1' WHERE id = ?").bind(kept).run();
    await call(`/api/batches/${b}`, json(await asUser(), { media: "negative" }, "PATCH"));
    expect(await get(`/api/batches/${b}/recopy`)).toEqual({ to_redo: 2, kept: 1, working: 0 });
    expect(await (await call(`/api/batches/${b}/recopy`, json(await asUser(), {}))).json()).toEqual({ to_redo: 0, kept: 1, working: 2 });
    await call(`/api/batches/${b}/recopy`, json(await asUser(), {})); // a second tap queues nothing more
    const queued = (await E.DB.prepare("SELECT payload FROM jobs WHERE kind = 'recopy'").all()).results.map((j: any) => JSON.parse(j.payload));
    expect(queued.map((q: any) => q.recopy_of).sort()).toEqual([p1, p2].sort());
    expect(queued[0]).toMatchObject({ batch_id: b, ext: "jpg", media: "negative" });
    // a kept restoration's copies cannot be replaced from the homelab
    const h = await asAgent();
    expect((await call(`/agent/photos/${kept}/web`, { method: "PUT", body: "x", headers: { ...h, "Content-Type": "image/webp", "Content-Length": "1" } })).status).toBe(409);
    // main colours follow the new copy (#31); none named (an older homelab) leaves none until the backfill; dhash stays
    const colour = (id: string, name: string) => E.DB.prepare("INSERT INTO photo_colours (photo_id, name, share) VALUES (?, ?, 1)").bind(id, name).run();
    const colours = async (id: string) => (await E.DB.prepare("SELECT name FROM photo_colours WHERE photo_id = ? ORDER BY name").bind(id).all()).results.map((r: any) => r.name);
    for (const id of [p1, p2, kept]) await colour(id, "brown");
    await E.DB.prepare("UPDATE photos SET dhash = 'abc'").run();
    const base = { media: "negative", enhance: { negative: "color" }, rotation: 90, print_w_in: 1.4, print_h_in: 0.9, back_score: null };
    const bad = ((await (await call("/agent/jobs/next", json(h, { kinds: ["recopy"] }))).json()) as any).job;
    expect((await call(`/agent/jobs/${bad.id}/result`, json(h, { claim_token: bad.claim_token, result: { ...base, colours: [{ name: "teal", share: 1 }] } }))).status).toBe(422);
    await E.DB.prepare("UPDATE jobs SET status = 'queued', claim_token = NULL, result = NULL, error = NULL WHERE id = ?").bind(bad.id).run();
    for (let i = 0; i < 2; i++) {
      const job = ((await (await call("/agent/jobs/next", json(h, { kinds: ["recopy"] }))).json()) as any).job;
      const result = job.payload.recopy_of === p1 ? { ...base, colours: [{ name: "blue", share: 0.7 }, { name: "red", share: 0.3 }] } : base;
      const r = await call(`/agent/jobs/${job.id}/result`, json(h, { claim_token: job.claim_token, result }));
      expect(r.status).toBe(200);
    }
    expect(await get(`/api/batches/${b}/recopy`)).toEqual({ to_redo: 0, kept: 1, working: 0 });
    expect(await E.DB.prepare("SELECT media, rotation, print_w_in FROM photos WHERE id = ?").bind(p1).first()).toEqual({ media: "negative", rotation: 90, print_w_in: 1.4 });
    expect([await colours(p1), await colours(p2), await colours(kept)]).toEqual([["blue", "red"], [], ["brown"]]);
    // a result that lands after someone kept a restoration leaves the kept copy's colours alone
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES ('01JOBKEPT0000000000000000A', 'recopy', 'queued', ?, 0, 0)")
      .bind(JSON.stringify({ recopy_of: kept, batch_id: b, ext: "jpg", media: "negative" })).run();
    const late = ((await (await call("/agent/jobs/next", json(h, { kinds: ["recopy"] }))).json()) as any).job;
    expect((await call(`/agent/jobs/${late.id}/result`, json(h, { claim_token: late.claim_token, result: { ...base, colours: [{ name: "green", share: 1 }] } }))).status).toBe(200);
    expect(await colours(kept)).toEqual(["brown"]);
    expect((await E.DB.prepare("SELECT DISTINCT dhash FROM photos").all()).results).toEqual([{ dhash: "abc" }]);
  });
});

describe("redoing the copies: the Z300 colour fix follows where the file came from, not the old copies", () => {
  it("scan loop and key uploads keep it; flatbed, imports and phone captures do not", async () => {
    const b = await newBatch({ media: "negative" }); // stage 0 stored scanner: false for these negatives
    const neg = { media: "negative", enhance: { scanner: false, negative: "color" } };
    const loop = await makePhoto(b, { ...neg, source_name: "scan-20261223-101500.png" });
    const flat = await makePhoto(b, { ...neg, source_name: "flatbed-20261223-101600-1.png" });
    const key = await makePhoto(b, { ...neg, source_name: "IMG_0001.jpg" });
    const phone = await makePhoto(b, { ...neg, source_name: "capture.jpg" });
    const up = (uid: string, pid: string, source: string | null, quad: string | null) => E.DB.prepare(
      `INSERT INTO uploads (id, batch_id, name, ext, bytes, status, via, created_by, created_at, updated_at, photo_id, source, quad)
       VALUES (?, ?, 'f.jpg', 'jpg', 1, 'ingested', 'key', 'member@example.com', 0, 0, ?, ?, ?)`).bind(uid, b, pid, source, quad).run();
    await up("01UPLOAD0000000000000000K1", key, null, null);
    await up("01UPLOAD0000000000000000P1", phone, "phone", "[0.1,0.1,0.9,0.1,0.9,0.9,0.1,0.9]");
    await call(`/api/batches/${b}`, json(await asUser(), { media: "print" }, "PATCH"));
    await call(`/api/batches/${b}/recopy`, json(await asUser(), {}));
    const by = Object.fromEntries((await E.DB.prepare("SELECT payload FROM jobs WHERE kind = 'recopy'").all()).results
      .map((j: any) => JSON.parse(j.payload)).map((p: any) => [p.recopy_of, p]));
    expect([by[loop].scanner, by[flat].scanner, by[key].scanner, by[phone].scanner]).toEqual([true, false, true, false]);
    expect(by[phone].quad).toEqual([0.1, 0.1, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9]);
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

  it("a told back pairs with the loop's front scan, past a phone upload; a missing front or one with a back asks instead", async () => {
    const b = await newBatch();
    const F1 = "scan-20261223-101500.png";
    const front = await makePhoto(b, { back_score: 0.02, source_name: F1 });
    const phone = await makePhoto(b, { source_name: "capture.jpg" });
    await E.DB.prepare(`INSERT INTO uploads (id, batch_id, name, ext, bytes, status, via, created_by, created_at, updated_at, photo_id, source)
      VALUES ('01UPLOAD0000000000000000P2', ?, 'capture.jpg', 'jpg', 1, 'ingested', 'browser', 'member@example.com', 0, 0, ?, 'phone')`).bind(b, phone).run();
    const back = await makePhoto(b, { back_score: 0.1, print_w_in: 3.5, print_h_in: 5, source_name: "scan-20261223-101510-back-of-20261223-101500.png" }, { back: true, front: F1 });
    expect(await E.DB.prepare("SELECT back_of, back_auto, back_score, enrich_status FROM photos WHERE id = ?").bind(back).first())
      .toEqual({ back_of: front, back_auto: 1, back_score: 1, enrich_status: null });
    // the front already has its back: asked, not read as a photo
    const again = await makePhoto(b, { source_name: "scan-20261223-101520-back-of-20261223-101500.png" }, { back: true, front: F1 });
    expect(await row(again)).toMatchObject({ back_of: null, back_suggest: front, enrich_status: null });
    // its front's file never became a photo (rejected): not paired with an older scan, asked instead
    const lone = await makePhoto(b, { source_name: "scan-20261223-101540-back-of-20261223-101530.png" }, { back: true, front: "scan-20261223-101530.png" });
    expect(await row(lone)).toMatchObject({ back_of: null, back_suggest: front, enrich_status: null });
    await call(`/api/photos/${back}`, json(await asUser(), { back_of: null }, "PATCH"));
    expect(await row(back)).toMatchObject({ back_of: null, back_auto: 0, enrich_status: "queued" });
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

describe("downloads never carry the camera's GPS (lane K review)", () => {
  const cat = (...p: ArrayLike<number>[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
  /** A JPEG whose Exif has Orientation 6 and a GPS IFD (GPSLatitudeRef "N"). Little-endian TIFF. */
  function jpegWithGps() {
    const t = new Uint8Array(56), dv = new DataView(t.buffer);
    t.set([0x49, 0x49, 0x2a, 0]); dv.setUint32(4, 8, true); dv.setUint16(8, 2, true);
    dv.setUint16(10, 0x0112, true); dv.setUint16(12, 3, true); dv.setUint32(14, 1, true); dv.setUint16(18, 6, true);
    dv.setUint16(22, 0x8825, true); dv.setUint16(24, 4, true); dv.setUint32(26, 1, true); dv.setUint32(30, 38, true);
    dv.setUint16(38, 1, true); dv.setUint16(40, 1, true); dv.setUint16(42, 2, true); dv.setUint32(44, 2, true); t.set([0x4e, 0], 48);
    const len = 2 + 6 + t.length;
    return cat([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 0xff], new TextEncoder().encode("Exif\0\0"), t, [0xff, 0xdb, 0, 4, 0, 0, 0xff, 0xd9]);
  }
  const has = (b: Uint8Array, seq: number[]) => b.some((_, i) => seq.every((v, j) => b[i + j] === v));

  async function stored(ext: string, original: Uint8Array, extra: Record<string, unknown>) {
    const b = await newBatch({ media: "digital" });
    const h = await asAgent();
    const { id } = (await (await call("/agent/photos", json(h, {
      sha256: await sha(original), ext, bytes: original.length, width: 10, height: 10, source_name: `x.${ext}`, batch_id: b, ...extra,
    }))).json()) as any;
    const web = new TextEncoder().encode("the web copy");
    for (const [kind, ct, body] of [["original", ({ heic: "image/heic", tif: "image/tiff" } as Record<string, string>)[ext] ?? "image/jpeg", original], ["web", "image/webp", web], ["thumb", "image/webp", web]] as const)
      await call(`/agent/photos/${id}/${kind}`, { method: "PUT", body, headers: { ...h, "Content-Type": ct, "Content-Length": String(body.length) } });
    await call(`/agent/photos/${id}/complete`, { method: "POST", headers: h });
    return id as string;
  }

  it("a JPEG download drops the GPS block and keeps the turn flag; the original in R2 is unchanged", async () => {
    const jpg = jpegWithGps();
    const id = await stored("jpg", jpg, { gps_lat: 41.5, gps_lon: -73.26 });
    const r = await call(`/img/original/${id}`, { headers: await asUser() });
    expect(r.status).toBe(200);
    const out = new Uint8Array(await r.arrayBuffer());
    expect(has(jpg, [0x25, 0x88])).toBe(true);
    expect(has(out, [0x25, 0x88]) || has(out, [0x88, 0x25])).toBe(false); // no GPS IFD pointer either byte order
    expect(has(out, [0x01, 0x12, 0x00, 0x03])).toBe(true); // Orientation kept
    expect(new TextDecoder().decode(out)).toContain("http://ns.adobe.com/xap/1.0/");
    expect(new Uint8Array(await (await E.BUCKET.get(`originals/${id}.jpg`)).arrayBuffer())).toEqual(jpg);
  });

  it("a HEIC with a position leaves as the web copy, never its own bytes", async () => {
    const heic = new TextEncoder().encode("....ftypheic raw camera file");
    const id = await stored("heic", heic, { gps_lat: 41.5, gps_lon: -73.26 });
    const r = await call(`/img/original/${id}`, { headers: await asUser() });
    expect(r.headers.get("Content-Type")).toBe("image/webp");
    expect(r.headers.get("X-Recollect-Copy")).toContain("position");
    expect(await r.text()).toBe("the web copy");
    const plain = await stored("heic", new TextEncoder().encode("....ftypheic no position"), {});
    expect(await (await call(`/img/original/${plain}`, { headers: await asUser() })).text()).toBe("....ftypheic no position");
  });

  it("prefers the full-pixel view copy (#7) where one exists", async () => {
    const id = await stored("tif", new TextEncoder().encode("II*\0 a tiff with a position"), { gps_lat: 1, gps_lon: 2 });
    await E.BUCKET.put(`view/${id}.jpg`, "the view copy");
    await E.DB.prepare("UPDATE photos SET view_copy = 1 WHERE id = ?").bind(id).run();
    const r = await call(`/img/original/${id}`, { headers: await asUser() });
    expect([r.headers.get("Content-Type"), await r.text()]).toEqual(["image/jpeg", "the view copy"]);
  });
});

it("moving a back marks both fronts as able to learn more", async () => {
  const b = await newBatch();
  const f1 = await makePhoto(b, { back_score: 0 });
  const back = await makePhoto(b, { back_score: 0.97 });
  const f2 = await makePhoto(b, { back_score: 0 });
  await E.DB.prepare("UPDATE photos SET enrich_status = 'done', enrich_stale = 0 WHERE id IN (?, ?)").bind(f1, f2).run();
  await call(`/api/photos/${back}`, json(await asUser(), { back_of: f2 }, "PATCH"));
  const st = (id: string) => E.DB.prepare("SELECT enrich_stale FROM photos WHERE id = ?").bind(id).first("enrich_stale");
  expect([await st(f1), await st(f2)]).toEqual([1, 1]);
});
