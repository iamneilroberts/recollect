import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import migration from "../migrations/0003_m1.sql?raw";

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
  await E.DB.exec("DELETE FROM photos; DELETE FROM users; DELETE FROM assertions; DELETE FROM jobs; DELETE FROM batch_activations; DELETE FROM batches WHERE id != 'unsorted';");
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

// ---- M1: batches with context ----

const json = (h: Record<string, string>, body: unknown, method = "POST") =>
  ({ method, headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify(body) }) as RequestInit;
let n = 0;
/** Creates a photo (optionally with extra body fields) and optionally takes it all the way to ready. */
async function photo(extra: Record<string, unknown> = {}, ready = true) {
  const h = await asAgent();
  const orig = new TextEncoder().encode(`m1-photo-${++n}-${crypto.randomUUID()}`);
  const r = await call("/agent/photos", json(h, { sha256: await sha(orig), ext: "png", bytes: orig.length, width: 600, height: 400, dpi: 300, source_name: "m.png", ...extra }));
  const { id } = (await r.json()) as { id: string };
  if (ready) {
    await put(`/agent/photos/${id}/original`, orig, "image/png", h);
    await put(`/agent/photos/${id}/web`, WEB, "image/webp", h);
    await put(`/agent/photos/${id}/thumb`, THUMB, "image/webp", h);
    await call(`/agent/photos/${id}/complete`, { method: "POST", headers: h });
  }
  return id;
}
const row = (id: string) => E.DB.prepare("SELECT * FROM photos WHERE id = ?").bind(id).first();
async function newBatch(context = "", title = "Box 1") {
  const r = await call("/api/batches", json(await asUser(), { title, context, physical_source: "shoebox" }));
  return (await r.json()) as any;
}
const PRIORS = {
  people: [{ name: "me", relation: "self" }, { name: "my siblings", relation: "siblings of me" }],
  place: { name: "the house we lived in", city: "Thornton", state: "Arizona", country: "US" },
  date_earliest: "1972-01-01", date_latest: "1975-12-31", event: null,
  evidence: { people: "me and my siblings", place: "Thornton, Arizona", dates: "1972 to 1975", event: null },
};
async function claim() {
  const r = await call("/agent/jobs/next", json(await asAgent(), { kinds: ["parse_priors"] }));
  return ((await r.json()) as any).job as { id: string; payload: any; claim_token: string } | null;
}
const result = async (id: string, claim_token: string, res: unknown) =>
  call(`/agent/jobs/${id}/result`, json(await asAgent(), { claim_token, result: res }));
const assertionsOf = (id: string, source = "batch_context") =>
  E.DB.prepare("SELECT field, value, status, locked FROM assertions WHERE subject_id = ? AND source = ? ORDER BY id").bind(id, source).all().then((r: any) => r.results);

describe("M1 migration", () => {
  it("leaves photos that existed before in 'unsorted', numbered by ready_at, scanned_at = created_at", async () => {
    const mk = (id: string, ready: number) =>
      E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at) VALUES (?, ?, 'ready', 'png', 1, 1, 1, ?, ?)").bind(id, id, ready + 5, ready).run();
    await mk("B".repeat(26), 200);
    await mk("A".repeat(26), 100);
    const backfill = /UPDATE photos SET[\s\S]*?;/.exec(migration)![0];
    await E.DB.prepare(backfill).run();
    const a = await row("A".repeat(26));
    const b = await row("B".repeat(26));
    expect([a.batch_id, a.seq, a.scanned_at]).toEqual(["unsorted", 1, 105]);
    expect([b.batch_id, b.seq, b.scanned_at]).toEqual(["unsorted", 2, 205]);
  });
});

describe("M1 batches", () => {
  it("creating a batch with context queues a parse_priors job; without context it does not", async () => {
    const b = await newBatch("me and my siblings in 1972");
    expect(b.priors_status).toBe("parsing");
    const j = await claim();
    expect(j!.payload).toMatchObject({ batch_id: b.id, context: "me and my siblings in 1972", creator: "neil@example.com" });
    expect(j!.payload.context_hash).toBe(await sha(new TextEncoder().encode("me and my siblings in 1972")));
    expect((await newBatch("")).priors_status).toBe("none");
    expect(await claim()).toBeNull();
  });

  it("start opens an activation and stops the previous one; stop closes it; unsorted cannot start", async () => {
    const u = await asUser();
    const a = await newBatch("", "A");
    const b = await newBatch("", "B");
    await call(`/api/batches/${a.id}/start`, { method: "POST", headers: u });
    expect(((await (await call(`/api/batches/${a.id}`, { headers: u })).json()) as any).active).toBe(true);
    await call(`/api/batches/${b.id}/start`, { method: "POST", headers: u });
    const list = (await (await call("/api/batches", { headers: u })).json()) as any;
    expect(list.batches.filter((x: any) => x.active).map((x: any) => x.id)).toEqual([b.id]);
    expect(list.batches.at(-1).id).toBe("unsorted");
    await call(`/api/batches/${b.id}/stop`, { method: "POST", headers: u });
    expect(((await (await call("/api/batches", { headers: u })).json()) as any).batches.some((x: any) => x.active)).toBe(false);
    expect((await call("/api/batches/unsorted/start", { method: "POST", headers: u })).status).toBe(400);
  });

  it("photo scanned inside an activation lands in that batch with the next seq; outside goes to unsorted", async () => {
    const a = await newBatch("", "A");
    await E.DB.prepare("INSERT INTO batch_activations (batch_id, started_at, stopped_at) VALUES (?, 1000, 2000)").bind(a.id).run();
    const p1 = await photo({ scanned_at: 1500 }, false);
    const p2 = await photo({ scanned_at: 1999 }, false);
    const out = await photo({ scanned_at: 2000 }, false); // stopped_at is exclusive
    const before = await photo({ scanned_at: 999 }, false);
    expect([(await row(p1)).batch_id, (await row(p1)).seq]).toEqual([a.id, 1]);
    expect([(await row(p2)).batch_id, (await row(p2)).seq]).toEqual([a.id, 2]);
    expect((await row(out)).batch_id).toBe("unsorted");
    expect((await row(before)).batch_id).toBe("unsorted");
    expect((await row(before)).seq).toBe(2);
  });

  it("concurrent creates in one batch get distinct seqs", async () => {
    const ids = await Promise.all(Array.from({ length: 6 }, () => photo({}, false)));
    const seqs = (await Promise.all(ids.map(row))).map((r) => r.seq).sort((x, y) => x - y);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("rotation sent with the photo is stored as auto; invalid rotation -> 400", async () => {
    const id = await photo({ rotation: 90 }, false);
    expect([(await row(id)).rotation, (await row(id)).rotation_source]).toEqual([90, "auto"]);
    const r = await call("/agent/photos", json(await asAgent(), { sha256: "a".repeat(64), ext: "png", bytes: 1, width: 1, height: 1, source_name: "x", rotation: 45 }));
    expect(r.status).toBe(400);
  });
});

describe("M1 jobs", () => {
  it("claim, heartbeat, result: wrong claim_token -> 409 on all three", async () => {
    await newBatch("some context");
    const j = (await claim())!;
    const h = await asAgent();
    expect((await call(`/agent/jobs/${j.id}/heartbeat`, json(h, { claim_token: "nope" }))).status).toBe(409);
    expect((await call(`/agent/jobs/${j.id}/heartbeat`, json(h, { claim_token: j.claim_token }))).status).toBe(200);
    expect((await result(j.id, "nope", PRIORS)).status).toBe(409);
    expect((await call(`/agent/jobs/${j.id}/fail`, json(h, { claim_token: "nope", error: "x", retry: true }))).status).toBe(409);
    expect((await result(j.id, j.claim_token, PRIORS)).status).toBe(200);
    expect((await result(j.id, j.claim_token, PRIORS)).status).toBe(409); // already done
  });

  it("a running job whose heartbeat is stale is requeued and its old token stops working", async () => {
    await newBatch("some context");
    const j = (await claim())!;
    await E.DB.prepare("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").bind(Date.now() - 6 * 60 * 1000, j.id).run();
    const again = (await claim())!;
    expect(again.id).toBe(j.id);
    expect(again.claim_token).not.toBe(j.claim_token);
    expect((await E.DB.prepare("SELECT attempts FROM jobs WHERE id = ?").bind(j.id).first()).attempts).toBe(2);
    expect((await result(j.id, j.claim_token, PRIORS)).status).toBe(409);
  });

  it("result applies priors and writes batch_context assertions to photos already in the batch", async () => {
    const b = await newBatch("me and my siblings at the house we lived in from 1972 to 1975 in Thornton, Arizona");
    await E.DB.prepare("INSERT INTO batch_activations (batch_id, started_at) VALUES (?, 0)").bind(b.id).run();
    const p = await photo({ scanned_at: 5 });
    expect(await assertionsOf(p)).toEqual([]);
    const j = (await claim())!;
    const r = (await (await result(j.id, j.claim_token, PRIORS)).json()) as any;
    expect(r.applied).toBe(true);
    const got = await assertionsOf(p);
    expect(got.map((a: any) => a.field)).toEqual(["people", "place", "date_earliest", "date_latest"]); // null event: none
    expect(JSON.parse(got[2].value)).toBe("1972-01-01");
    expect((await (await call(`/api/batches/${b.id}`, { headers: await asUser() })).json() as any).priors_status).toBe("ready");
    // a photo that becomes ready later gets them too
    const later = await photo({ scanned_at: 6 });
    expect((await assertionsOf(later)).length).toBe(4);
  });

  it("result is ignored when the context changed or the priors were edited meanwhile", async () => {
    const u = await asUser();
    const b = await newBatch("old context");
    const j = (await claim())!;
    await call(`/api/batches/${b.id}`, json(u, { context: "new context" }, "PATCH"));
    expect(((await (await result(j.id, j.claim_token, PRIORS)).json()) as any).applied).toBe(false);
    expect((await (await call(`/api/batches/${b.id}`, { headers: u })).json() as any).priors).toBeNull();

    const j2 = (await claim())!; // the parse queued by the context edit
    await call(`/api/batches/${b.id}`, json(u, { priors: { ...PRIORS, event: "birthday" } }, "PATCH"));
    expect(((await (await result(j2.id, j2.claim_token, PRIORS)).json()) as any).applied).toBe(false);
    expect((await (await call(`/api/batches/${b.id}`, { headers: u })).json() as any).priors.event).toBe("birthday");
  });

  it("an invalid result fails the job and the batch, nothing is applied", async () => {
    const b = await newBatch("ctx");
    const j = (await claim())!;
    expect((await result(j.id, j.claim_token, { ...PRIORS, surprise: 1 })).status).toBe(422);
    expect((await (await call(`/api/batches/${b.id}`, { headers: await asUser() })).json() as any).priors_status).toBe("failed");
  });
});

describe("M1 priors edits", () => {
  it("PATCH priors supersedes the old batch_context assertions, keeps a locked one, marks edited", async () => {
    const u = await asUser();
    const b = await newBatch("ctx");
    await E.DB.prepare("INSERT INTO batch_activations (batch_id, started_at) VALUES (?, 0)").bind(b.id).run();
    const p = await photo({ scanned_at: 5 });
    const j = (await claim())!;
    await result(j.id, j.claim_token, PRIORS);
    await E.DB.prepare("UPDATE assertions SET locked = 1 WHERE subject_id = ? AND field = 'place'").bind(p).run();
    const r = await call(`/api/batches/${b.id}`, json(u, { priors: { ...PRIORS, date_earliest: "1980-01-01", date_latest: "1981-01-01" } }, "PATCH"));
    expect(((await r.json()) as any).priors_status).toBe("edited");
    const all = await assertionsOf(p);
    const live = all.filter((a: any) => a.status !== "superseded");
    expect(live.map((a: any) => a.field).sort()).toEqual(["date_earliest", "date_latest", "people", "place"]);
    const place = all.filter((a: any) => a.field === "place");
    expect(place.length).toBe(1); // the locked one stays, untouched, no duplicate
    expect(place[0]).toMatchObject({ locked: 1, status: "proposed" });
    expect(JSON.parse(live.find((a: any) => a.field === "date_earliest").value)).toBe("1980-01-01");
    expect(all.filter((a: any) => a.status === "superseded").map((a: any) => a.field).sort()).toEqual(["date_earliest", "date_latest", "people"]);
  });

  it("invalid priors are refused", async () => {
    const u = await asUser();
    const b = await newBatch();
    const bad: unknown[] = [
      { ...PRIORS, extra: 1 },
      { ...PRIORS, date_earliest: "1972-1-1" },
      { ...PRIORS, date_earliest: "1980-01-01", date_latest: "1970-01-01" },
      { ...PRIORS, people: Array.from({ length: 31 }, () => ({ name: "x", relation: null })) },
      { ...PRIORS, event: "x".repeat(201) },
      { ...PRIORS, people: [{ name: "me", extra: 1 }] },
    ];
    for (const p of bad) expect((await call(`/api/batches/${b.id}`, json(u, { priors: p }, "PATCH"))).status).toBe(400);
  });
});

describe("M1 photos", () => {
  it("gallery leaves out discarded photos and backs; PATCH discarded/back_of work", async () => {
    const u = await asUser();
    const front = await photo();
    const back = await photo();
    const gone = await photo();
    const patch = (id: string, body: unknown) => call(`/api/photos/${id}`, json(u, body, "PATCH"));
    expect((await patch(back, { back_of: front })).status).toBe(200);
    expect((await patch(gone, { discarded: true })).status).toBe(200);
    const list = (await (await call("/api/photos", { headers: u })).json()) as any;
    expect(list.photos.map((p: any) => p.id)).toEqual([front]);
    expect(Object.keys(list.photos[0])).toEqual(expect.arrayContaining(["rotation", "copies_v", "batch_id"]));
    const detail = (await (await call(`/api/photos/${front}`, { headers: u })).json()) as any;
    expect(detail.back.id).toBe(back);
  });

  it("PATCH rotation sets rotation_source user; bad rotation -> 400", async () => {
    const u = await asUser();
    const id = await photo({ rotation: 90 });
    expect((await call(`/api/photos/${id}`, json(u, { rotation: 180 }, "PATCH"))).status).toBe(200);
    expect([(await row(id)).rotation, (await row(id)).rotation_source]).toEqual([180, "user"]);
    expect((await call(`/api/photos/${id}`, json(u, { rotation: 45 }, "PATCH"))).status).toBe(400);
  });

  it("back_of rules: not itself, same batch, target not a back", async () => {
    const u = await asUser();
    const b = await newBatch("", "other");
    const [a, c2, d] = [await photo(), await photo(), await photo()];
    await E.DB.prepare("INSERT INTO batch_activations (batch_id, started_at, stopped_at) VALUES (?, 100, 200)").bind(b.id).run();
    const elsewhere = await photo({ scanned_at: 150 });
    const patch = (id: string, body: unknown) => call(`/api/photos/${id}`, json(u, body, "PATCH"));
    expect((await patch(a, { back_of: a })).status).toBe(400);
    expect((await patch(a, { back_of: elsewhere })).status).toBe(400); // different batch
    expect((await patch(c2, { back_of: a })).status).toBe(200);
    expect((await patch(d, { back_of: c2 })).status).toBe(400); // c2 is a back
    expect((await patch(c2, { back_of: null })).status).toBe(200);
    expect((await row(c2)).back_of).toBeNull();
  });

  it("re-made copy bumps copies_v; image cache headers follow ?v=", async () => {
    const h = await asAgent();
    const u = await asUser();
    const id = await photo();
    expect((await row(id)).copies_v).toBe(1);
    expect((await put(`/agent/photos/${id}/web`, WEB, "image/webp", h)).status).toBe(200);
    expect((await row(id)).copies_v).toBe(2);
    expect((await call(`/img/web/${id}?v=2`, { headers: u })).headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
    expect((await call(`/img/web/${id}`, { headers: u })).headers.get("Cache-Control")).toBe("private, no-cache");
    // the first upload of a not-yet-ready photo does not bump
    const fresh = await photo({}, false);
    await put(`/agent/photos/${fresh}/web`, WEB, "image/webp", h);
    expect((await row(fresh)).copies_v).toBe(1);
  });
});

describe("moving photos between batches", () => {
  const move = async (batch: string, photo_ids: unknown) => call(`/api/batches/${batch}/photos`, json(await asUser(), { photo_ids }));

  it("moves photos to the end of the target in scan order, takes its priors, keeps locked fields", async () => {
    const u = await asUser();
    const src = await newBatch("ctx");
    await E.DB.prepare("INSERT INTO batch_activations (batch_id, started_at, stopped_at) VALUES (?, 0, 100)").bind(src.id).run();
    const p1 = await photo({ scanned_at: 20 });
    const p2 = await photo({ scanned_at: 10 });
    const j = (await claim())!;
    await result(j.id, j.claim_token, PRIORS);
    await E.DB.prepare("UPDATE assertions SET locked = 1 WHERE subject_id = ? AND field = 'place'").bind(p1).run();
    const dst = await newBatch("", "Kat");
    await call(`/api/batches/${dst.id}`, json(u, { priors: { ...PRIORS, place: null, date_earliest: "1990-01-01", date_latest: "1991-01-01" } }, "PATCH"));
    await E.DB.prepare("INSERT INTO batch_activations (batch_id, started_at, stopped_at) VALUES (?, 200, 300)").bind(dst.id).run();
    const already = await photo({ scanned_at: 250 });
    expect((await row(already)).seq).toBe(1);

    const r = await move(dst.id, [p1, p2]);
    expect(await r.json()).toEqual({ moved: 2, batch_id: dst.id });
    expect([(await row(p2)).batch_id, (await row(p2)).seq]).toEqual([dst.id, 2]); // scanned first
    expect([(await row(p1)).batch_id, (await row(p1)).seq]).toEqual([dst.id, 3]);
    const live = (await assertionsOf(p1)).filter((a: any) => a.status !== "superseded");
    expect(live.map((a: any) => a.field).sort()).toEqual(["date_earliest", "date_latest", "people", "place"]);
    expect(live.find((a: any) => a.field === "place")).toMatchObject({ locked: 1 }); // the locked one, untouched
    expect(JSON.parse(live.find((a: any) => a.field === "date_earliest").value)).toBe("1990-01-01");
  });

  it("a back moves with its front and a front with its back; moving to a batch without priors drops them", async () => {
    const u = await asUser();
    const src = await newBatch("ctx");
    await E.DB.prepare("INSERT INTO batch_activations (batch_id, started_at, stopped_at) VALUES (?, 0, 100)").bind(src.id).run();
    const [f1, b1, f2, b2] = [await photo({ scanned_at: 1 }), await photo({ scanned_at: 2 }), await photo({ scanned_at: 3 }), await photo({ scanned_at: 4 })];
    const j = (await claim())!;
    await result(j.id, j.claim_token, PRIORS);
    await call(`/api/photos/${b1}`, json(u, { back_of: f1 }, "PATCH"));
    await call(`/api/photos/${b2}`, json(u, { back_of: f2 }, "PATCH"));
    expect(await (await move("unsorted", [f1, b2])).json()).toEqual({ moved: 4, batch_id: "unsorted" });
    for (const id of [f1, b1, f2, b2]) {
      expect((await row(id)).batch_id).toBe("unsorted");
      expect((await assertionsOf(id)).every((a: any) => a.status === "superseded")).toBe(true);
    }
  });

  it("photos already in the target are left alone; bad bodies and unknown ids are refused", async () => {
    const p = await photo();
    expect(await (await move("unsorted", [p])).json()).toEqual({ moved: 0, batch_id: "unsorted" });
    expect((await row(p)).seq).toBe(1);
    expect((await move("unsorted", [])).status).toBe(400);
    expect((await move("unsorted", ["nope"])).status).toBe(400);
    expect((await move("unsorted", ["0".repeat(26)])).status).toBe(400);
    expect((await move("0".repeat(26), [p])).status).toBe(404);
  });
});
