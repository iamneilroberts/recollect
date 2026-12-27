import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import migration from "../migrations/0003_m1.sql?raw";
import migration4 from "../migrations/0004_m2.sql?raw";
import migration8 from "../migrations/0008_enrich.sql?raw";
import migration10 from "../migrations/0010_m5.sql?raw";
import { validateEnrichResult } from "../src/enrich";
import { validateProposals } from "../src/remember";
import { sha256Hex as sha256Text } from "../src/priors";
import { IP_RATE_LIMIT, RATE_LIMIT } from "../src/sharepage";
import { newId } from "../src/ulid";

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
  await E.DB.exec("DELETE FROM face_rejections; DELETE FROM faces; DELETE FROM album_photos; DELETE FROM albums; DELETE FROM shares; DELETE FROM egress_overrides; DELETE FROM egress_requests; DELETE FROM audit_log; DELETE FROM share_hits; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM assertions; DELETE FROM jobs; DELETE FROM batch_activations; DELETE FROM batches WHERE id != 'unsorted'; DELETE FROM places; DELETE FROM events; DELETE FROM notes; DELETE FROM note_photos;");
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
    const r = await call("/api/photos", { headers: await asUser("stranger@example.com") });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "not_a_member", email: "stranger@example.com" });
    expect((await call("/img/thumb/x", { headers: await asUser("stranger@example.com") })).status).toBe(403);
  });
  it("allow-listed email (case-insensitive) -> 200 and /api/me", async () => {
    expect((await call("/api/photos", { headers: await asUser() })).status).toBe(200);
    const me = await (await call("/api/me", { headers: await asUser("Neil@Example.com") })).json();
    expect(me).toEqual({ email: "neil@example.com", role: "admin", has_scanned: true, show_tour: true });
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

// ---- M2: people and faces ----

type FaceOpts = { x?: number; y?: number; w?: number; h?: number; status?: string; person_id?: string | null; match_score?: number | null };
async function mkFace(photoId: string, o: FaceOpts = {}) {
  const id = newId();
  const status = o.status ?? "unknown";
  await E.DB.prepare(
    `INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, match_score, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0.9, ?, ?, ?, 0, 0)`,
  ).bind(id, photoId, o.x ?? 0.1, o.y ?? 0.1, o.w ?? 0.2, o.h ?? 0.2, status, o.person_id ?? null, o.match_score ?? null).run();
  await E.DB.prepare(
    `UPDATE photos SET faces_total = (SELECT COUNT(*) FROM faces WHERE photo_id = ?1),
       identified_count = (SELECT COUNT(*) FROM faces WHERE photo_id = ?1 AND status = 'confirmed'),
       unidentified_count = (SELECT COUNT(*) FROM faces WHERE photo_id = ?1 AND status IN ('unknown','suggested')),
       ignored_count = (SELECT COUNT(*) FROM faces WHERE photo_id = ?1 AND status = 'ignored') WHERE id = ?1`).bind(photoId).run();
  return id;
}
const faceRow = (id: string) => E.DB.prepare("SELECT * FROM faces WHERE id = ?").bind(id).first();
const facesOf = (photoId: string) => E.DB.prepare("SELECT * FROM faces WHERE photo_id = ? ORDER BY x, id").bind(photoId).all().then((r: any) => r.results);
async function mkPerson(display_name: string, extra: Record<string, unknown> = {}) {
  const r = await call("/api/people", json(await asUser(), { display_name, ...extra }));
  return (await r.json()) as any;
}
const queuedCount = (kind: string) =>
  E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = ? AND status = 'queued'").bind(kind).first().then((r: any) => r.n);
async function claimKind(kind: string) {
  const r = await call("/agent/jobs/next", json(await asAgent(), { kinds: [kind] }));
  return ((await r.json()) as any).job as { id: string; payload: any; claim_token: string } | null;
}
const drain = async (kind: string) => { await E.DB.prepare("DELETE FROM jobs WHERE kind = ?").bind(kind).run(); };
const queueRaw = (kind: string, payload: unknown) =>
  E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, ?, 'queued', ?, 0, 0)").bind(newId(), kind, JSON.stringify(payload)).run();
const act = async (faceId: string, body: unknown) => call(`/api/faces/${faceId}`, json(await asUser(), body));
async function addDate(photoId: string, field: string, value: string, source: string, locked = 0) {
  await E.DB.prepare(
    "INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, ?, ?, ?, 'proposed', ?, 0)",
  ).bind(photoId, field, JSON.stringify(value), source, locked).run();
}
const mkFaceBody = (o: Record<string, unknown> = {}) => ({ id: newId(), x: 0.5, y: 0.5, w: 0.2, h: 0.2, det_score: 0.9, age_estimate: 30, person_id: null, match_score: null, match_basis: null, ...o });

describe("M2 migration", () => {
  it("queues one faces job per ready photo and none for photos still uploading", async () => {
    const mk = (id: string, status: string) =>
      E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at) VALUES (?, ?, ?, 'png', 1, 1, 1, 0, 0)").bind(id, id, status).run();
    await mk("A".repeat(26), "ready");
    await mk("B".repeat(26), "uploading");
    const ins = /INSERT INTO jobs[\s\S]*?;/.exec(migration4)![0];
    await E.DB.prepare(ins).run();
    const { results } = await E.DB.prepare("SELECT id, kind, status, payload FROM jobs").all();
    expect(results).toEqual([{ id: `faces-${"A".repeat(26)}`, kind: "faces", status: "queued", payload: JSON.stringify({ photo_id: "A".repeat(26) }) }]);
  });
});

describe("M2 faces jobs", () => {
  it("complete queues one faces job; a rotation change queues another only when none is waiting", async () => {
    const id = await photo();
    expect(await queuedCount("faces")).toBe(1);
    const u = await asUser();
    await call(`/api/photos/${id}`, json(u, { rotation: 90 }, "PATCH"));
    expect(await queuedCount("faces")).toBe(1);
    const j = (await claimKind("faces"))!;
    expect(j.payload).toEqual({ photo_id: id });
    await call(`/api/photos/${id}`, json(u, { rotation: 180 }, "PATCH"));
    expect(await queuedCount("faces")).toBe(1);
  });

  it("result replaces unknown and suggested faces, keeps confirmed and ignored, drops overlaps, sets counts and faces_at", async () => {
    const id = await photo();
    const kat = await mkPerson("Kat");
    const confirmed = await mkFace(id, { x: 0.1, y: 0.1, status: "confirmed", person_id: kat.id });
    const ignored = await mkFace(id, { x: 0.7, y: 0.1, status: "ignored" });
    const old = await mkFace(id, { x: 0.4, y: 0.6 });
    const j = (await claimKind("faces"))!;
    const overlap = mkFaceBody({ x: 0.12, y: 0.12 }); // IoU with the confirmed face ~0.68
    const fresh = mkFaceBody({ x: 0.4, y: 0.4, person_id: kat.id, match_score: 0.6, match_basis: { sample_year: 1994, age_then: 2 } });
    const plain = mkFaceBody({ x: 0.8, y: 0.8, w: 0.1, h: 0.1 });
    const r = await result(j.id, j.claim_token, { faces: [overlap, fresh, plain], rotation: null });
    expect(r.status).toBe(200);
    const faces = await facesOf(id);
    expect(faces.map((f: any) => f.id).sort()).toEqual([confirmed, ignored, fresh.id, plain.id].sort());
    expect(await faceRow(old)).toBeNull();
    expect(faces.find((f: any) => f.id === fresh.id)).toMatchObject({ status: "suggested", person_id: kat.id, match_score: 0.6 });
    expect(JSON.parse(faces.find((f: any) => f.id === fresh.id).match_basis)).toEqual({ sample_year: 1994, age_then: 2 });
    expect(faces.find((f: any) => f.id === plain.id).status).toBe("unknown");
    const p = await row(id);
    expect([p.faces_total, p.identified_count, p.unidentified_count, p.ignored_count]).toEqual([4, 1, 2, 1]);
    expect(p.faces_at).toBeGreaterThan(0);
  });

  it("boxes slightly outside the image are clamped into it; wildly outside or empty ones are refused", async () => {
    const id = await photo();
    const j = (await claimKind("faces"))!;
    const edge = mkFaceBody({ x: -0.02, y: 0.9, w: 0.3, h: 0.15 }); // runs past left and bottom
    expect((await result(j.id, j.claim_token, { faces: [edge], rotation: null })).status).toBe(200);
    const f = await faceRow(edge.id);
    expect(f.x).toBe(0);
    expect(f.w).toBeCloseTo(0.28, 6);
    expect(f.y).toBe(0.9);
    expect(f.h).toBeCloseTo(0.1, 6);
    for (const bad of [{ x: -0.6 }, { w: 1.6 }, { x: 1.1, w: 0.1 }, { w: 0 }, { y: Number.NaN }]) {
      await drain("faces");
      await queueRaw("faces", { photo_id: id });
      const j2 = (await claimKind("faces"))!;
      expect((await result(j2.id, j2.claim_token, { faces: [mkFaceBody(bad)], rotation: null })).status).toBe(400);
    }
  });

  it("redetection keeps 'not this person' on the face at the same place and drops a suggestion of that person", async () => {
    const id = await photo();
    const kat = await mkPerson("Kat");
    await drain("faces");
    const old = await mkFace(id, { x: 0.5, y: 0.5, w: 0.2, h: 0.2, status: "suggested", person_id: kat.id, match_score: 0.5 });
    await act(old, { action: "reject" });
    await queueRaw("faces", { photo_id: id });
    const j = (await claimKind("faces"))!;
    const again = mkFaceBody({ x: 0.51, y: 0.5, person_id: kat.id, match_score: 0.6, match_basis: { sample_face_id: old, sample_year: null, age_then: null, similarity: 0.6 } });
    expect((await result(j.id, j.claim_token, { faces: [again], rotation: null })).status).toBe(200);
    expect(await faceRow(again.id)).toMatchObject({ status: "unknown", person_id: null });
    expect((await E.DB.prepare("SELECT face_id, person_id FROM face_rejections").all()).results).toEqual([{ face_id: again.id, person_id: kat.id }]);
  });

  it("rotation is applied as auto only while rotation_source is NULL", async () => {
    const a = await photo();
    const b = await photo();
    await call(`/api/photos/${b}`, json(await asUser(), { rotation: 270 }, "PATCH"));
    for (let i = 0; i < 2; i++) {
      const j = (await claimKind("faces"))!;
      await result(j.id, j.claim_token, { faces: [], rotation: 90 });
    }
    expect([(await row(a)).rotation, (await row(a)).rotation_source]).toEqual([90, "auto"]);
    expect([(await row(b)).rotation, (await row(b)).rotation_source]).toEqual([270, "user"]);
  });

  it("invalid faces results get 400, fail the job and change nothing", async () => {
    const id = await photo();
    const other = await photo();
    const foreign = await mkFace(other);
    const kept = await mkFace(id);
    const bads: unknown[] = [
      { faces: [mkFaceBody({ id: "short" })], rotation: null },
      { faces: [mkFaceBody({ x: 1.2 })], rotation: null },
      { faces: [mkFaceBody({ det_score: "high" })], rotation: null },
      { faces: [mkFaceBody({ person_id: newId() })], rotation: null }, // no such person
      { faces: [mkFaceBody({ id: foreign })], rotation: null }, // belongs to another photo
      { faces: Array.from({ length: 201 }, () => mkFaceBody()), rotation: null },
      { faces: [mkFaceBody({ match_basis: "text" })], rotation: null },
      { faces: [], rotation: 45 },
      { faces: "none", rotation: null },
    ];
    for (const bad of bads) {
      await drain("faces");
      await queueRaw("faces", { photo_id: id });
      const j = (await claimKind("faces"))!;
      expect((await result(j.id, j.claim_token, bad)).status).toBe(400);
      expect((await E.DB.prepare("SELECT status FROM jobs WHERE id = ?").bind(j.id).first()).status).toBe("failed");
    }
    expect((await facesOf(id)).map((f: any) => f.id)).toEqual([kept]);
    expect((await row(id)).faces_at).toBeNull();
  });

  it("a match result updates unknown and suggested faces only; status follows person_id", async () => {
    const id = await photo();
    const kat = await mkPerson("Kat");
    const bo = await mkPerson("Bo");
    const conf = await mkFace(id, { x: 0.1, status: "confirmed", person_id: kat.id });
    const unk = await mkFace(id, { x: 0.3 });
    const sug = await mkFace(id, { x: 0.5, status: "suggested", person_id: kat.id, match_score: 0.5 });
    const rej = await mkFace(id, { x: 0.7, status: "suggested", person_id: kat.id, match_score: 0.5 });
    await E.DB.prepare("INSERT INTO face_rejections (face_id, person_id, created_at) VALUES (?, ?, 0)").bind(rej, bo.id).run();
    await queueRaw("match", {});
    const j = (await claimKind("match"))!;
    const upd = (face_id: string, person_id: string | null) => ({ face_id, person_id, match_score: person_id ? 0.7 : null, match_basis: person_id ? { sample_year: 2000 } : null });
    const r = await result(j.id, j.claim_token, { updates: [upd(conf, bo.id), upd(unk, bo.id), upd(sug, null), upd(rej, bo.id)] });
    expect(r.status).toBe(200);
    expect(await faceRow(conf)).toMatchObject({ status: "confirmed", person_id: kat.id });
    expect(await faceRow(unk)).toMatchObject({ status: "suggested", person_id: bo.id, match_score: 0.7 });
    expect(await faceRow(sug)).toMatchObject({ status: "unknown", person_id: null, match_score: null });
    expect(await faceRow(rej)).toMatchObject({ person_id: kat.id }); // Bo was rejected for it: left as it was
    expect((await row(id)).unidentified_count).toBe(3);
    await queueRaw("match", {});
    const j2 = (await claimKind("match"))!;
    expect((await result(j2.id, j2.claim_token, { updates: [upd(unk, newId())] })).status).toBe(400);
  });
});

describe("M2 face actions", () => {
  it("confirm, reject, ignore, unignore and clear update the counts and queue a single match job", async () => {
    const id = await photo();
    const kat = await mkPerson("Kat");
    const f1 = await mkFace(id, { x: 0.1, status: "suggested", person_id: kat.id, match_score: 0.6 });
    const f2 = await mkFace(id, { x: 0.3 });
    const f3 = await mkFace(id, { x: 0.5 });
    const counts = async () => { const p = await row(id); return [p.identified_count, p.unidentified_count, p.ignored_count]; };
    expect(await counts()).toEqual([0, 3, 0]);
    expect(await queuedCount("match")).toBe(0);

    expect((await act(f1, { action: "confirm", person_id: kat.id })).status).toBe(200);
    expect(await faceRow(f1)).toMatchObject({ status: "confirmed", person_id: kat.id, confirmed_by: "neil@example.com", match_score: 0.6 });
    expect(await counts()).toEqual([1, 2, 0]);

    const np = await act(f2, { action: "new_person", person: { display_name: "Bo", relation_to_me: "son", birth_year: 1990 } });
    expect(np.status).toBe(200);
    const bo = await E.DB.prepare("SELECT * FROM people WHERE display_name = 'Bo'").first();
    expect(bo).toMatchObject({ relation_to_me: "son", birth_year: 1990, created_by: "neil@example.com" });
    expect(await faceRow(f2)).toMatchObject({ status: "confirmed", person_id: bo.id });

    expect((await act(f3, { action: "ignore" })).status).toBe(200);
    expect(await counts()).toEqual([2, 0, 1]);
    expect((await act(f3, { action: "unignore" })).status).toBe(200);
    expect((await act(f3, { action: "unignore" })).status).toBe(400);
    expect(await counts()).toEqual([2, 1, 0]);

    expect((await act(f1, { action: "clear" })).status).toBe(200);
    expect(await faceRow(f1)).toMatchObject({ status: "unknown", person_id: null, confirmed_by: null });
    expect(await counts()).toEqual([1, 2, 0]);
    expect((await act(f1, { action: "clear" })).status).toBe(400);
    expect((await act(f1, { action: "dance" })).status).toBe(400);
    expect((await act(f1, { action: "confirm", person_id: newId() })).status).toBe(400);
    expect(await queuedCount("match")).toBe(1);
  });

  it("reject records the rejection and clears the suggestion; only a suggested face can be rejected", async () => {
    const id = await photo();
    const kat = await mkPerson("Kat");
    const f = await mkFace(id, { status: "suggested", person_id: kat.id, match_score: 0.5 });
    const r = (await (await act(f, { action: "reject" })).json()) as any;
    expect(r.face).toMatchObject({ status: "unknown", person_id: null, match_score: null });
    expect(r.counts.unidentified_count).toBe(1);
    expect((await E.DB.prepare("SELECT person_id FROM face_rejections WHERE face_id = ?").bind(f).all()).results).toEqual([{ person_id: kat.id }]);
    expect((await act(f, { action: "reject" })).status).toBe(400);
    await act(f, { action: "confirm", person_id: kat.id }); // confirming that person later removes the rejection
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM face_rejections").first()).n).toBe(0);
  });

  it("bulk confirm accepts current suggestions; bulk reject rejects them; others are untouched", async () => {
    const id = await photo();
    const kat = await mkPerson("Kat");
    const s1 = await mkFace(id, { x: 0.1, status: "suggested", person_id: kat.id });
    const s2 = await mkFace(id, { x: 0.3, status: "suggested", person_id: kat.id });
    const s3 = await mkFace(id, { x: 0.5, status: "suggested", person_id: kat.id });
    const unk = await mkFace(id, { x: 0.7 });
    const bulk = async (face_ids: unknown, action: string) => call("/api/faces/bulk", json(await asUser(), { face_ids, action }));
    expect(await (await bulk([s1, s2, unk], "confirm")).json()).toEqual({ changed: 2 });
    expect([(await faceRow(s1)).status, (await faceRow(s2)).status, (await faceRow(unk)).status]).toEqual(["confirmed", "confirmed", "unknown"]);
    expect(await (await bulk([s3, unk], "reject")).json()).toEqual({ changed: 1 });
    expect(await faceRow(s3)).toMatchObject({ status: "unknown", person_id: null });
    expect((await E.DB.prepare("SELECT face_id FROM face_rejections").all()).results).toEqual([{ face_id: s3 }]);
    const p = await row(id);
    expect([p.identified_count, p.unidentified_count]).toEqual([2, 2]);
    expect((await bulk([], "confirm")).status).toBe(400);
    expect((await bulk(["x"], "confirm")).status).toBe(400);
    expect((await bulk([s1], "delete")).status).toBe(400);
  });

  it("review lists photos with unidentified faces, most first, with totals; counts show on lists and detail", async () => {
    const a = await photo(); const b = await photo(); const c2 = await photo(); const gone = await photo();
    for (const [p, n] of [[a, 1], [b, 3], [c2, 0], [gone, 5]] as const) for (let i = 0; i < n; i++) await mkFace(p, { x: i / 10 });
    await call(`/api/photos/${gone}`, json(await asUser(), { discarded: true }, "PATCH"));
    const r = (await (await call("/api/review", { headers: await asUser() })).json()) as any;
    expect(r.photos.map((p: any) => [p.id, p.unidentified_count])).toEqual([[b, 3], [a, 1]]);
    expect(r.totals).toEqual({ photos: 2, unidentified: 4, auto: 0, requests: 0 });
    const detail = (await (await call(`/api/photos/${b}`, { headers: await asUser() })).json()) as any;
    expect(detail.photo.unidentified_count).toBe(3);
    expect(detail.faces.length).toBe(3);
    const list = (await (await call("/api/photos", { headers: await asUser() })).json()) as any;
    expect(list.photos.find((p: any) => p.id === b).unidentified_count).toBe(3);
  });
});

describe("M2 labels and people", () => {
  it("labels carry people, confirmed, rejected and open faces with years from batch_context; a locked user date wins", async () => {
    const b = await newBatch("ctx");
    await E.DB.prepare("INSERT INTO batch_activations (batch_id, started_at) VALUES (?, 0)").bind(b.id).run();
    const p1 = await photo({ scanned_at: 5 });
    const p2 = await photo({ scanned_at: 6 });
    const p3 = await photo({ scanned_at: 7 });
    const j = (await claim())!;
    await result(j.id, j.claim_token, PRIORS);
    await addDate(p2, "date_earliest", "1990-06-01", "user", 1);
    await addDate(p2, "date_latest", "1990-06-01", "user", 1);
    await call(`/api/batches/unsorted/photos`, json(await asUser(), { photo_ids: [p3] })); // p3 has no dates now
    const kat = await mkPerson("Kat", { birth_year: 1970 });
    const conf = await mkFace(p1, { status: "confirmed", person_id: kat.id });
    const open1 = await mkFace(p2);
    const open2 = await mkFace(p3, { status: "suggested", person_id: kat.id });
    const rejected = await mkFace(p3, { x: 0.6 });
    await E.DB.prepare("INSERT INTO face_rejections (face_id, person_id, created_at) VALUES (?, ?, 0)").bind(rejected, kat.id).run();
    const labels = (await (await call("/agent/faces/labels", { headers: await asAgent() })).json()) as any;
    expect(labels.people).toEqual([{ id: kat.id, birth_year: 1970, death_year: null }]);
    expect(labels.confirmed).toEqual([{ face_id: conf, person_id: kat.id, year_lo: 1972, year_hi: 1975 }]);
    expect(labels.rejected).toEqual([{ face_id: rejected, person_id: kat.id }]);
    const open = Object.fromEntries(labels.open.map((o: any) => [o.face_id, o]));
    expect(open[open1]).toEqual({ face_id: open1, year_lo: 1990, year_hi: 1990, date_locked: true });
    expect(open[open2]).toEqual({ face_id: open2, year_lo: null, year_hi: null, date_locked: false });
    expect(Object.keys(open).length).toBe(3);
    const meta = (await (await call(`/agent/photos/${p1}`, { headers: await asAgent() })).json()) as any;
    expect(meta).toEqual({ id: p1, rotation: 0, rotation_source: null, copies_v: 1, year_lo: 1972, year_hi: 1975, date_locked: false });
  });

  it("agent photo bytes stream from the web copy", async () => {
    const id = await photo();
    const r = await call(`/agent/photos/${id}/web`, { headers: await asAgent() });
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(WEB);
    expect((await call(`/agent/photos/${newId()}/web`, { headers: await asAgent() })).status).toBe(404);
  });

  it("person page lists confirmed faces in photo-time order, suggestions by score; list sorts by name with counts", async () => {
    const early = await photo(); const late = await photo(); const undated = await photo();
    await addDate(early, "date_earliest", "1980-01-01", "user"); await addDate(early, "date_latest", "1980-12-31", "user");
    await addDate(late, "date_earliest", "2005-01-01", "user"); await addDate(late, "date_latest", "2005-12-31", "user");
    const kat = await mkPerson("Kat", { birth_year: 1978, nicknames: ["K"] });
    const amy = await mkPerson("amy");
    const fLate = await mkFace(late, { status: "confirmed", person_id: kat.id });
    const fUndated = await mkFace(undated, { status: "confirmed", person_id: kat.id });
    const fEarly = await mkFace(early, { status: "confirmed", person_id: kat.id, w: 0.5, h: 0.5 });
    const s1 = await mkFace(early, { x: 0.7, status: "suggested", person_id: kat.id, match_score: 0.45 });
    const s2 = await mkFace(late, { x: 0.7, status: "suggested", person_id: kat.id, match_score: 0.62 });
    const u = await asUser();
    const page = (await (await call(`/api/people/${kat.id}`, { headers: u })).json()) as any;
    expect(page.nicknames).toEqual(["K"]);
    expect(page.confirmed.map((f: any) => [f.face_id, f.year_lo])).toEqual([[fEarly, 1980], [fLate, 2005], [fUndated, null]]);
    expect(page.confirmed[0]).toMatchObject({ photo_id: early, copies_v: 1, rotation: 0, x: 0.1, w: 0.5 });
    expect(page.suggested.map((f: any) => f.face_id)).toEqual([s2, s1]);
    expect(page.suggested[0].match_score).toBe(0.62);
    const list = (await (await call("/api/people", { headers: u })).json()) as any[];
    expect(list.map((p) => p.display_name)).toEqual(["amy", "Kat"]);
    expect(list[1]).toMatchObject({ confirmed_count: 3, suggested_count: 2, birth_year: 1978 });
    expect(list[1].cover).toMatchObject({ photo_id: early, w: 0.5 });
    expect(list[0]).toMatchObject({ id: amy.id, cover: null });
  });

  it("birth or death year change queues one match job; person fields are validated", async () => {
    const u = await asUser();
    const kat = await mkPerson("Kat");
    await drain("match");
    expect((await call(`/api/people/${kat.id}`, json(u, { notes: "hi" }, "PATCH"))).status).toBe(200);
    expect(await queuedCount("match")).toBe(0);
    expect((await call(`/api/people/${kat.id}`, json(u, { birth_year: 1970 }, "PATCH"))).status).toBe(200);
    expect((await call(`/api/people/${kat.id}`, json(u, { death_year: 1990 }, "PATCH"))).status).toBe(200);
    expect(await queuedCount("match")).toBe(1);
    for (const bad of [{ display_name: " " }, { birth_year: 1700 }, { death_year: 1960 }, { nicknames: Array(11).fill("a") }, { notes: "x".repeat(2001) }])
      expect((await call(`/api/people/${kat.id}`, json(u, bad, "PATCH"))).status).toBe(400);
    expect((await call("/api/people", json(u, { relation_to_me: "wife" }))).status).toBe(400);
  });

  it("priors edits, photo moves and applied parse results each queue a match job (once)", async () => {
    const u = await asUser();
    const b = await newBatch("ctx");
    await drain("match");
    await call(`/api/batches/${b.id}`, json(u, { priors: PRIORS }, "PATCH"));
    expect(await queuedCount("match")).toBe(1);
    const p = await photo();
    await call(`/api/batches/${b.id}/photos`, json(u, { photo_ids: [p] }));
    expect(await queuedCount("match")).toBe(1);
    const b2 = await newBatch("more context");
    let j = (await claim())!;
    if (j.payload.batch_id !== b2.id) j = (await claim())!;
    await drain("match");
    await result(j.id, j.claim_token, PRIORS);
    expect(await queuedCount("match")).toBe(1);
  });
});

describe("M2 users and auth", () => {
  it("an admin links an account to a person; members cannot link, not even themselves", async () => {
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('kat@example.com', 'member', 0)").run();
    const kat = await mkPerson("Kat");
    expect((await call("/api/users/me", json(await asUser("kat@example.com"), { person_id: kat.id }, "PATCH"))).status).toBe(403);
    const me = await call("/api/users/kat%40example.com", json(await asUser(), { person_id: kat.id }, "PATCH"));
    expect(await me.json()).toEqual({ email: "kat@example.com", role: "member", person_id: kat.id });
    expect(((await (await call("/api/users/me", { headers: await asUser("kat@example.com") })).json()) as any).person_id).toBe(kat.id);
    expect((await call("/api/users/kat%40example.com", json(await asUser(), { person_id: newId() }, "PATCH"))).status).toBe(400);
    expect((await call("/api/users/me", json(await asUser(), { person_id: kat.id }, "PATCH"))).status).toBe(409); // one account per person
    await expect(E.DB.prepare("UPDATE users SET person_id = ? WHERE email = 'neil@example.com'").bind(kat.id).run()).rejects.toThrow();
    const adm = await call("/api/users/kat%40example.com", json(await asUser(), { person_id: null }, "PATCH"));
    expect(((await adm.json()) as any).person_id).toBeNull();
    expect((await call("/api/users/neil%40example.com", json(await asUser("kat@example.com"), { person_id: kat.id }, "PATCH"))).status).toBe(403);
    expect((await call("/api/users/nobody%40example.com", json(await asUser(), { person_id: null }, "PATCH"))).status).toBe(404);
  });

  it("agent face routes refuse a user JWT; browser face routes refuse the agent", async () => {
    const id = await photo();
    const userOnly = await asUser();
    for (const path of [`/agent/photos/${id}`, `/agent/photos/${id}/web`, "/agent/faces/labels"])
      expect((await call(path, { headers: userOnly })).status).toBe(401);
    const agent = await asAgent();
    for (const path of ["/api/people", "/api/review", "/api/users/me"]) expect((await call(path, { headers: agent })).status).toBe(401);
    expect((await call("/api/faces/bulk", json(agent, { face_ids: [id], action: "confirm" }))).status).toBe(401);
    expect((await call("/api/people")).status).toBe(401);
  });
});

describe("photo notes", () => {
  const NOTE = { ...PRIORS, people: [{ name: "Jordan", relation: "son" }], place: null, date_earliest: "1994-01-01", date_latest: "1994-12-31", event: "2nd birthday" };
  const patch = async (id: string, body: unknown) => call(`/api/photos/${id}`, json(await asUser(), body, "PATCH"));
  const live = async (id: string) =>
    ((await E.DB.prepare("SELECT field, source, locked FROM assertions WHERE subject_id = ? AND status NOT IN ('superseded','rejected') ORDER BY field, source").bind(id).all()) as any).results;

  it("reads a note into facts for that photo only, outranking the batch's; a locked field stays; a stale parse is not applied", async () => {
    const id = await photo();
    const other = await photo();
    await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, 'event', '\"Easter\"', 'user', 'accepted', 1, 0)").bind(id).run();
    expect((await patch(id, { note: "  Jordan's 2nd birthday, 1994  " })).status).toBe(200);
    expect([(await row(id)).note, (await row(id)).note_status]).toEqual(["Jordan's 2nd birthday, 1994", "parsing"]);
    const j = (await claim())!;
    expect(j.payload).toMatchObject({ photo_id: id, context: "Jordan's 2nd birthday, 1994", creator: "neil@example.com" });
    expect(await (await result(j.id, j.claim_token, NOTE)).json()).toEqual({ ok: true, applied: true });
    expect((await row(id)).note_status).toBe("parsed");
    expect(await live(id)).toEqual([
      { field: "date_earliest", source: "user", locked: 0 },
      { field: "date_latest", source: "user", locked: 0 },
      { field: "event", source: "user", locked: 1 }, // the locked edit, no fact from the note
      { field: "people", source: "user", locked: 0 },
    ]);
    expect(await live(other)).toEqual([]);
    const d = (await (await call(`/api/photos/${id}`, { headers: await asUser() })).json()) as any;
    expect([d.photo.note, d.year_lo]).toEqual(["Jordan's 2nd birthday, 1994", 1994]);

    await patch(id, { note: "first" });
    const stale = (await claim())!;
    await patch(id, { note: "second" });
    expect(await (await result(stale.id, stale.claim_token, NOTE)).json()).toEqual({ ok: true, applied: false });
    expect((await row(id)).note_status).toBe("parsing");
  });

  it("clearing a note removes its facts; a parse that fails for good marks the note failed; too long -> 400", async () => {
    const id = await photo();
    await patch(id, { note: "Christmas at Mom's" });
    const j = (await claim())!;
    await result(j.id, j.claim_token, NOTE);
    expect((await patch(id, { note: "" })).status).toBe(200);
    expect([(await row(id)).note, (await row(id)).note_status]).toEqual([null, null]);
    expect(await live(id)).toEqual([]);

    await patch(id, { note: "Beach trip" });
    const f = (await claim())!;
    await call(`/agent/jobs/${f.id}/fail`, json(await asAgent(), { claim_token: f.claim_token, error: "x", retry: false }));
    expect((await row(id)).note_status).toBe("failed");
    expect((await patch(id, { note: "x".repeat(2001) })).status).toBe(400);
  });
});

describe("hand-placed faces", () => {
  it("places a named box where no face was found; it counts, stays out of matching labels, and 'not this person' removes it", async () => {
    const id = await photo();
    const kat = await mkPerson("Kat");
    const place = async (body: unknown) => call(`/api/photos/${id}/faces`, json(await asUser(), body));
    expect((await place({ x: 0.9, y: 0.1, w: 0.2, h: 0.1, person_id: kat.id })).status).toBe(400); // runs off the edge
    expect((await place({ x: 0.1, y: 0.1, w: 0.1, h: 0.1 })).status).toBe(400); // nobody named
    const r = await place({ x: 0.1, y: 0.2, w: 0.1, h: 0.15, person_id: kat.id });
    expect(r.status).toBe(200);
    const f = ((await r.json()) as any).face.id;
    expect(await faceRow(f)).toMatchObject({ status: "confirmed", person_id: kat.id, manual: 1, confirmed_by: "neil@example.com" });
    expect([(await row(id)).faces_total, (await row(id)).identified_count]).toEqual([1, 1]);

    const nb = await place({ x: 0.5, y: 0.5, w: 0.1, h: 0.1, person: { display_name: "Jordan", relation_to_me: "son" } });
    const jordan = await E.DB.prepare("SELECT id FROM people WHERE display_name = 'Jordan'").first();
    expect(await faceRow(((await nb.json()) as any).face.id)).toMatchObject({ person_id: jordan.id, manual: 1 });

    const labels = (await (await call("/agent/faces/labels", { headers: await asAgent() })).json()) as any;
    expect(labels.confirmed.map((x: any) => x.face_id)).not.toContain(f);
    const detail = (await (await call(`/api/photos/${id}`, { headers: await asUser() })).json()) as any;
    expect(detail.faces.find((x: any) => x.id === f).manual).toBe(1);

    expect((await act(f, { action: "ignore" })).status).toBe(400);
    expect((await act(f, { action: "clear" })).status).toBe(200);
    expect(await faceRow(f)).toBeNull();
    expect([(await row(id)).faces_total, (await row(id)).identified_count]).toEqual([1, 1]);
  });
});

describe("changing a person tag", () => {
  it("renames a named face to someone else and records the old person as 'not this face'", async () => {
    const id = await photo();
    const kat = await mkPerson("Kat");
    const amy = await mkPerson("Amy");
    const f = await mkFace(id, { status: "confirmed", person_id: kat.id });
    expect((await act(f, { action: "confirm", person_id: amy.id })).status).toBe(200);
    expect(await faceRow(f)).toMatchObject({ status: "confirmed", person_id: amy.id });
    expect(await E.DB.prepare("SELECT person_id FROM face_rejections WHERE face_id = ?").bind(f).all().then((r: any) => r.results)).toEqual([{ person_id: kat.id }]);
    expect([(await row(id)).identified_count]).toEqual([1]);
  });
});

describe("auto-tags", () => {
  const level = async (threshold: number | null, email?: string) => call("/api/auto/level", json(await asUser(email), { threshold }, "PUT"));
  const withSamples = async (name: string, n: number) => {
    const p = await mkPerson(name);
    for (let i = 0; i < n; i++) await mkFace(await photo(), { status: "confirmed", person_id: p.id });
    return p;
  };

  it("a strong, clear match of a well-known person becomes 'auto' at the chosen level, counted apart from named", async () => {
    const kat = await withSamples("Kat", 3);
    const bo = await withSamples("Bo", 2); // too few samples
    const id = await photo();
    const strong = await mkFace(id, { x: 0.1 }), close = await mkFace(id, { x: 0.3 }), few = await mkFace(id, { x: 0.5 }), weak = await mkFace(id, { x: 0.7 });
    await drain("match");
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'match', 'queued', '{}', 0, 0)").bind(newId()).run();
    const j = (await claimKind("match"))!;
    const upd = (face_id: string, person_id: string, score: number, margin: number) =>
      ({ face_id, person_id, match_score: score, match_basis: { sample_year: 2000, margin } });
    await result(j.id, j.claim_token, { updates: [upd(strong, kat.id, 0.62, 0.2), upd(close, kat.id, 0.62, 0.02), upd(few, bo.id, 0.62, 0.2), upd(weak, kat.id, 0.45, 0.2)] });
    expect((await faceRow(strong)).status).toBe("suggested"); // auto-tagging is off until a level is set

    const r = await level(0.55);
    expect(await r.json()).toEqual({ threshold: 0.55, auto: 1 });
    expect([(await faceRow(strong)).status, (await faceRow(close)).status, (await faceRow(few)).status, (await faceRow(weak)).status])
      .toEqual(["auto", "suggested", "suggested", "suggested"]);
    expect([(await row(id)).identified_count, (await row(id)).unidentified_count, (await row(id)).auto_count]).toEqual([0, 3, 1]);

    const a = (await (await call("/api/auto", { headers: await asUser() })).json()) as any;
    expect([a.threshold, a.scores, a.people.map((p: any) => [p.display_name, p.faces.map((f: any) => f.face_id)])])
      .toEqual([0.55, [0.62, 0.45], [["Kat", [strong]]]]);
    const labels = (await (await call("/agent/faces/labels", { headers: await asAgent() })).json()) as any;
    expect(labels.open.map((f: any) => f.face_id)).toContain(strong);

    expect((await level(null)).status).toBe(200);
    expect((await faceRow(strong)).status).toBe("suggested");
    expect((await level(0.3)).status).toBe(400);
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('amy@example.com', 'member', 0)").run();
    expect((await level(0.6, "amy@example.com")).status).toBe(403);
  });

  it("an auto-tag is confirmed or rejected like a suggestion, one at a time or in bulk", async () => {
    const kat = await withSamples("Kat", 3);
    const id = await photo();
    const f1 = await mkFace(id, { x: 0.1, status: "suggested", person_id: kat.id, match_score: 0.7 });
    const f2 = await mkFace(id, { x: 0.4, status: "suggested", person_id: kat.id, match_score: 0.7 });
    await E.DB.prepare("UPDATE faces SET match_basis = '{\"margin\":0.3}' WHERE id IN (?, ?)").bind(f1, f2).run();
    await level(0.6);
    expect((await act(f1, { action: "reject" })).status).toBe(200);
    expect(await faceRow(f1)).toMatchObject({ status: "unknown", person_id: null });
    const bulk = await call("/api/faces/bulk", json(await asUser(), { action: "confirm", face_ids: [f2] }));
    expect(await bulk.json()).toEqual({ changed: 1 });
    expect([(await row(id)).identified_count, (await row(id)).auto_count]).toEqual([1, 0]);
  });
});

describe("captions", () => {
  it("a typed caption is a locked user assertion; a new one replaces it; empty removes it; a note does not touch it", async () => {
    const id = await photo();
    const patch = async (body: unknown) => call(`/api/photos/${id}`, json(await asUser(), body, "PATCH"));
    const caps = async () => ((await E.DB.prepare("SELECT value, locked FROM assertions WHERE subject_id = ? AND field = 'caption' AND status = 'accepted'").bind(id).all()) as any).results;
    expect((await patch({ caption: " Lake trip " })).status).toBe(200);
    expect(await caps()).toEqual([{ value: '"Lake trip"', locked: 1 }]);
    await patch({ caption: "Lake trip, 1994" });
    await patch({ note: "Kat at the lake" });
    expect(await caps()).toEqual([{ value: '"Lake trip, 1994"', locked: 1 }]);
    const d = (await (await call(`/api/photos/${id}`, { headers: await asUser() })).json()) as any;
    expect(d.assertions.find((a: any) => a.field === "caption").value).toBe("Lake trip, 1994");
    await patch({ caption: "" });
    expect(await caps()).toEqual([]);
    expect((await patch({ caption: "x".repeat(1001) })).status).toBe(400);
  });
});

// ---- M3: enrichment ----

/** Ready front photos inserted directly, numbered in order within the batch. `ready` is when they arrived (ready_at). */
async function mkPhotos(n: number, o: { batch?: string; ready?: number; status?: string | null } = {}) {
  const batch = o.batch ?? "unsorted";
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = newId();
    await E.DB.prepare(
      `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, scanned_at, enrich_status)
       VALUES (?1, ?1, 'ready', 'png', 1, 1, 1, 0, ?2, ?3, (SELECT COALESCE(MAX(seq), 0) + 1 FROM photos WHERE batch_id = ?3), ?4, ?5)`,
    ).bind(id, o.ready ?? 0, batch, 0, o.status === undefined ? "queued" : o.status).run();
    ids.push(id);
  }
  return ids;
}
const F = (value: unknown, confidence = 0.8) => ({ value, confidence, evidence: ["seen"] });
const statuses = async (ids: string[]) =>
  Promise.all(ids.map(async (id) => (await row(id)).enrich_status));
const detail = async (id: string) => (await (await call(`/api/photos/${id}`, { headers: await asUser() })).json()) as any;
/** Queue these photos, claim their job and post a result built per photo. */
async function enrichOnce(ids: string[], fields: (id: string) => Record<string, unknown>) {
  await E.DB.prepare("UPDATE photos SET enrich_status = 'queued' WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).run();
  const j = (await claimKind("enrich"))!;
  return result(j.id, j.claim_token, { model: "sonnet", photos: ids.map((id) => ({ id, fields: fields(id) })) });
}
const editField = async (id: string, body: unknown) => call(`/api/photos/${id}/fields`, json(await asUser(), body, "PATCH"));

describe("M3 migration", () => {
  it("queues every ready, kept front photo and nothing else", async () => {
    const mk = (id: string, status: string, extra = "") =>
      E.DB.prepare(`INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at${extra ? ", " + extra : ""}) VALUES (?, ?, ?, 'png', 1, 1, 1, 0${extra ? ", 1" : ""})`)
        .bind(id, id, status).run();
    await mk("A".repeat(26), "ready");
    await mk("B".repeat(26), "uploading");
    await mk("C".repeat(26), "ready", "discarded");
    await mk("D".repeat(26), "ready");
    await E.DB.prepare("UPDATE photos SET back_of = ? WHERE id = ?").bind("A".repeat(26), "D".repeat(26)).run();
    await E.DB.prepare(/UPDATE photos SET enrich_status[\s\S]*?;/.exec(migration8)![0]).run();
    expect(await statuses(["A", "B", "C", "D"].map((x) => x.repeat(26)))).toEqual(["queued", null, null, null]);
  });
});

describe("M3 enrich jobs", () => {
  it("makes one job per 10 queued photos in seq order; a short chunk waits until the batch is quiet for 2 minutes", async () => {
    const b = await newBatch("");
    const ids = await mkPhotos(12, { batch: b.id, ready: Date.now() }); // scanned_at (file mtime) is long ago: ignored
    const j = (await claimKind("enrich"))!;
    expect(j.payload).toEqual({ photo_ids: ids.slice(0, 10), batch_id: b.id });
    expect(await statuses(ids)).toEqual([...Array(10).fill("running"), "queued", "queued"]);
    expect(await claimKind("enrich")).toBeNull();
    await E.DB.prepare("UPDATE photos SET ready_at = ? WHERE batch_id = ?").bind(Date.now() - 3 * 60_000, b.id).run();
    expect((await claimKind("enrich"))!.payload).toEqual({ photo_ids: ids.slice(10), batch_id: b.id });
    expect(await statuses(ids.slice(10))).toEqual(["running", "running"]);
  });

  it("concurrent polls never put a photo in two jobs", async () => {
    const ids = await mkPhotos(25);
    await Promise.all([claimKind("enrich"), claimKind("enrich"), claimKind("enrich")]);
    const { results } = await E.DB.prepare("SELECT payload FROM jobs WHERE kind = 'enrich'").all();
    const all = results.flatMap((r: any) => JSON.parse(r.payload).photo_ids);
    expect([results.length, all.length, new Set(all).size]).toEqual([3, 25, 25]);
    expect([...all].sort()).toEqual([...ids].sort());
  });

  it("a retried job keeps its photos running; one that fails for good marks them failed", async () => {
    const ids = await mkPhotos(2);
    const fail = async (retry: boolean) => {
      const j = (await claimKind("enrich"))!;
      await call(`/agent/jobs/${j.id}/fail`, json(await asAgent(), { claim_token: j.claim_token, error: "x", retry }));
    };
    await fail(true);
    expect(await statuses(ids)).toEqual(["running", "running"]);
    await fail(false);
    expect(await statuses(ids)).toEqual(["failed", "failed"]);
  });

  it("context gives the batch, the people, each photo's back, note, shown values and named faces, and 6 nearest neighbours", async () => {
    const b = await newBatch("");
    const ids = await mkPhotos(9, { batch: b.id });
    const [back] = await mkPhotos(1, { batch: b.id, status: null });
    const me = ids[4];
    await E.DB.prepare("UPDATE photos SET back_of = ? WHERE id = ?").bind(me, back).run();
    await E.DB.prepare("UPDATE photos SET note = 'Tanya 1-97' WHERE id = ?").bind(me).run();
    const priors = { ...PRIORS, people: [{ name: "kat", relation: "son" }] };
    await call(`/api/batches/${b.id}`, json(await asUser(), { priors }, "PATCH"));
    const tanya = await mkPerson("Tanya", { birth_year: 1980, relation_to_me: "daughter" });
    await mkPerson("Kat");
    await mkPerson("Bob");
    await mkFace(me, { status: "confirmed", person_id: tanya.id, x: 0.3, y: 0.2, w: 0.1, h: 0.1 });
    const r = await call(`/agent/enrich/context?ids=${me}`, { headers: await asAgent() });
    const ctx = (await r.json()) as any;
    // M5: the batch's place links to a record; the photos' place values are read through it (address, place_id added)
    const placeId = (await E.DB.prepare("SELECT id FROM places").first()).id;
    const linkedPlace = { ...PRIORS.place, address: null, place_id: placeId };
    expect(ctx.batches).toEqual({ [b.id]: { title: "Box 1", context: "", priors: { ...priors, place: { ...PRIORS.place, place_id: placeId } } } });
    expect(ctx.people).toEqual([
      { name: "Kat", relation: null, birth_year: null, death_year: null },
      { name: "Tanya", relation: "daughter", birth_year: 1980, death_year: null },
    ]);
    expect(ctx.photos).toEqual([{
      id: me, batch_id: b.id, seq: 5, rotation: 0, copies_v: 1, media: "print", back: { id: back, rotation: 0, copies_v: 1 }, note: "Tanya 1-97",
      known: {
        people: { value: priors.people, source: "batch_context", locked: false },
        place: { value: linkedPlace, source: "batch_context", locked: false },
        date_earliest: { value: "1972-01-01", source: "batch_context", locked: false },
        date_latest: { value: "1975-12-31", source: "batch_context", locked: false },
      },
      named_faces: [{ name: "Tanya", x: 0.3, y: 0.2, w: 0.1, h: 0.1 }],
    }]);
    expect(ctx.neighbours.map((n: any) => n.seq)).toEqual([2, 3, 4, 6, 7, 8]);
    expect(ctx.neighbours[0]).toEqual({ id: ids[1], seq: 2, caption: null, date_earliest: "1972-01-01", date_latest: "1975-12-31", place: linkedPlace, event: null });
    expect((await call(`/agent/enrich/context?ids=${ids.join(",")},${back},${"0".repeat(26)}`, { headers: await asAgent() })).status).toBe(400);
    expect((await call(`/agent/enrich/context?ids=${"0".repeat(26)}`, { headers: await asAgent() })).status).toBe(404);
  });
});

describe("M3 enrich results", () => {
  it("validation refuses unknown fields and keys, ids outside the job, bad values and lone or reversed dates", async () => {
    const id = "A".repeat(26);
    const one = (fields: unknown, extra = {}) => validateEnrichResult({ model: "sonnet", photos: [{ id, fields }], ...extra }, [id]);
    for (const bad of [
      one({ mood: F("happy") }),
      one({ category: F("selfie") }),
      one({ caption: { ...F("x"), extra: 1 } }),
      one({ caption: { value: "x", confidence: 2, evidence: [] } }),
      one({ caption: F("x".repeat(301)) }),
      one({ date_earliest: F("1990-01-01") }),
      one({ date_earliest: F("1999-01-01"), date_latest: F("1990-01-01") }),
      one({ date_earliest: F("1990-02-30"), date_latest: F("1990-03-01") }),
      one({ place: F({ town: "Monroe" }) }),
      one({}, { extra: 1 }),
      validateEnrichResult({ photos: [{ id: "B".repeat(26), fields: {} }] }, [id]),
    ]) expect(bad.ok).toBe(false);
    const ok = one({ caption: F("  Kids  "), scene: F(""), event: { value: null, confidence: 0, evidence: [] }, has_date_stamp: F(false) });
    expect(ok).toEqual({ ok: true, value: { model: "sonnet", photos: [{ id, fields: { caption: F("Kids"), has_date_stamp: F(false) } }] } });
  });

  it("an invalid result is a 422 and its photos show failed; back_text needs a back", async () => {
    const [a] = await mkPhotos(1);
    const r = await enrichOnce([a], () => ({ back_text: F("Tanya 1-97") }));
    expect(r.status).toBe(422);
    expect(await statuses([a])).toEqual(["failed"]);
  });

  it("the first run shows Claude's values at once; a locked field is skipped", async () => {
    const [a] = await mkPhotos(1);
    await call(`/api/photos/${a}`, json(await asUser(), { caption: "Lake trip" }, "PATCH"));
    const r = await enrichOnce([a], () => ({ caption: F("Kids on a dock"), category: F("candid people"), tags: F(["dock", "lake"]) }));
    expect(await r.json()).toEqual({ ok: true, applied: { fields: 2, pending: 0 } });
    const d = await detail(a);
    expect(d.shown.caption).toMatchObject({ value: "Lake trip", source: "user", locked: true });
    expect(d.shown.category).toMatchObject({ value: "candid people", source: "claude", locked: false, confidence: 0.8, evidence: ["seen"] });
    expect(d.shown.tags.value).toEqual(["dock", "lake"]);
    expect(d.pending).toEqual([]);
    expect(d.enrich).toMatchObject({ status: "done", stale: false });
    expect(d.enrich.enriched_at).toBeGreaterThan(0);
    const model = await E.DB.prepare("SELECT model, job_id FROM assertions WHERE subject_id = ? AND field = 'category'").bind(a).first();
    expect(model.model).toBe("sonnet");
  });

  it("a re-run holds a different value for confirmation; free text replaces; refinements and equal values apply", async () => {
    const [a] = await mkPhotos(1);
    const place = { name: null, city: "Monroe", state: "Arizona", country: null };
    await enrichOnce([a], () => ({ caption: F("Kids on a dock"), category: F("candid people"), date_earliest: F("1990-01-01"), date_latest: F("1999-12-31"), place: F(place), setting: F("outdoor") }));
    const pier = { name: "Dawlish Island pier", city: "monroe", state: "Arizona", country: "US" };
    await enrichOnce([a], () => ({ caption: F("Tanya and Kat on a dock"), category: F("posed group"), date_earliest: F("1994-06-01"), date_latest: F("1994-08-31"), place: F(pier), setting: F("outdoor") }));
    let d = await detail(a);
    expect(Object.fromEntries(Object.entries(d.shown).map(([f, s]: any) => [f, s.value]))).toEqual({
      caption: "Tanya and Kat on a dock", category: "candid people", date_earliest: "1994-06-01", date_latest: "1994-08-31",
      place: { ...pier, address: null, place_id: d.shown.place.ref_id }, setting: "outdoor", // M5: read through its place record
    });
    expect(d.pending.map((p: any) => [p.field, p.value, p.current])).toEqual([["category", "posed group", { value: "candid people", source: "claude" }]]);
    // a range outside the shown one waits, and face matching keeps using the shown years
    await enrichOnce([a], () => ({ date_earliest: F("1980-01-01"), date_latest: F("1985-12-31") }));
    d = await detail(a);
    expect([d.shown.date_earliest.value, d.year_lo, d.pending.map((p: any) => p.field)]).toEqual(["1994-06-01", 1994, ["category", "date_earliest", "date_latest"]]);
  });

  it("a shown AI value stays shown while a differing re-check waits; a newer re-check replaces the wait; accept wins, keep leaves the old", async () => {
    const [a] = await mkPhotos(1);
    await enrichOnce([a], () => ({ category: F("candid people"), date_earliest: F("1990-01-01"), date_latest: F("1990-12-31") }));
    await enrichOnce([a], () => ({ category: F("posed group"), date_earliest: F("1970-01-01"), date_latest: F("1979-12-31") }));
    await enrichOnce([a], () => ({ category: F("portrait"), date_earliest: F("1960-01-01"), date_latest: F("1969-12-31") }));
    let d = await detail(a);
    expect([d.shown.category.value, d.shown.date_earliest.value, d.shown.date_latest.value]).toEqual(["candid people", "1990-01-01", "1990-12-31"]);
    expect(d.pending.map((p: any) => [p.field, p.value])).toEqual([["category", "portrait"], ["date_earliest", "1960-01-01"], ["date_latest", "1969-12-31"]]);
    const ids = Object.fromEntries(d.pending.map((p: any) => [p.field, p.assertion_id]));
    await call("/api/changes", json(await asUser(), { assertion_ids: [ids.date_earliest, ids.date_latest], action: "accept" }));
    await call("/api/changes", json(await asUser(), { assertion_ids: [ids.category], action: "keep" }));
    d = await detail(a);
    expect([d.shown.date_earliest.value, d.shown.date_earliest.locked, d.shown.date_latest.value, d.shown.category.value, d.pending])
      .toEqual(["1960-01-01", true, "1969-12-31", "candid people", []]);
  });

  it("changes to check: listed with what shows now; accept locks the new value, keep rejects it", async () => {
    const [a] = await mkPhotos(1);
    await enrichOnce([a], () => ({ category: F("candid people"), date_earliest: F("1990-01-01"), date_latest: F("1990-12-31") }));
    await enrichOnce([a], () => ({ category: F("posed group"), date_earliest: F("1970-01-01"), date_latest: F("1979-12-31") }));
    const list = (await (await call("/api/changes?batch_id=unsorted", { headers: await asUser() })).json()) as any;
    expect(list.stale).toBe(0);
    expect(list.changes.map((ch: any) => ch.field)).toEqual(["category", "date_earliest", "date_latest"]);
    expect(list.changes[0]).toMatchObject({ photo_id: a, value: "posed group", confidence: 0.8, evidence: ["seen"],
      current: { value: "candid people", source: "claude" }, photo: { id: a, copies_v: 1, rotation: 0 } });
    const post = async (ids: number[], action: string) => (await (await call("/api/changes", json(await asUser(), { assertion_ids: ids, action }))).json()) as any;
    expect(await post([list.changes[0].assertion_id], "accept")).toEqual({ changed: 1 });
    expect(await post(list.changes.slice(1).map((ch: any) => ch.assertion_id), "keep")).toEqual({ changed: 2 });
    const d = await detail(a);
    expect([d.shown.category.value, d.shown.category.locked, d.shown.date_earliest.value, d.pending]).toEqual(["posed group", true, "1990-01-01", []]);
    await enrichOnce([a], () => ({ category: F("portrait") }));
    expect((await detail(a)).pending).toEqual([]);
  });

  it("an edited or accepted field is unchanged after the batch is re-processed (M3 acceptance)", async () => {
    const [a] = await mkPhotos(1);
    await enrichOnce([a], () => ({ event: F("Picnic"), category: F("candid people") }));
    expect((await editField(a, { field: "event", value: " Beach trip " })).status).toBe(200);
    const catId = (await detail(a)).shown.category.assertion_id;
    const r = await editField(a, { field: "category", accept: catId });
    expect(((await r.json()) as any).shown.category).toMatchObject({ value: "candid people", locked: true });
    for (const bad of [{ field: "category", value: "selfie" }, { field: "mood", value: "x" }, { field: "event", value: null }, { field: "event", accept: 999999 }])
      expect((await editField(a, bad)).status).toBe(400);

    expect(await (await call("/api/enrich", json(await asUser(), { batch_id: "unsorted" }))).json()).toEqual({ queued: 1 });
    const j = (await claimKind("enrich"))!;
    await result(j.id, j.claim_token, { model: "sonnet", photos: [{ id: a, fields: { event: F("Birthday"), category: F("portrait") } }] });
    const d = await detail(a);
    expect([d.shown.event.value, d.shown.event.source, d.shown.category.value, d.pending]).toEqual(["Beach trip", "user", "candid people", []]);
  });
});

describe("M3 re-check", () => {
  it("photos already enriched are flagged when their batch, note, faces or people change", async () => {
    const b = await newBatch("");
    const ids = await mkPhotos(4, { batch: b.id, status: "done" });
    const stale = async () => {
      const r = (await E.DB.prepare("SELECT id FROM photos WHERE enrich_stale = 1 ORDER BY seq").all()).results.map((x: any) => x.id);
      await E.DB.prepare("UPDATE photos SET enrich_stale = 0").run();
      return r;
    };
    const u = await asUser();
    await call(`/api/batches/${b.id}`, json(u, { priors: PRIORS }, "PATCH"));
    expect(await stale()).toEqual(ids);
    await call(`/api/photos/${ids[0]}`, json(u, { note: "Christmas" }, "PATCH"));
    expect(await stale()).toEqual([ids[0]]);
    const j = (await claim())!;
    await result(j.id, j.claim_token, PRIORS);
    expect(await stale()).toEqual([ids[0]]);
    const kat = await mkPerson("Kat");
    await act(await mkFace(ids[1]), { action: "confirm", person_id: kat.id });
    expect(await stale()).toEqual([ids[1]]);
    await call(`/api/people/${kat.id}`, json(u, { relation_to_me: "son" }, "PATCH"));
    expect(await stale()).toEqual([]);
    await call(`/api/people/${kat.id}`, json(u, { birth_year: 1990 }, "PATCH"));
    expect(await stale()).toEqual([ids[1]]);
    await call(`/api/photos/${ids[2]}/faces`, json(u, { x: 0.1, y: 0.1, w: 0.2, h: 0.2, person_id: kat.id }));
    expect(await stale()).toEqual([ids[2]]);
    const f = await mkFace(ids[3], { status: "suggested", person_id: kat.id, match_score: 0.7 });
    await call("/api/faces/bulk", json(u, { face_ids: [f], action: "confirm" }));
    expect(await stale()).toEqual([ids[3]]);
    await E.DB.prepare("UPDATE photos SET enrich_status = 'queued' WHERE id = ?").bind(ids[0]).run();
    await call(`/api/photos/${ids[0]}`, json(u, { note: "Easter" }, "PATCH"));
    expect(await stale()).toEqual([]);
  });

  it("re-check queues by ids, batch or stale flag; never a back, a discarded photo or one running", async () => {
    const b = await newBatch("");
    const ids = await mkPhotos(5, { batch: b.id, status: "done" });
    const reset = () => E.DB.prepare("UPDATE photos SET enrich_status = 'done' WHERE enrich_status = 'queued'").run();
    await E.DB.batch([
      E.DB.prepare("UPDATE photos SET back_of = ? WHERE id = ?").bind(ids[0], ids[1]),
      E.DB.prepare("UPDATE photos SET discarded = 1 WHERE id = ?").bind(ids[2]),
      E.DB.prepare("UPDATE photos SET enrich_status = 'running' WHERE id = ?").bind(ids[3]),
      E.DB.prepare("UPDATE photos SET enrich_stale = 1 WHERE id IN (?, ?)").bind(ids[3], ids[4]),
    ]);
    const post = async (body: unknown) => call("/api/enrich", json(await asUser(), body));
    expect(await (await post({ photo_ids: ids })).json()).toEqual({ queued: 2 });
    expect(await statuses(ids)).toEqual(["queued", "done", "done", "running", "queued"]);
    await reset();
    expect(await (await post({ batch_id: b.id })).json()).toEqual({ queued: 2 });
    await reset();
    expect(await (await post({ stale: true })).json()).toEqual({ queued: 1 });
    expect((await post({})).status).toBe(400);
    expect((await post({ stale: true, batch_id: b.id })).status).toBe(400);
    expect((await post({ photo_ids: Array(501).fill(ids[0]) })).status).toBe(400);
    expect((await post({ batch_id: "nope" })).status).toBe(404);
  });
});

describe("M3 lists", () => {
  it("list items carry the shown caption, a date label and the enrichment status; completing a front queues it; a back leaves the queue", async () => {
    const id = await photo();
    expect((await row(id)).enrich_status).toBe("queued");
    await addDate(id, "date_earliest", "1990-01-01", "claude");
    await addDate(id, "date_latest", "1999-12-31", "claude");
    await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, 'caption', '\"Kids\"', 'claude', 'proposed', 0, 0)").bind(id).run();
    const item = async () => {
      const g = ((await (await call("/api/photos", { headers: await asUser() })).json()) as any).photos[0];
      const b = ((await (await call("/api/batches/unsorted/photos", { headers: await asUser() })).json()) as any).photos[0];
      expect(b).toMatchObject({ caption: g.caption, date_label: g.date_label, enrich_status: g.enrich_status });
      return [g.caption, g.date_label, g.enrich_status];
    };
    expect(await item()).toEqual(["Kids", "1990–1999", "queued"]);
    await editField(id, { field: "date_earliest", value: "1997-01-01" });
    await editField(id, { field: "date_latest", value: "1997-12-31" });
    expect(await item()).toEqual(["Kids", "1997", "queued"]);
    // one end at a time: equal to the other end is fine, past it is refused
    expect((await editField(id, { field: "date_earliest", value: "1997-12-31" })).status).toBe(200);
    expect((await editField(id, { field: "date_earliest", value: "1998-01-01" })).status).toBe(400);
    expect((await editField(id, { field: "date_latest", value: "1997-06-01" })).status).toBe(400);
    const back = await photo();
    await call(`/api/photos/${back}`, json(await asUser(), { back_of: id }, "PATCH"));
    expect((await row(back)).enrich_status).toBeNull();
  });
});

describe("M3 batch context is a starting guess", () => {
  it("an AI date inside the batch's range and an AI place that adds to the batch's show instead; outside, the batch shows", async () => {
    const [a, b] = await mkPhotos(2);
    const prior = (id: string, field: string, value: unknown) =>
      E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, ?, ?, 'batch_context', 'proposed', 0, 0)")
        .bind(id, field, JSON.stringify(value)).run();
    for (const id of [a, b]) {
      await prior(id, "date_earliest", "1990-01-01");
      await prior(id, "date_latest", "1999-12-31");
      await prior(id, "place", { name: null, city: "Monroe", state: "Arizona", country: null });
    }
    await enrichOnce([a, b], (id: string) => id === a
      ? { date_earliest: F("1997-01-01"), date_latest: F("1997-01-31"), place: F({ name: "Grandma's house", city: "Monroe", state: "Arizona", country: null }) }
      : { date_earliest: F("1985-01-01"), date_latest: F("1986-12-31"), place: F({ name: "Lake house", city: "Dalton", state: "Arizona", country: null }) });
    const da = await detail(a), db = await detail(b);
    expect([da.shown.date_earliest.value, da.shown.date_latest.value, da.shown.date_earliest.source]).toEqual(["1997-01-01", "1997-01-31", "claude"]);
    expect(da.shown.place).toMatchObject({ value: { name: "Grandma's house", city: "Monroe" }, source: "claude" });
    expect([db.shown.date_earliest.value, db.shown.date_earliest.source, db.shown.place.source]).toEqual(["1990-01-01", "batch_context", "batch_context"]);
  });
});

describe("M3 review fixes", () => {
  const userDate = (id: string, field: string, value: string) =>
    E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, ?, ?, 'user', 'proposed', 0, 0)")
      .bind(id, field, JSON.stringify(value)).run();
  const pendingFields = async (id: string) => (await detail(id)).pending.map((p: any) => [p.field, p.value]);

  it("dates show as one range: a lone end from a better source leaves the other end open, never reversed", async () => {
    const [a] = await mkPhotos(1);
    await enrichOnce([a], () => ({ date_earliest: F("1985-01-01"), date_latest: F("1988-12-31") }));
    await userDate(a, "date_latest", "1979-12-31");
    const d = await detail(a);
    expect([d.shown.date_earliest, d.shown.date_latest.value, d.year_lo, d.year_hi]).toEqual([undefined, "1979-12-31", 1979, 1979]);
    const items = ((await (await call("/api/photos", { headers: await asUser() })).json()) as any).photos;
    expect(items.find((p: any) => p.id === a).date_label).toBe("1979");
  });

  it("a batch range with an open end is refined by an AI range inside it, not held", async () => {
    const [a] = await mkPhotos(1);
    await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, 'date_earliest', '\"1990-01-01\"', 'batch_context', 'proposed', 0, 0)").bind(a).run();
    await enrichOnce([a], () => ({ date_earliest: F("1992-01-01"), date_latest: F("1995-12-31") }));
    const d = await detail(a);
    expect([d.shown.date_earliest.value, d.shown.date_latest.value, d.shown.date_earliest.source, d.pending]).toEqual(["1992-01-01", "1995-12-31", "claude", []]);
  });

  it("a failed apply leaves the job claimed and its photos running; posting again applies", async () => {
    const [a] = await mkPhotos(1);
    const j = (await claimKind("enrich"))!;
    const res = { model: "sonnet", photos: [{ id: a, fields: { caption: F("Kids") } }] };
    await E.DB.prepare("CREATE TRIGGER boom BEFORE INSERT ON assertions BEGIN SELECT RAISE(ABORT, 'boom'); END").run();
    expect((await result(j.id, j.claim_token, res)).status).toBe(500);
    const job = await E.DB.prepare("SELECT status, claim_token FROM jobs WHERE id = ?").bind(j.id).first() as any;
    expect([job.status, job.claim_token, ...(await statuses([a]))]).toEqual(["running", j.claim_token, "running"]);
    await E.DB.prepare("DROP TRIGGER boom").run();
    expect((await result(j.id, j.claim_token, res)).status).toBe(200);
    expect([...(await statuses([a])), (await detail(a)).shown.caption.value]).toEqual(["done", "Kids"]);
  });

  it("a place that drops a part of the shown place waits for confirmation", async () => {
    const [a] = await mkPhotos(1);
    await enrichOnce([a], () => ({ place: F({ name: "Lake house", city: "Dalton", state: "Arizona", country: null }) }));
    const vaguer = { name: null, city: "Dalton", state: "Arizona", country: null };
    await enrichOnce([a], () => ({ place: F(vaguer) }));
    expect([(await detail(a)).shown.place.value.name, await pendingFields(a)]).toEqual(["Lake house", [["place", vaguer]]]);
  });

  it("new information during a run keeps the photo stale after its result; a flag from before the run clears", async () => {
    const [a, b] = await mkPhotos(2);
    await E.DB.prepare("UPDATE photos SET enrich_stale = 1").run();
    const j = (await claimKind("enrich"))!;
    await call(`/api/photos/${a}`, json(await asUser(), { note: "Christmas" }, "PATCH"));
    await result(j.id, j.claim_token, { model: "sonnet", photos: [{ id: a, fields: {} }, { id: b, fields: {} }] });
    const { results } = await E.DB.prepare("SELECT enrich_status, enrich_stale FROM photos WHERE id IN (?, ?) ORDER BY seq").bind(a, b).all() as any;
    expect(results.map((r: any) => [r.enrich_status, r.enrich_stale])).toEqual([["done", 1], ["done", 0]]);
  });

  it("a value kept over once is not asked about again; dates as a pair", async () => {
    const [a] = await mkPhotos(1);
    await enrichOnce([a], () => ({ category: F("candid people"), date_earliest: F("1990-01-01"), date_latest: F("1990-12-31") }));
    const second = () => ({ category: F("posed group"), date_earliest: F("1970-01-01"), date_latest: F("1979-12-31") });
    await enrichOnce([a], second);
    const ids = (await detail(a)).pending.map((p: any) => p.assertion_id);
    await call("/api/changes", json(await asUser(), { assertion_ids: ids, action: "keep" }));
    await enrichOnce([a], second);
    expect(await pendingFields(a)).toEqual([]);
    await enrichOnce([a], () => ({ category: F("portrait"), date_earliest: F("1970-01-01"), date_latest: F("1975-12-31") }));
    expect(await pendingFields(a)).toEqual([["category", "portrait"], ["date_earliest", "1970-01-01"], ["date_latest", "1975-12-31"]]);
  });
});

// ---- M4 albums and sharing ----

const mkUser = (email: string, role = "member", personId: string | null = null) =>
  E.DB.prepare("INSERT INTO users (email, role, person_id, created_at) VALUES (?, ?, ?, 0)").bind(email, role, personId).run();
async function mkAlbum(photoIds: string[], title = "Summer") {
  return ((await (await call("/api/albums", json(await asUser(), { title, photo_ids: photoIds }))).json()) as any).album;
}
async function mkShare(body: Record<string, unknown>, email = "neil@example.com") {
  const r = await call("/api/shares", json(await asUser(email), body));
  const out = (await r.json()) as any;
  return { ...out, http: r.status, path: out.url ? new URL(out.url).pathname : "", token: out.url?.split("/s/")[1] };
}
const pub = (path: string) => call(path);
const shownOn = async (path: string) => [...(await (await pub(path)).text()).matchAll(/\/img\/thumb\/([0-9A-Z]{26})/g)].map((m) => m[1]);
const setPref = async (personId: string, egress_pref: string | null, email = "neil@example.com") =>
  call(`/api/people/${personId}`, json(await asUser(email), { egress_pref }, "PATCH"));
const auditActions = async () => ((await E.DB.prepare("SELECT action FROM audit_log ORDER BY id").all()).results as any[]).map((r) => r.action);

describe("M4 albums", () => {
  it("batch albums are virtual and follow the batch; manual albums take photos in order; batch albums cannot be edited", async () => {
    const a = await photo(); const b = await photo();
    const u = await asUser();
    const al = await mkAlbum([b, a]);
    expect(al).toMatchObject({ title: "Summer", kind: "manual", batch_id: null });
    const list = ((await (await call("/api/albums", { headers: u })).json()) as any).albums;
    expect(list.map((x: any) => [x.id, x.kind, x.photo_count])).toEqual([[al.id, "manual", 2], ["batch:unsorted", "batch", 2]]);
    expect(list[0].cover).toEqual({ id: b, copies_v: 1, rotation: 0, sensitive: false });
    const got = (await (await call(`/api/albums/${al.id}`, { headers: u })).json()) as any;
    expect(got.photos.map((p: any) => p.id)).toEqual([b, a]);
    expect(got.photos[0]).toMatchObject({ copies_v: 1, rotation: 0, caption: null, date_label: null, egress: "allowed" });
    expect(((await (await call("/api/albums/batch:unsorted", { headers: u })).json()) as any).photos.map((p: any) => p.id)).toEqual([a, b]);
    expect(await (await call(`/api/albums/${al.id}/photos`, json(u, { photo_ids: [b], remove: true }))).json()).toEqual({ count: 1, photo_count: 1 });
    expect((await call(`/api/albums/${al.id}/photos`, json(u, { photo_ids: [newId()] }))).status).toBe(400);
    expect((await call("/api/albums/batch:unsorted", { method: "DELETE", headers: u })).status).toBe(400);
    expect((await call("/api/albums/batch:unsorted/photos", json(u, { photo_ids: [a] }))).status).toBe(400);
    expect((await call(`/api/albums/${al.id}`, { method: "DELETE", headers: u })).status).toBe(200);
    expect((await call(`/api/albums/${al.id}`, { headers: u })).status).toBe(404);
  });
});

describe("M4 share links", () => {
  it("acceptance: a photo with a 'never' person does not appear through its album's link, and its images 404", async () => {
    const ok = await photo(); const hidden = await photo();
    const kat = await mkPerson("Kathleen");
    await setPref(kat.id, "never");
    await mkFace(hidden, { status: "confirmed", person_id: kat.id });
    await call(`/api/photos/${ok}`, json(await asUser(), { caption: "<script>x</script> & co" }, "PATCH"));
    const s = await mkShare({ target_type: "album", target_id: "batch:unsorted" });
    expect(s.share).toMatchObject({ visible: 1, pending: 0, blocked: 1, allow_download: false, title: "Unsorted" });
    const res = await pub(s.path);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect([...html.matchAll(/\/img\/thumb\/([0-9A-Z]{26})/g)].map((m) => m[1])).toEqual([ok]);
    expect(html).not.toContain(hidden);
    expect(html).not.toContain("Kathleen");
    expect(html).not.toContain("<script>x");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt; &amp; co");
    expect((await pub(`${s.path}/img/thumb/${ok}`)).status).toBe(200);
    expect((await pub(`${s.path}/img/web/${hidden}`)).status).toBe(404);
  });

  it("acceptance: an 'ask me' person sees a pending request and can deny or approve; approving shows the photo", async () => {
    const tanya = await mkPerson("Tanya");
    await mkUser("tanya@example.com", "member", tanya.id); // linked, so the default is 'ask'
    const p1 = await photo(); const p2 = await photo();
    for (const p of [p1, p2]) await mkFace(p, { status: "confirmed", person_id: tanya.id });
    const al = await mkAlbum([p1, p2], "Beach");
    const s = await mkShare({ target_type: "album", target_id: al.id });
    expect(s.share).toMatchObject({ visible: 0, pending: 2, blocked: 0 });
    expect(await shownOn(s.path)).toEqual([]);
    expect(((await (await call("/api/review", { headers: await asUser("tanya@example.com") })).json()) as any).totals.requests).toBe(2);
    const reqs = ((await (await call("/api/requests", { headers: await asUser("tanya@example.com") })).json()) as any).requests;
    expect(reqs.length).toBe(2); // one per photo, reused on the page view above
    expect(reqs[0]).toMatchObject({ person: { id: tanya.id, name: "Tanya" }, purpose: "share", share_title: "Beach", requested_by: "neil@example.com" });
    const r1 = reqs.find((r: any) => r.photo.id === p1), r2 = reqs.find((r: any) => r.photo.id === p2);
    const t = await asUser("tanya@example.com");
    expect((await call(`/api/requests/${r1.id}`, json(t, { decision: "approve" }))).status).toBe(200);
    expect((await call(`/api/requests/${r2.id}`, json(t, { decision: "deny" }))).status).toBe(200);
    expect((await call(`/api/requests/${r2.id}`, json(t, { decision: "approve" }))).status).toBe(409);
    expect(await shownOn(s.path)).toEqual([p1]);
    expect((await pub(`${s.path}/img/web/${p1}`)).status).toBe(200);
    const eg = (await (await call(`/api/photos/${p2}/egress`, { headers: t })).json()) as any;
    expect(eg).toEqual({ state: "blocked", people: [{ person_id: tanya.id, name: "Tanya", pref: "ask", pref_is_default: true, override: "deny", decision: "deny", can_edit: true }] });
    expect(((await (await call("/api/requests", { headers: t })).json()) as any).requests).toEqual([]);
    expect(await auditActions()).toEqual(["share_create", "request_decision", "request_decision"]);
  });

  it("acceptance: revoking stops the page and images at once, with the same 404 as an unknown token", async () => {
    const p = await photo();
    const s = await mkShare({ target_type: "photo", target_id: p });
    expect((await pub(s.path)).status).toBe(200);
    expect((await call(`/api/shares/${s.share.id}/revoke`, { method: "POST", headers: await asUser() })).status).toBe(200);
    const gone = await pub(s.path);
    const unknown = await pub(`/s/${"A".repeat(22)}`);
    expect([gone.status, unknown.status]).toEqual([404, 404]);
    expect(await gone.text()).toBe(await unknown.text());
    expect((await pub(`${s.path}/img/thumb/${p}`)).status).toBe(404);
    expect(await auditActions()).toEqual(["share_create", "share_revoke"]);
  });

  it("suggested and auto faces block; unknown and ignored faces do not", async () => {
    const kat = await mkPerson("Kat");
    await setPref(kat.id, "never");
    const sug = await photo(); const auto = await photo(); const plain = await photo();
    await mkFace(sug, { status: "suggested", person_id: kat.id, match_score: 0.5 });
    await mkFace(auto, { status: "auto", person_id: kat.id, match_score: 0.9 });
    await mkFace(plain, { status: "unknown" });
    await mkFace(plain, { x: 0.6, status: "ignored" });
    const s = await mkShare({ target_type: "album", target_id: "batch:unsorted" });
    expect(await shownOn(s.path)).toEqual([plain]);
  });

  it("a preference change applies to an existing link at once", async () => {
    const kat = await mkPerson("Kat");
    const p = await photo();
    await mkFace(p, { status: "confirmed", person_id: kat.id });
    const s = await mkShare({ target_type: "album", target_id: "batch:unsorted" });
    expect(await shownOn(s.path)).toEqual([p]); // no account, so the default is 'allow'
    await setPref(kat.id, "never");
    expect(await shownOn(s.path)).toEqual([]);
    expect((await pub(`${s.path}/img/thumb/${p}`)).status).toBe(404);
    await setPref(kat.id, null);
    expect(await shownOn(s.path)).toEqual([p]);
  });

  it("expired links 404; expiry is 1..365 days, default 30", async () => {
    const p = await photo();
    const s = await mkShare({ target_type: "photo", target_id: p });
    expect(s.share.expires_at - s.share.created_at).toBe(30 * 86_400_000);
    for (const expires_days of [0, 366, 1.5]) expect((await mkShare({ target_type: "photo", target_id: p, expires_days })).http).toBe(400);
    await E.DB.prepare("UPDATE shares SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, s.share.id).run();
    expect((await pub(s.path)).status).toBe(404);
  });

  it("the token is not stored in plain text, only its SHA-256", async () => {
    const p = await photo();
    const s = await mkShare({ target_type: "photo", target_id: p });
    expect(s.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const row = await E.DB.prepare("SELECT * FROM shares WHERE id = ?").bind(s.share.id).first();
    expect(row.token_hash).toBe(await sha(new TextEncoder().encode(s.token)));
    expect(JSON.stringify(row)).not.toContain(s.token);
    expect(JSON.stringify(((await (await call("/api/shares", { headers: await asUser() })).json()) as any).shares)).not.toContain(s.token);
  });

  it("/s/ works without Access headers and is never cached, while /api/shares still refuses; views are counted", async () => {
    const p = await photo();
    const s = await mkShare({ target_type: "photo", target_id: p });
    const r = await pub(s.path);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await pub(`/s/${"A".repeat(22)}`)).headers.get("Cache-Control")).toBe("private, no-store");
    expect((await pub(`${s.path}/img/web/${p}`)).headers.get("Cache-Control")).toBe("private, no-store");
    expect((await call("/api/shares")).status).toBe(401);
    expect((await call("/api/shares", json({}, { target_type: "photo", target_id: p }))).status).toBe(401);
    expect(await E.DB.prepare("SELECT view_count FROM shares WHERE id = ?").bind(s.share.id).first()).toEqual({ view_count: 1 });
  });

  it("a token over the rate limit gets 429", async () => {
    const p = await photo();
    const s = await mkShare({ target_type: "photo", target_id: p });
    const key = await sha256Text(`${await sha256Text(s.token)}|`);
    await E.DB.prepare("INSERT INTO share_hits (key, minute, count) VALUES (?, ?, ?)").bind(key, Math.floor(Date.now() / 60_000), RATE_LIMIT).run();
    expect((await pub(s.path)).status).toBe(429);
  });

  it("viewing an original in the app (?view=1) makes no requests, is audited as a view, and still honours never (#34)", async () => {
    const tanya = await mkPerson("Tanya");
    await mkUser("tanya@example.com", "member", tanya.id);
    const p = await photo();
    await mkFace(p, { status: "confirmed", person_id: tanya.id });
    const u = await asUser();
    expect((await call(`/img/original/${p}?view=1`, { headers: u })).status).toBe(200);
    await setPref(tanya.id, "never", "tanya@example.com");
    expect((await call(`/img/original/${p}?view=1`, { headers: u })).status).toBe(403);
    expect((await call(`/img/original/${p}`, { headers: u })).status).toBe(403);
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM egress_requests").first("n")).toBe(0);
    expect(await auditActions()).toContain("view_original");
    expect(await auditActions()).not.toContain("download");
  });

  it("originals are gated by egress for members and need allow_download on a link", async () => {
    const tanya = await mkPerson("Tanya");
    await mkUser("tanya@example.com", "member", tanya.id);
    const p = await photo();
    const u = await asUser();
    expect((await call(`/img/original/${p}`, { headers: u })).status).toBe(200);
    await mkFace(p, { status: "confirmed", person_id: tanya.id });
    const pending = await call(`/img/original/${p}`, { headers: u });
    expect(pending.status).toBe(403);
    expect(((await pending.json()) as any).state).toBe("pending");
    expect(await E.DB.prepare("SELECT purpose, requested_by FROM egress_requests").all().then((r: any) => r.results)).toEqual([{ purpose: "download", requested_by: "neil@example.com" }]);
    await setPref(tanya.id, "never", "tanya@example.com");
    expect(((await (await call(`/img/original/${p}`, { headers: u })).json()) as any).state).toBe("blocked");
    await call(`/api/photos/${p}/egress`, json(await asUser("tanya@example.com"), { person_id: tanya.id, decision: "allow" }, "PUT"));
    expect((await call(`/img/original/${p}`, { headers: u })).status).toBe(200);
    const noDl = await mkShare({ target_type: "photo", target_id: p });
    expect((await pub(`${noDl.path}/img/original/${p}`)).status).toBe(404);
    const dl = await mkShare({ target_type: "photo", target_id: p, allow_download: true });
    expect((await pub(dl.path)).status).toBe(200);
    expect((await pub(`${dl.path}/img/original/${p}`)).status).toBe(200);
    expect(await auditActions()).toEqual(["download", "egress_pref", "egress_override", "download", "share_create", "share_create", "download"]);
  });

  it("only the linked user, the steward or an admin can set a preference, an override or decide; only the creator or an admin revokes", async () => {
    const tanya = await mkPerson("Tanya"); const gran = await mkPerson("Gran");
    await mkUser("tanya@example.com", "member", tanya.id);
    await mkUser("milo@example.com");
    const [t, m] = [await asUser("tanya@example.com"), await asUser("milo@example.com")];
    expect((await setPref(tanya.id, "never", "milo@example.com")).status).toBe(403);
    expect((await call(`/api/people/${tanya.id}`, json(m, { notes: "still fine" }, "PATCH"))).status).toBe(200);
    expect((await setPref(tanya.id, "allow", "tanya@example.com")).status).toBe(200);
    expect((await setPref(gran.id, "ask", "milo@example.com")).status).toBe(403);
    expect((await call(`/api/people/${gran.id}`, json(await asUser(), { steward_email: "Milo@Example.com" }, "PATCH"))).status).toBe(200);
    const g = (await (await call(`/api/people/${gran.id}`, { headers: m })).json()) as any;
    expect(g).toMatchObject({ egress_pref: null, effective_pref: "allow", steward_email: "milo@example.com", can_edit_egress: true });
    expect((await setPref(gran.id, "ask", "milo@example.com")).status).toBe(200);
    expect((await call(`/api/people/${gran.id}`, json(await asUser(), { steward_email: "nobody@example.com" }, "PATCH"))).status).toBe(400);
    const p = await photo();
    await mkFace(p, { status: "confirmed", person_id: gran.id });
    expect((await call(`/api/photos/${p}/egress`, json(t, { person_id: gran.id, decision: "allow" }, "PUT"))).status).toBe(403);
    const s = await mkShare({ target_type: "photo", target_id: p }, "tanya@example.com");
    const req = (await E.DB.prepare("SELECT id FROM egress_requests").first()) as any;
    expect((await call(`/api/requests/${req.id}`, json(t, { decision: "approve" }))).status).toBe(403);
    expect(((await (await call("/api/requests", { headers: t })).json()) as any).requests).toEqual([]);
    expect((await call(`/api/shares/${s.share.id}/revoke`, { method: "POST", headers: m })).status).toBe(403);
    expect(((await (await call("/api/shares", { headers: m })).json()) as any).shares).toEqual([]);
    expect(((await (await call("/api/shares", { headers: await asUser() })).json()) as any).shares.length).toBe(1);
    expect((await call(`/api/requests/${req.id}`, json(m, { decision: "approve" }))).status).toBe(200);
    expect((await call(`/api/shares/${s.share.id}/revoke`, { method: "POST", headers: t })).status).toBe(200);
  });
});

describe("M4 security review fixes", () => {
  it("a member cannot link themselves to someone else's person to decide for them", async () => {
    const tanya = await mkPerson("Tanya");
    await mkUser("tanya@example.com", "member", tanya.id);
    await mkUser("milo@example.com");
    expect((await call("/api/users/me", json(await asUser("milo@example.com"), { person_id: tanya.id }, "PATCH"))).status).toBe(403);
    expect((await setPref(tanya.id, "allow", "milo@example.com")).status).toBe(403);
  });

  it("an IP over its limit gets 429 before any token lookup, whatever the token", async () => {
    await E.DB.prepare("INSERT INTO share_hits (key, minute, count) VALUES (?, ?, ?)")
      .bind(await sha256Text("ip|"), Math.floor(Date.now() / 60_000), IP_RATE_LIMIT).run();
    expect((await pub(`/s/${"B".repeat(22)}`)).status).toBe(429);
  });

  it("a back's original follows its front's egress", async () => {
    const kat = await mkPerson("Kat");
    await setPref(kat.id, "never");
    const front = await photo(); const back = await photo();
    await call(`/api/photos/${back}`, json(await asUser(), { back_of: front }, "PATCH"));
    await mkFace(front, { status: "confirmed", person_id: kat.id });
    const r = await call(`/img/original/${back}`, { headers: await asUser() });
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).state).toBe("blocked");
  });

  it("two deciders racing on one request: one wins, the other gets 409, one override and one audit row", async () => {
    const gran = await mkPerson("Gran");
    await setPref(gran.id, "ask");
    const p = await photo();
    await mkFace(p, { status: "confirmed", person_id: gran.id });
    await mkShare({ target_type: "photo", target_id: p });
    const req = (await E.DB.prepare("SELECT id FROM egress_requests").first()) as any;
    const u = await asUser();
    const [a, b] = await Promise.all([call(`/api/requests/${req.id}`, json(u, { decision: "approve" })), call(`/api/requests/${req.id}`, json(u, { decision: "deny" }))]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? "allow" : "deny";
    expect((await E.DB.prepare("SELECT decision FROM egress_overrides").all()).results).toEqual([{ decision: winner }]);
    expect((await auditActions()).filter((x) => x === "request_decision").length).toBe(1);
  });

  it("only an album's creator or an admin deletes it, and its revoked links are audited", async () => {
    await mkUser("milo@example.com");
    await mkUser("tanya@example.com");
    const al = ((await (await call("/api/albums", json(await asUser("milo@example.com"), { title: "Mine", photo_ids: [await photo()] }))).json()) as any).album;
    const s = await mkShare({ target_type: "album", target_id: al.id }, "milo@example.com");
    expect((await call(`/api/albums/${al.id}`, { method: "DELETE", headers: await asUser("tanya@example.com") })).status).toBe(403);
    expect((await call(`/api/albums/${al.id}`, { method: "DELETE", headers: await asUser("milo@example.com") })).status).toBe(200);
    expect((await E.DB.prepare("SELECT target_id FROM audit_log WHERE action = 'share_revoke'").all()).results).toEqual([{ target_id: s.share.id }]);
    expect((await pub(s.path)).status).toBe(404);
  });
});

describe("keyword search", () => {
  it("every word must match captions, people, notes or years; signed-out callers are refused", async () => {
    const [a, b, c2] = await mkPhotos(3);
    await call(`/api/photos/${a}`, json(await asUser(), { caption: "Kids on the dock at the lake" }, "PATCH"));
    await call(`/api/photos/${b}`, json(await asUser(), { caption: "Birthday cake at the lake house" }, "PATCH"));
    await editField(a, { field: "date_earliest", value: "1985-06-01" });
    await editField(a, { field: "date_latest", value: "1985-08-31" });
    const kat = await mkPerson("Kat", { full_name: "Kat Rollins" });
    await mkFace(b, { status: "confirmed", person_id: kat.id });
    await E.DB.prepare("UPDATE photos SET note = 'grandma took this' WHERE id = ?").bind(c2).run();
    const find = async (q: string) => ((await (await call(`/api/search?q=${encodeURIComponent(q)}`, { headers: await asUser() })).json()) as any).photos.map((p: any) => p.id).sort();
    expect(await find("lake")).toEqual([a, b].sort());
    expect(await find("LAKE dock")).toEqual([a]);
    expect(await find("rollins lake")).toEqual([b]);
    expect(await find("1985")).toEqual([a]);
    expect(await find("1980s lake")).toEqual([a]);
    expect(await find("1990s")).toEqual([]);
    expect(await find("grandma")).toEqual([c2]);
    expect(await find("   ")).toEqual([]);
    const hit = ((await (await call(`/api/search?q=dock`, { headers: await asUser() })).json()) as any).photos[0];
    expect(hit).toMatchObject({ id: a, caption: "Kids on the dock at the lake", date_label: "1985" });
    expect((await call("/api/search?q=lake")).status).toBe(401);
  });
});

describe("stars and filter chips (#37)", () => {
  beforeEach(async () => { await E.DB.exec("DELETE FROM stars;"); });
  const star = async (id: string, starred: unknown, email = "neil@example.com") =>
    call(`/api/photos/${id}/star`, json(await asUser(email), { starred }, "PUT"));

  it("a star is per user, shows on the photo, and can be taken off", async () => {
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('kat@example.com', 'member', 0)").run();
    const [a] = await mkPhotos(1);
    expect((await detail(a)).starred).toBe(false);
    expect(await (await star(a, true)).json()).toEqual({ starred: true });
    expect((await star(a, true)).status).toBe(200); // starring twice is fine
    expect((await detail(a)).starred).toBe(true);
    const katDetail = await (await call(`/api/photos/${a}`, { headers: await asUser("kat@example.com") })).json() as any;
    expect(katDetail.starred).toBe(false);
    await star(a, false);
    expect((await detail(a)).starred).toBe(false);
    expect((await star(a, "yes")).status).toBe(400);
    expect((await star("0".repeat(26), true)).status).toBe(404);
    expect((await call(`/api/photos/${a}/star`, { method: "PUT", body: "{}" })).status).toBe(401);
  });

  it("starred, unnamed faces, a person and a decade each narrow the search and combine with words", async () => {
    const [a, b, c2, d] = await mkPhotos(4);
    await call(`/api/photos/${a}`, json(await asUser(), { caption: "At the lake" }, "PATCH"));
    await call(`/api/photos/${b}`, json(await asUser(), { caption: "Lake house" }, "PATCH"));
    await star(a, true);
    await star(c2, true);
    await mkFace(b, { status: "unknown" });
    await mkFace(d, { status: "suggested", person_id: (await mkPerson("Sal")).id, match_score: 0.6 });
    const kat = await mkPerson("Kat");
    await mkFace(c2, { status: "confirmed", person_id: kat.id });
    await mkFace(d, { status: "suggested", person_id: kat.id, match_score: 0.6 }); // a guess is not a match for the person filter
    await editField(b, { field: "date_earliest", value: "1984-01-01" });
    await editField(b, { field: "date_latest", value: "1991-12-31" });
    await editField(c2, { field: "date_earliest", value: "1975-07-04" });
    const find = async (qs: string) => {
      const r = await call(`/api/search?${qs}`, { headers: await asUser() });
      expect(r.status).toBe(200);
      return ((await r.json()) as any).photos.map((p: any) => p.id).sort();
    };
    expect(await find("starred=1")).toEqual([a, c2].sort());
    expect(await find("starred=1&q=lake")).toEqual([a]);
    expect(await find("unnamed=1")).toEqual([b, d].sort());
    expect(await find("unnamed=1&q=lake")).toEqual([b]);
    expect(await find(`person=${kat.id}`)).toEqual([c2]);
    expect(await find("decade=1980")).toEqual([b]);
    expect(await find("decade=1990&unnamed=1")).toEqual([b]);
    expect(await find("decade=1970&starred=1")).toEqual([c2]);
    expect(await find("decade=2000")).toEqual([]);
    expect((await call("/api/search?decade=1985", { headers: await asUser() })).status).toBe(400);
    expect((await call("/api/search?person=nope", { headers: await asUser() })).status).toBe(400);
  });
});

// ---- M5: places, events and "I remembered something" ----

const THORNTON = { name: "the Thornton house", city: "Thornton", state: "Arizona", country: "US" };
/** A batch whose priors give its photos a place (linked to a record) and a date range. */
async function placedBatch(place: unknown = THORNTON, lo = "1972-01-01", hi = "1975-12-31", count = 2) {
  const b = await newBatch("", `Box ${++n}`);
  const ids = await mkPhotos(count, { batch: b.id, status: null });
  const priors = { ...PRIORS, people: [], place, date_earliest: lo, date_latest: hi };
  expect((await call(`/api/batches/${b.id}`, json(await asUser(), { priors }, "PATCH"))).status).toBe(200);
  return { batch: b.id, ids };
}
const shownPlace = async (id: string) => (await detail(id)).shown.place;
const placeRows = () => E.DB.prepare("SELECT * FROM places ORDER BY created_at, id").all().then((r: any) => r.results);
const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
  call(path, body === undefined ? { headers: await asUser() } : json(await asUser(), body, method));
const apiJson = async (path: string, body?: unknown, method?: string) => (await (await api(path, body, method)).json()) as any;
/** Write a note, run its parse_note job with these proposals, and return the note (status ready). */
async function noteWith(target_type: string, target_id: string, text: string, proposals: unknown[]) {
  const n = await apiJson("/api/notes", { target_type, target_id, text });
  expect(n.status).toBe("parsing");
  const j = (await claimKind("parse_note"))!;
  expect(j.payload).toEqual({ note_id: n.id });
  const r = await result(j.id, j.claim_token, { proposals });
  expect(await r.json()).toEqual({ ok: true, applied: true });
  return apiJson(`/api/notes/${n.id}`);
}

describe("M5 migration backfill", () => {
  it("one place per name+city+state and one event per text among live values; photos and batch priors link to them", async () => {
    const [a, b, c2, d] = await mkPhotos(4, { status: null });
    const ins = (id: string, field: string, value: unknown, source = "claude", status = "proposed", locked = 0) =>
      E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, ?, ?, ?, ?, ?, 0)")
        .bind(id, field, JSON.stringify(value), source, status, locked).run();
    await ins(a, "place", { name: "The house", city: "Thornton", state: "Arizona", country: "US" }, "batch_context");
    await ins(b, "place", { name: " the HOUSE ", city: "thornton", state: "arizona", country: null });
    await ins(c2, "place", { name: null, city: "Monroe", state: "Arizona", country: null });
    await ins(d, "place", { name: null, city: null, state: "Arizona", country: null }); // nothing to link by
    await ins(d, "place", { name: "Gone", city: "X", state: null, country: null }, "claude", "superseded");
    await ins(a, "event", " Christmas ");
    await ins(b, "event", "christmas", "user", "accepted", 1);
    const bt = await newBatch("", "Thornton");
    await E.DB.prepare("UPDATE batches SET priors = ? WHERE id = ?").bind(JSON.stringify({ ...PRIORS, place: { name: "the house", city: "Thornton", state: "Arizona", country: "US" } }), bt.id).run();
    const backfill = migration10.split("-- ---- backfill ----")[1].split(/;\s*\n/).map((x) => x.replace(/^\s*--.*$/gm, "").trim()).filter(Boolean);
    for (const stmt of backfill) await E.DB.prepare(stmt).run();

    const places = await E.DB.prepare("SELECT name, city, state, country, status FROM places ORDER BY name").all().then((r: any) => r.results);
    expect(places).toEqual([
      { name: null, city: "Monroe", state: "Arizona", country: null, status: "proposed" },
      { name: "The house", city: "Thornton", state: "Arizona", country: "US", status: "confirmed" }, // the batch_context value ranks first
    ]);
    expect(await E.DB.prepare("SELECT name, status FROM events").all().then((r: any) => r.results)).toEqual([{ name: "christmas", status: "confirmed" }]);
    const refs = await E.DB.prepare("SELECT subject_id, field, status, ref_id FROM assertions ORDER BY id").all().then((r: any) => r.results);
    const house = (await E.DB.prepare("SELECT id FROM places WHERE name = 'The house'").first()).id;
    expect(refs.map((r: any) => r.ref_id !== null)).toEqual([true, true, true, false, false, true, true]);
    expect([refs[0].ref_id, refs[1].ref_id]).toEqual([house, house]);
    expect(JSON.parse((await E.DB.prepare("SELECT priors FROM batches WHERE id = ?").bind(bt.id).first()).priors).place.place_id).toBe(house);
    expect((await shownPlace(b)).value).toEqual({ name: "The house", city: "Thornton", state: "Arizona", country: "US", address: null, place_id: house });
    expect((await detail(a)).shown.event).toMatchObject({ value: "christmas", ref_id: expect.any(String) });
  });
});

describe("M5 linking new values to records", () => {
  it("a place links only when name or alias, city and state all agree; Claude's new places are proposals; a person's typing confirms", async () => {
    const t = await placedBatch();
    const other = await placedBatch({ ...THORNTON, name: "The THORNTON house ", city: " thornton", state: "ARIZONA", country: null });
    const mobile = await placedBatch({ ...THORNTON, city: "Monroe" });
    const noState = await placedBatch({ ...THORNTON, state: null });
    let places = await placeRows();
    expect(places.map((p: any) => [p.city, p.state])).toEqual([["Thornton", "Arizona"], ["Monroe", "Arizona"], ["Thornton", null]]);
    const [theo, mob, theoNoState] = places.map((p: any) => p.id);
    expect((await shownPlace(other.ids[0])).ref_id).toBe(theo);
    expect([(await shownPlace(mobile.ids[0])).ref_id, (await shownPlace(noState.ids[0])).ref_id]).toEqual([mob, theoNoState]);
    expect(JSON.parse((await E.DB.prepare("SELECT priors FROM batches WHERE id = ?").bind(t.batch).first()).priors).place.place_id).toBe(theo);

    // Claude's new place is a proposal; a person typing the same name, city and state confirms it
    const [x, y] = await mkPhotos(2);
    const pier = { name: "Dawlish Island pier", city: "Monroe", state: "Arizona", country: null };
    await enrichOnce([x], () => ({ place: F(pier) }));
    const pierRec = (await placeRows())[3];
    expect([pierRec.name, pierRec.status]).toEqual(["Dawlish Island pier", "proposed"]);
    expect((await editField(y, { field: "place", value: { ...pier, name: "dawlish island PIER" } })).status).toBe(200);
    expect((await getPlaceRow(pierRec.id)).status).toBe("confirmed");
    // an alias stands for the name
    await api(`/api/places/${theo}`, { aliases: ["Grandma's place"] }, "PATCH");
    await editField(y, { field: "place", value: { name: "grandma's place", city: "Thornton", state: "Arizona", country: null } });
    expect(await shownPlace(y)).toMatchObject({ ref_id: theo, locked: true, value: { name: "the Thornton house", city: "Thornton" } });
    // or pick the record itself
    expect((await editField(y, { field: "place", place_id: mob })).status).toBe(200);
    expect((await shownPlace(y)).ref_id).toBe(mob);
    expect((await editField(y, { field: "place", place_id: "0".repeat(26) })).status).toBe(400);
    expect((await editField(y, { field: "place", place_id: mob, value: THORNTON })).status).toBe(400);
    // a per-photo note's facts link by the same rule
    await call(`/api/photos/${x}`, json(await asUser(), { note: "Easter at the pier" }, "PATCH"));
    const j = (await claim())!;
    await result(j.id, j.claim_token, { ...PRIORS, people: [], place: { name: "Dawlish island pier", city: "Monroe", state: "Arizona", country: null }, event: null });
    expect((await E.DB.prepare("SELECT ref_id FROM assertions WHERE subject_id = ? AND field = 'place' AND source = 'user'").bind(x).first()).ref_id).toBe(pierRec.id);
  });

  it("review: a value never links to a record that would hide or add a city or state; Springfield IL is not Springfield MO", async () => {
    const [a, b, c2, d] = await mkPhotos(4);
    await editField(a, { field: "place", value: { name: "First Baptist", city: null, state: null, country: null } });
    await editField(b, { field: "place", value: { name: "First Baptist", city: "Monroe", state: null, country: null } });
    expect((await shownPlace(b)).value).toMatchObject({ name: "First Baptist", city: "Monroe" }); // the locked city shows
    await editField(c2, { field: "place", value: { name: "Springfield", city: "Springfield", state: "IL", country: null } });
    await editField(d, { field: "place", value: { name: "Springfield", city: "Springfield", state: "MO", country: null } });
    expect([(await shownPlace(c2)).value.state, (await shownPlace(d)).value.state]).toEqual(["IL", "MO"]);
    expect((await placeRows()).length).toBe(4);
  });

  it("review: a place with only a name links within its batch, never to the same name in another batch", async () => {
    const home = { name: "Home", city: null, state: null, country: null };
    const one = await placedBatch(home);
    const two = await placedBatch(home);
    const [r1, r2] = (await placeRows()).map((p: any) => p.id);
    expect([(await shownPlace(one.ids[0])).ref_id, (await shownPlace(one.ids[1])).ref_id, (await shownPlace(two.ids[0])).ref_id]).toEqual([r1, r1, r2]);
    const [late] = await mkPhotos(1, { batch: two.batch });
    await enrichOnce([late], () => ({ place: F({ name: "home", city: null, state: null, country: null }) }));
    expect((await E.DB.prepare("SELECT ref_id FROM assertions WHERE subject_id = ? AND source = 'claude'").bind(late).first()).ref_id).toBe(r2);
  });

  it("review: an event links within its batch or when its dates overlap the photo's, else it is a new event; a pick by id is kept", async () => {
    const one = await placedBatch(THORNTON, "1973-01-01", "1973-12-31");
    const two = await placedBatch(THORNTON, "1985-01-01", "1985-12-31");
    await editField(one.ids[0], { field: "event", value: "Christmas" });
    await editField(one.ids[1], { field: "event", value: "christmas" });
    await editField(two.ids[0], { field: "event", value: "Christmas" });
    const events = await E.DB.prepare("SELECT id FROM events ORDER BY created_at, id").all().then((r: any) => r.results.map((e: any) => e.id));
    expect(events.length).toBe(2);
    expect([(await detail(one.ids[1])).shown.event.ref_id, (await detail(two.ids[0])).shown.event.ref_id]).toEqual(events);
    // dated: a photo of another batch whose dates overlap the event's links to it
    await api(`/api/events/${events[0]}`, { date_earliest: "1973-12-25", date_latest: "1973-12-25" }, "PATCH");
    const third = await placedBatch(THORNTON, "1973-06-01", "1974-06-30", 1);
    await enrichOnce(third.ids, () => ({ event: F("Christmas") }));
    expect((await detail(third.ids[0])).shown.event.ref_id).toBe(events[0]);
    expect((await editField(two.ids[1], { field: "event", event_id: events[0] })).status).toBe(200);
    expect((await detail(two.ids[1])).shown.event.ref_id).toBe(events[0]);
  });

  it("review: M3 batch refinement still shows an AI place that agrees with and extends the batch's place", async () => {
    const t = await placedBatch({ name: "New Orleans", city: null, state: null, country: null }, "1980-01-01", "1989-12-31", 1);
    await enrichOnce(t.ids, () => ({ place: F({ name: "New Orleans", city: "New Orleans", state: "Louisiana", country: null }) }));
    expect(await shownPlace(t.ids[0])).toMatchObject({ source: "claude", value: { name: "New Orleans", city: "New Orleans", state: "Louisiana" } });
  });

  it("editing a record shows on every linked photo; a rename keeps the old name as an alias; a locked value of another place stays", async () => {
    const t = await placedBatch(THORNTON, "1972-01-01", "1975-12-31", 3);
    await editField(t.ids[2], { field: "place", value: { name: "Lake house", city: "Dalton", state: "Arizona", country: null } });
    const [theo] = (await placeRows()).map((p: any) => p.id);
    const r = await apiJson(`/api/places/${theo}`, { name: "Grandma's house", address: "12 Elm St" }, "PATCH");
    expect(r).toMatchObject({ name: "Grandma's house", aliases: ["the Thornton house"], address: "12 Elm St", status: "confirmed", photo_count: 2 });
    expect(r.photos.map((p: any) => p.id).sort()).toEqual(t.ids.slice(0, 2).sort());
    for (const id of t.ids.slice(0, 2)) expect((await shownPlace(id)).value).toMatchObject({ name: "Grandma's house", address: "12 Elm St" });
    expect((await shownPlace(t.ids[2])).value.name).toBe("Lake house");
    // a photo moved into the batch later still links (the old name is an alias, and the priors name the record)
    const [late] = await mkPhotos(1);
    await call(`/api/batches/${t.batch}/photos`, json(await asUser(), { photo_ids: [late] }));
    expect((await shownPlace(late)).ref_id).toBe(theo);
    expect((await apiJson(`/api/batches/${t.batch}`)).priors.place).toEqual({ name: "Grandma's house", city: "Thornton", state: "Arizona", country: "US", place_id: theo });
    // search reads through the record
    expect(((await apiJson("/api/search?q=elm")).photos.length)).toBe(3);
    // validation
    for (const bad of [{ name: null, city: null }, { aliases: "x" }, { mood: 1 }, { address: "x".repeat(301) }])
      expect((await api(`/api/places/${theo}`, bad, "PATCH")).status).toBe(400);
    expect((await api("/api/places", { address: "nowhere" })).status).toBe(400);
    expect((await api(`/api/places/${"0".repeat(26)}`)).status).toBe(404);
    const list = await apiJson("/api/places");
    expect(list.places.map((p: any) => [p.name, p.photo_count])).toEqual([["Grandma's house", 3], ["Lake house", 1]]);
  });

  it("events: dates must be in order, a place must exist; list and detail carry the place and linked photos", async () => {
    const t = await placedBatch();
    const [theo] = (await placeRows()).map((p: any) => p.id);
    expect((await api("/api/events", { name: "Picnic", date_earliest: "1974-07-04", date_latest: "1974-07-01" })).status).toBe(400);
    expect((await api("/api/events", { name: "Picnic", place_id: "0".repeat(26) })).status).toBe(400);
    expect((await api("/api/events", { date_earliest: "1974-07-04" })).status).toBe(400);
    const ev = await apiJson("/api/events", { name: "Picnic", date_earliest: "1974-07-04", date_latest: "1974-07-04", place_id: theo });
    await editField(t.ids[0], { field: "event", event_id: ev.id });
    expect((await api(`/api/events/${ev.id}`, { date_latest: "1974-01-01" }, "PATCH")).status).toBe(400);
    const d = await apiJson(`/api/events/${ev.id}`, { notes: "Fourth of July" }, "PATCH");
    expect(d).toMatchObject({ name: "Picnic", place: { id: theo, name: "the Thornton house" }, notes: "Fourth of July", photo_count: 1 });
    expect(d.photos.map((p: any) => p.id)).toEqual([t.ids[0]]);
    expect((await apiJson(`/api/places/${theo}`)).events.map((e: any) => e.name)).toEqual(["Picnic"]);
    expect((await apiJson("/api/events")).events.map((e: any) => [e.name, e.photo_count])).toEqual([["Picnic", 1]]);
  });

  it("merge moves photos, events, notes and batch priors to the other record; its names become aliases; it is deleted", async () => {
    const a = await placedBatch({ name: "Nana's", city: "Monroe", state: null, country: null });
    const b = await placedBatch({ name: "Grandma's house", city: "Monroe", state: "Arizona", country: null });
    const [pa, pb] = (await placeRows()).map((p: any) => p.id);
    await api(`/api/places/${pa}`, { address: "5 Bay Rd", aliases: ["Nana"] }, "PATCH");
    const ev = await apiJson("/api/events", { name: "Easter", place_id: pa });
    await api("/api/notes", { target_type: "place", target_id: pa, text: "the swing set" });
    expect((await api(`/api/places/${pa}/merge`, { into: pa })).status).toBe(400);
    const m = await apiJson(`/api/places/${pa}/merge`, { into: pb });
    expect(m).toMatchObject({ id: pb, name: "Grandma's house", aliases: ["Nana's", "Nana"], address: "5 Bay Rd", photo_count: 4 });
    expect(await getPlaceRow(pa)).toBeNull();
    expect((await shownPlace(a.ids[0])).value).toMatchObject({ name: "Grandma's house", place_id: pb });
    expect((await apiJson(`/api/events/${ev.id}`)).place_id).toBe(pb);
    expect((await apiJson(`/api/notes?target_type=place&target_id=${pb}`)).notes.length).toBe(1);
    expect(JSON.parse((await E.DB.prepare("SELECT priors FROM batches WHERE id = ?").bind(a.batch).first()).priors).place.place_id).toBe(pb);
    expect((await E.DB.prepare("SELECT action FROM audit_log").first()).action).toBe("place_merge");
    // events merge the same way
    const e2 = await apiJson("/api/events", { name: "Easter Sunday", date_earliest: "1975-03-30", date_latest: "1975-03-30" });
    await editField(b.ids[0], { field: "event", event_id: e2.id });
    const em = await apiJson(`/api/events/${e2.id}/merge`, { into: ev.id });
    expect(em).toMatchObject({ name: "Easter", aliases: ["Easter Sunday"], date_earliest: "1975-03-30", photo_count: 1 });
  });
});
const getPlaceRow = (id: string) => E.DB.prepare("SELECT * FROM places WHERE id = ?").bind(id).first();

describe("M5 notes: I remembered something", () => {
  it("acceptance: a street address added to the Thornton house shows on every photo linked to it; the note reports them", async () => {
    const t = await placedBatch(THORNTON, "1972-01-01", "1975-12-31", 3);
    const t2 = await placedBatch({ name: "The Thornton House", city: "thornton", state: "ARIZONA", country: null });
    await editField(t.ids[2], { field: "place", value: { name: "Lake house", city: "Dalton", state: null, country: null } }); // a person's own place stays
    await E.DB.prepare("UPDATE photos SET enrich_status = 'done', enriched_at = 1").run();
    const [theo] = (await placeRows()).map((p: any) => p.id);
    const n = await api("/api/notes", { target_type: "place", target_id: theo, text: "The Thornton house was 1200 Brightwater Rd." });
    const note = (await n.json()) as any;
    const j = (await claimKind("parse_note"))!;
    const ctx = (await (await call(`/agent/notes/${note.id}/context`, { headers: await asAgent() })).json()) as any;
    expect(ctx.note).toMatchObject({ id: note.id, target_type: "place", text: "The Thornton house was 1200 Brightwater Rd." });
    expect(ctx.target).toMatchObject({ id: theo, name: "the Thornton house", aliases: [], address: null });
    expect(ctx.places.map((p: any) => p.name)).toEqual(["Lake house", "the Thornton house"]);
    const proposals = [{ kind: "update", target_type: "place", target_id: theo, field: "address", value: "1200 Brightwater Rd.", evidence: "was 1200 Brightwater Rd." }];
    expect(await (await result(j.id, j.claim_token, { proposals })).json()).toEqual({ ok: true, applied: true });
    const ready = await apiJson(`/api/notes/${note.id}`);
    expect(ready).toMatchObject({ status: "ready", changed: [], rechecking: 0 });
    expect(ready.proposals).toEqual([{ ...proposals[0], target_label: "the Thornton house", current: null }]);
    // nothing changes before it is confirmed
    expect((await shownPlace(t.ids[0])).value.address).toBeNull();

    const done = await apiJson(`/api/notes/${note.id}/apply`, { accept: [0] });
    expect(done).toMatchObject({ status: "applied", accepted: [0], applied_by: "neil@example.com" });
    const linked = [...t.ids.slice(0, 2), ...t2.ids];
    for (const id of linked) expect((await shownPlace(id)).value).toMatchObject({ name: "the Thornton house", address: "1200 Brightwater Rd." });
    expect((await shownPlace(t.ids[2])).value).toMatchObject({ name: "Lake house", address: null });
    expect(done.changed.map((ch: any) => [ch.photo.id, ch.how]).sort()).toEqual(linked.map((id) => [id, "linked"]).sort());
    expect(done.changed[0].photo).toMatchObject({ rotation: 0, copies_v: 1 });
    // level 3: every linked photo is queued for a re-check
    expect(await statuses(linked)).toEqual(linked.map(() => "queued"));
    expect((await row(t.ids[2])).enrich_status).toBe("done");
    expect(done.rechecking).toBe(4);
    expect((await E.DB.prepare("SELECT action, target_id FROM audit_log").first())).toEqual({ action: "note_apply", target_id: note.id });
    expect((await api(`/api/notes/${note.id}/apply`, { accept: [0] })).status).toBe(409);
  });

  it("acceptance: a new person from a note, tagged once, is matched first in the same batch, then the same place and period", async () => {
    const t = await placedBatch(THORNTON, "1972-01-01", "1975-12-31", 2);
    const samePlace = await placedBatch(THORNTON, "1974-01-01", "1976-12-31", 1);
    const later = await placedBatch(THORNTON, "1990-01-01", "1990-12-31", 1);
    const elsewhere = await placedBatch({ name: "Lake house", city: "Dalton", state: null, country: null }, "1974-01-01", "1974-12-31", 1);
    const faces: Record<string, string> = {};
    for (const id of [...t.ids, ...samePlace.ids, ...later.ids, ...elsewhere.ids]) faces[id] = await mkFace(id, { status: "unknown" });
    const note = await noteWith("batch", t.batch, "The Miller boy next door, Danny, is in a lot of these", [
      { kind: "new_person", display_name: "Danny Miller", relation_to_me: "neighbor", evidence: "The Miller boy next door, Danny" },
    ]);
    expect(note.proposals[0]).toMatchObject({ kind: "new_person", display_name: "Danny Miller", relation_to_me: "neighbor", birth_year: null });
    await drain("match");
    const applied = await apiJson(`/api/notes/${note.id}/apply`, { accept: [0] });
    const danny = (await E.DB.prepare("SELECT id FROM people WHERE display_name = 'Danny Miller'").first()).id;
    expect(applied.changed).toEqual([]);

    // tag one face: matching is queued around that photo (a match job already waiting takes the focus)
    await drain("match");
    await queueRaw("match", {});
    expect((await act(faces[t.ids[0]], { action: "confirm", person_id: danny })).status).toBe(200);
    expect(await queuedCount("match")).toBe(1);
    const j = (await claimKind("match"))!;
    expect(j.payload).toEqual({ focus: [t.ids[0]] });
    const labels = (await (await call(`/agent/faces/labels?focus=${j.payload.focus.join(",")}`, { headers: await asAgent() })).json()) as any;
    expect(labels.open.map((f: any) => [f.face_id, f.tier])).toEqual([
      [faces[t.ids[1]], 0], [faces[samePlace.ids[0]], 1], ...[[faces[later.ids[0]], 2], [faces[elsewhere.ids[0]], 2]].sort(),
    ]);
    expect((await call("/agent/faces/labels?focus=nope", { headers: await asAgent() })).status).toBe(400);
    // the homelab suggests Danny in the same batch and the same place and period
    const basis = { sample_face_id: faces[t.ids[0]], sample_year: 1974, age_then: null, similarity: 0.7, margin: 0.2 };
    await result(j.id, j.claim_token, { updates: [faces[t.ids[1]], faces[samePlace.ids[0]]].map((face_id) => ({ face_id, person_id: danny, match_score: 0.6, match_basis: basis })) });
    const report = await apiJson(`/api/notes/${note.id}`);
    expect(report.changed.map((ch: any) => [ch.photo.id, ch.how]).sort()).toEqual([[t.ids[1], "suggested"], [samePlace.ids[0], "suggested"]].sort());
  });

  it("a person's dates from a note re-run matching from their photos and re-check them; the report lists them once re-checked", async () => {
    const [a, b] = await mkPhotos(2, { status: "done" });
    const kat = await mkPerson("Kat");
    await mkFace(a, { status: "confirmed", person_id: kat.id });
    const note = await noteWith("person", kat.id, "Kat was born in 1990, my son", [
      { kind: "update", target_type: "person", target_id: kat.id, field: "birth_year", value: 1990, evidence: "born in 1990" },
      { kind: "update", target_type: "person", target_id: kat.id, field: "relation_to_me", value: "son", evidence: "my son" },
    ]);
    expect(note.proposals.map((p: any) => [p.target_label, p.current])).toEqual([["Kat", null], ["Kat", null]]);
    await drain("match");
    await drain("enrich");
    const applied = await apiJson(`/api/notes/${note.id}/apply`, { accept: [0, 1] });
    expect(await E.DB.prepare("SELECT birth_year, relation_to_me FROM people WHERE id = ?").bind(kat.id).first()).toEqual({ birth_year: 1990, relation_to_me: "son" });
    expect(JSON.parse((await E.DB.prepare("SELECT payload FROM jobs WHERE kind = 'match' AND status = 'queued'").first()).payload)).toEqual({ focus: [a] });
    expect([applied.changed, applied.rechecking, ...(await statuses([a, b]))]).toEqual([[], 1, "queued", "done"]);
    const j = (await claimKind("enrich"))!;
    await result(j.id, j.claim_token, { model: "sonnet", photos: [{ id: a, fields: { caption: F("Kat at 5") } }] });
    const report = await apiJson(`/api/notes/${note.id}`);
    expect([report.changed.map((ch: any) => [ch.photo.id, ch.how]), report.rechecking]).toEqual([[[a, "rechecked"]], 0]);
  });

  it("review: a photo being enriched when a note is applied is re-queued by its result and only then reported re-checked", async () => {
    const t = await placedBatch(THORNTON, "1972-01-01", "1975-12-31", 1);
    const [theo] = (await placeRows()).map((p: any) => p.id);
    await E.DB.prepare("UPDATE photos SET enrich_status = 'queued'").run();
    const running = (await claimKind("enrich"))!;
    const note = await noteWith("place", theo, "1200 Brightwater Rd.", [{ kind: "update", target_type: "place", target_id: theo, field: "address", value: "1200 Brightwater Rd." }]);
    await api(`/api/notes/${note.id}/apply`, { accept: [0] });
    expect(await statuses(t.ids)).toEqual(["running"]);
    await result(running.id, running.claim_token, { model: "sonnet", photos: [{ id: t.ids[0], fields: { caption: F("Kids") } }] });
    expect(await statuses(t.ids)).toEqual(["queued"]); // read again with the address
    let report = await apiJson(`/api/notes/${note.id}`);
    expect([report.changed.map((ch: any) => ch.how), report.rechecking]).toEqual([["linked"], 1]);
    const again = (await claimKind("enrich"))!;
    await result(again.id, again.claim_token, { model: "sonnet", photos: [{ id: t.ids[0], fields: {} }] });
    expect(await statuses(t.ids)).toEqual(["done"]);
    report = await apiJson(`/api/notes/${note.id}`);
    expect(report.rechecking).toBe(0);
  });

  it("review: a waiting match job keeps the newest focus photos first when 100 have built up", async () => {
    const old = Array.from({ length: 100 }, () => newId());
    await queueRaw("match", { focus: old });
    const [p] = await mkPhotos(1);
    const face = await mkFace(p, { status: "unknown" });
    const kat = await mkPerson("Kat");
    await act(face, { action: "confirm", person_id: kat.id });
    const focus = JSON.parse((await E.DB.prepare("SELECT payload FROM jobs WHERE kind = 'match' AND status = 'queued'").first()).payload).focus;
    expect([focus.length, focus[0], focus[1]]).toEqual([100, p, old[0]]);
  });

  it("batch dates and a new place from a note go through the priors: locked fields stay; new records link; dependencies are enforced", async () => {
    const t = await placedBatch(THORNTON, "1970-01-01", "1979-12-31", 2);
    await editField(t.ids[1], { field: "date_earliest", value: "1971-06-01" });
    const note = await noteWith("batch", t.batch, "These were all at Aunt May's in Fairview, summer 1973, at the reunion", [
      { kind: "new_place", name: "Aunt May's", city: "Fairview", state: "Arizona", evidence: "Aunt May's in Fairview" },
      { kind: "update", target_type: "batch", target_id: t.batch, field: "place", value: "new:0", evidence: "at Aunt May's" },
      { kind: "update", target_type: "batch", target_id: t.batch, field: "date_earliest", value: "1973-06-01", evidence: "summer 1973" },
      { kind: "update", target_type: "batch", target_id: t.batch, field: "date_latest", value: "1973-08-31", evidence: "summer 1973" },
      { kind: "new_event", name: "Family reunion 1973", date_earliest: "1973-06-01", date_latest: "1973-08-31", evidence: "the reunion" },
      { kind: "link", event_id: "new:4", place_id: "new:0", evidence: "at the reunion" },
    ]);
    expect(note.proposals[1]).toMatchObject({ place_label: "Aunt May's", current_place_label: "the Thornton house" });
    expect((await api(`/api/notes/${note.id}/apply`, { accept: [1, 2] })).status).toBe(400); // needs proposal 0
    expect((await api(`/api/notes/${note.id}/apply`, { accept: [0, 0] })).status).toBe(400);
    expect((await api(`/api/notes/${note.id}/apply`, { accept: [9] })).status).toBe(400);
    const done = await apiJson(`/api/notes/${note.id}/apply`, { accept: [0, 1, 2, 3, 4, 5] });
    const may = (await E.DB.prepare("SELECT id, status FROM places WHERE name = ?").bind("Aunt May's").first()) as any;
    expect(may.status).toBe("confirmed");
    for (const id of t.ids) expect((await shownPlace(id))).toMatchObject({ ref_id: may.id, source: "batch_context" });
    const [d0, d1] = [await detail(t.ids[0]), await detail(t.ids[1])];
    expect([d0.shown.date_earliest.value, d0.shown.date_latest.value]).toEqual(["1973-06-01", "1973-08-31"]);
    expect(d1.shown.date_earliest).toMatchObject({ value: "1971-06-01", locked: true, source: "user" });
    expect((await apiJson(`/api/batches/${t.batch}`)).priors).toMatchObject({ place: { name: "Aunt May's", place_id: may.id }, date_earliest: "1973-06-01" });
    expect((await apiJson(`/api/batches/${t.batch}`)).priors_status).toBe("edited");
    expect((await E.DB.prepare("SELECT place_id FROM events WHERE name = 'Family reunion 1973'").first()).place_id).toBe(may.id);
    expect(done.changed.map((ch: any) => ch.how)).toEqual(["linked", "linked"]);
    expect((await placeRows()).length).toBe(2); // the batch linked to the new record, not a copy
  });

  it("validation: proposals are checked strictly; a bad result fails the note; only signed-in users and the agent get in", async () => {
    const P = "A".repeat(26);
    const v = (proposals: unknown) => validateProposals({ proposals });
    for (const bad of [
      v([{ kind: "rename" }]),
      v([{ kind: "update", target_type: "place", target_id: P, field: "lat", value: 1 }]),
      v([{ kind: "update", target_type: "place", target_id: P, field: "name", value: null }]),
      v([{ kind: "update", target_type: "place", target_id: "new:0", field: "address", value: "x" }]),
      v([{ kind: "update", target_type: "person", target_id: P, field: "birth_year", value: 1700 }]),
      v([{ kind: "update", target_type: "person", target_id: P, field: "display_name", value: "Bob" }]),
      v([{ kind: "update", target_type: "batch", target_id: P, field: "event", value: "x" }]),
      v([{ kind: "update", target_type: "event", target_id: P, field: "date_earliest", value: "1990-02-30" }]),
      v([{ kind: "new_place", city: null, name: null }]),
      v([{ kind: "new_place", name: "x", lat: 1 }]),
      v([{ kind: "new_event", name: "x", date_earliest: "1990-02-01", date_latest: "1990-01-01" }]),
      v([{ kind: "new_person", display_name: "", evidence: null }]),
      v([{ kind: "new_person", display_name: "x", birth_year: 1990, death_year: 1980 }]),
      v([{ kind: "new_event", name: "x" }, { kind: "link", event_id: "new:0", place_id: "new:0" }]),
      v([{ kind: "link", event_id: "new:0", place_id: P }]),
      v([{ kind: "new_place", name: "x", evidence: "y".repeat(301) }]),
      v(Array(31).fill({ kind: "new_place", name: "x" })),
      validateProposals({ proposals: [], extra: 1 }),
    ]) expect(bad.ok).toBe(false);
    expect(v([{ kind: "new_place", name: " Aunt May's " }, { kind: "new_event", name: "Reunion", place_id: "new:0" }])).toEqual({ ok: true, value: [
      { kind: "new_place", name: "Aunt May's", aliases: [], address: null, city: null, state: null, country: null, notes: null, evidence: null },
      { kind: "new_event", name: "Reunion", date_earliest: null, date_latest: null, place_id: "new:0", notes: null, evidence: null },
    ] });

    const [p] = await mkPhotos(1);
    const kat = await mkPerson("Kat");
    for (const bad of [{ target_type: "photo", target_id: p, text: "x" }, { target_type: "person", target_id: kat.id, text: " " },
      { target_type: "person", target_id: kat.id, text: "x".repeat(2001) }, { target_type: "person", target_id: kat.id, text: "x", extra: 1 }])
      expect((await api("/api/notes", bad)).status).toBe(400);
    expect((await api("/api/notes", { target_type: "batch", target_id: "unsorted", text: "x" })).status).toBe(404);
    expect((await api("/api/notes", { target_type: "place", target_id: "0".repeat(26), text: "x" })).status).toBe(404);
    // an id that does not exist fails the job and the note
    const n = await apiJson("/api/notes", { target_type: "person", target_id: kat.id, text: "Kat lived on Elm St" });
    const j = (await claimKind("parse_note"))!;
    const r = await result(j.id, j.claim_token, { proposals: [{ kind: "update", target_type: "place", target_id: P, field: "address", value: "Elm St" }] });
    expect(r.status).toBe(422);
    expect((await apiJson(`/api/notes/${n.id}`)).status).toBe("failed");
    expect((await api(`/api/notes/${n.id}/apply`, { accept: [] })).status).toBe(409);
    // a note dismissed with nothing accepted changes nothing
    const n2 = await noteWith("person", kat.id, "nothing useful", []);
    expect(await apiJson(`/api/notes/${n2.id}/apply`, { accept: [] })).toMatchObject({ status: "applied", accepted: [], changed: [] });
    expect((await apiJson(`/api/notes?target_type=person&target_id=${kat.id}`)).notes.map((x: any) => x.status)).toEqual(["applied", "failed"]);

    // permission: signed-in only; the context is for the agent only
    for (const path of ["/api/places", "/api/events", `/api/notes?target_type=person&target_id=${kat.id}`, `/api/notes/${n.id}`])
      expect((await call(path)).status).toBe(401);
    expect((await call("/api/places", { headers: await asUser("stranger@example.com") })).status).toBe(403);
    expect((await call("/api/places", { headers: await asAgent() })).status).toBe(401);
    expect((await call(`/agent/notes/${n.id}/context`, { headers: await asUser() })).status).toBe(401);
    expect((await call("/api/places", json({}, { name: "x" }))).status).toBe(401);
  });
});

// ---- #38 place and person hygiene, #26 bulk apply ----

const newPerson = (body: Record<string, unknown>) => apiJson("/api/people", body);
/** A face of this person on the photo, confirmed (by `by`) unless another status is given. */
async function faceOf(photo: string, person: string | null, status = "confirmed", by: string | null = "neil@example.com") {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, match_score, confirmed_by, confirmed_at, created_at, updated_at)
     VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, ?, ?, ?, 0, 0)`,
  ).bind(id, photo, status, person, status === "confirmed" ? null : 0.7, status === "confirmed" ? by : null, status === "confirmed" ? 1 : null).run();
  return id;
}
const newPlace = (body: Record<string, unknown>) => apiJson("/api/places", body);

describe("#38 hygiene: likely duplicates", () => {
  beforeEach(async () => { await E.DB.exec("DELETE FROM hygiene_dismissed;"); });

  it("suggests place variants and same-name people; different towns, far-apart births and people seen together are not; Not the same is remembered", async () => {
    const hosp = await newPlace({ name: "Providence Hospital", city: "Monroe", state: "Arizona" });
    const hosp2 = await newPlace({ name: "Providence hospital in Monroe AZ" });
    const nola = await newPlace({ city: "New Orleans", state: "Louisiana" });
    const nola2 = await newPlace({ name: "New Orleans" });
    await newPlace({ name: "Providence Hospital", city: "Pemberton", state: "Florida" }); // another town: never with the Monroe one
    const addrA = await newPlace({ name: "Nana's", address: "12 Elm St.", city: "Thornton" });
    const addrB = await newPlace({ name: "The old farm", address: "12 elm street", city: "Thornton" });
    await newPlace({ name: "Lake house", city: "Dalton" });

    const jon = await newPerson({ display_name: "Jon Smith", birth_year: 1951 });
    const john = await newPerson({ display_name: "John Smith", birth_year: 1950 });
    const kat = await newPerson({ display_name: "Kat" });
    const katR = await newPerson({ display_name: "Kathleen", full_name: "Kat Rollins" });
    await newPerson({ display_name: "John Smith", birth_year: 1990 }); // born 40 years apart from the other John Smith
    const ann1 = await newPerson({ display_name: "Ann Lee" });
    const ann2 = await newPerson({ display_name: "Ann Lee" });
    const [p] = await mkPhotos(1);
    await faceOf(p, ann1.id);
    await faceOf(p, ann2.id); // both named in one photo: two people

    const h = await apiJson("/api/hygiene");
    const pairs = (l: any[]) => l.map((x) => [x.a.id, x.b.id].sort().join("|")).sort();
    const want = (...xs: [string, string][]) => xs.map((x) => [...x].sort().join("|")).sort();
    expect(pairs(h.places)).toEqual(want([hosp.id, hosp2.id], [nola.id, nola2.id], [addrA.id, addrB.id]));
    expect(h.places.find((x: any) => x.a.id === addrA.id || x.b.id === addrA.id).reasons).toEqual(["same address"]);
    expect(pairs(h.people)).toEqual(want([jon.id, john.id], [kat.id, katR.id]));
    expect(h.people.find((x: any) => [x.a.id, x.b.id].includes(kat.id)).reasons[0]).toBe("“Kat” may be short for “Kat Rollins”");
    expect(await apiJson("/api/hygiene/count")).toEqual({ places: 3, people: 2, total: 5 });

    expect((await api("/api/hygiene/dismiss", { kind: "person", a: kat.id, b: kat.id })).status).toBe(400);
    expect((await api("/api/hygiene/dismiss", { kind: "person", a: katR.id, b: kat.id })).status).toBe(200);
    expect(await apiJson("/api/hygiene/count")).toEqual({ places: 3, people: 1, total: 4 });
  });
});

describe("#38 merges keep confirmed facts, provenance and privacy", () => {
  it("place merge: a person's locked value stays the person's and locked, an AI value stays AI, both now read the kept place", async () => {
    const [mine, ai] = await mkPhotos(2);
    await editField(mine, { field: "place", value: { name: "Providence hospital in Monroe AZ", city: null, state: null, country: null } });
    await enrichOnce([ai], () => ({ place: F({ name: "Providence hospital in Monroe AZ", city: null, state: null, country: null }) }));
    const keep = await newPlace({ name: "Providence Hospital", city: "Monroe", state: "Arizona" });
    const from = (await shownPlace(mine)).ref_id;
    expect((await shownPlace(ai)).ref_id).toBe(from);
    await apiJson(`/api/places/${from}/merge`, { into: keep.id });
    expect(await shownPlace(mine)).toMatchObject({ ref_id: keep.id, source: "user", locked: true, value: { name: "Providence Hospital", city: "Monroe" } });
    expect(await shownPlace(ai)).toMatchObject({ ref_id: keep.id, source: "claude", locked: false });
  });

  it("person merge: faces keep their status and who confirmed them; the stricter sharing choice, the sign-in, steward, overrides and notes carry over", async () => {
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('kat@example.com', 'member', 0), ('sal@example.com', 'member', 0)").run();
    const keep = await newPerson({ display_name: "Kathleen", birth_year: 1968 });
    const dup = await newPerson({ display_name: "Kat", full_name: "Kat Rollins", nicknames: ["Katty"], relation_to_me: "wife" });
    await api(`/api/people/${keep.id}`, { egress_pref: "allow" }, "PATCH");
    await api(`/api/people/${dup.id}`, { egress_pref: "never" }, "PATCH");
    await api("/api/users/kat@example.com", { person_id: dup.id }, "PATCH");
    const [p1, p2, p3] = await mkPhotos(3);
    const f1 = await faceOf(p1, dup.id, "confirmed", "sal@example.com");
    const f2 = await faceOf(p2, dup.id, "suggested", null);
    const f3 = await faceOf(p3, keep.id, "suggested", null); // a person said this face is not Kat
    await E.DB.prepare("INSERT INTO face_rejections (face_id, person_id, created_at) VALUES (?, ?, 0)").bind(f3, dup.id).run();
    await E.DB.prepare("INSERT INTO egress_overrides (photo_id, person_id, decision, decided_by, decided_at) VALUES (?, ?, 'deny', 'kat@example.com', 0), (?, ?, 'allow', 'neil@example.com', 0)")
      .bind(p1, dup.id, p1, keep.id).run();
    await api("/api/notes", { target_type: "person", target_id: dup.id, text: "loved the beach" });

    // a member who decides only for one of them may not merge; an admin may
    expect((await call(`/api/people/${dup.id}/merge`, json(await asUser("kat@example.com"), { into: keep.id }))).status).toBe(403);
    expect((await api(`/api/people/${dup.id}/merge`, { into: dup.id })).status).toBe(400);
    const m = await apiJson(`/api/people/${dup.id}/merge`, { into: keep.id });
    expect(m).toMatchObject({ id: keep.id, display_name: "Kathleen", full_name: "Kat Rollins", nicknames: ["Kat", "Katty"], relation_to_me: "wife", birth_year: 1968, egress_pref: "never" });
    expect(await E.DB.prepare("SELECT id FROM people WHERE id = ?").bind(dup.id).first()).toBeNull();
    const face = (id: string) => E.DB.prepare("SELECT status, person_id, confirmed_by FROM faces WHERE id = ?").bind(id).first();
    expect(await face(f1)).toEqual({ status: "confirmed", person_id: keep.id, confirmed_by: "sal@example.com" });
    expect(await face(f2)).toMatchObject({ status: "suggested", person_id: keep.id });
    expect(await face(f3)).toMatchObject({ status: "unknown", person_id: null });
    expect((await E.DB.prepare("SELECT person_id FROM users WHERE email = 'kat@example.com'").first()).person_id).toBe(keep.id);
    expect((await E.DB.prepare("SELECT decision FROM egress_overrides WHERE photo_id = ? AND person_id = ?").bind(p1, keep.id).first()).decision).toBe("deny");
    expect((await apiJson(`/api/notes?target_type=person&target_id=${keep.id}`)).notes.length).toBe(1);
    expect((await E.DB.prepare("SELECT action FROM audit_log WHERE action = 'person_merge'").first())).toBeTruthy();
    // two people with their own sign-ins are never merged
    const sal = await newPerson({ display_name: "Sal" });
    await api("/api/users/sal@example.com", { person_id: sal.id }, "PATCH");
    expect((await api(`/api/people/${sal.id}/merge`, { into: keep.id })).status).toBe(409);
  });
});

describe("#38 person merge never lets out a photo either person blocks", () => {
  const state = async (photo: string) => (await apiJson(`/api/photos/${photo}/egress`)).state;
  const allowOn = (photo: string, person: string) =>
    E.DB.prepare("INSERT INTO egress_overrides (photo_id, person_id, decision, decided_by, decided_at) VALUES (?, ?, 'allow', 'neil@example.com', 0)").bind(photo, person).run();
  it("the kept person's allow on a photo does not outlast the other's never", async () => {
    const never = await newPerson({ display_name: "Ruby" }), keep = await newPerson({ display_name: "Rubie" });
    await api(`/api/people/${never.id}`, { egress_pref: "never" }, "PATCH");
    await api(`/api/people/${keep.id}`, { egress_pref: "ask" }, "PATCH");
    const [x] = await mkPhotos(1);
    await faceOf(x, never.id, "suggested", null);
    await faceOf(x, keep.id);
    await allowOn(x, keep.id);
    await apiJson(`/api/people/${never.id}/merge`, { into: keep.id });
    expect(await state(x)).toBe("blocked");
    expect(await E.DB.prepare("SELECT 1 FROM egress_overrides WHERE photo_id = ?").bind(x).first()).toBeNull();
  });
  it("the merged-in person's allow does not move onto a person who never shares; an allow both gave stays", async () => {
    const gone = await newPerson({ display_name: "Ann" }), keep = await newPerson({ display_name: "Annie" });
    await api(`/api/people/${keep.id}`, { egress_pref: "never" }, "PATCH");
    const [x, y] = await mkPhotos(2);
    await faceOf(x, gone.id);
    await allowOn(x, gone.id);
    await apiJson(`/api/people/${gone.id}/merge`, { into: keep.id });
    expect(await state(x)).toBe("blocked");
    // both allowed this photo: it may still leave
    const a = await newPerson({ display_name: "Bo" }), b = await newPerson({ display_name: "Bobby" });
    await api(`/api/people/${a.id}`, { egress_pref: "ask" }, "PATCH");
    await api(`/api/people/${b.id}`, { egress_pref: "ask" }, "PATCH");
    await faceOf(y, a.id);
    await allowOn(y, a.id);
    await allowOn(y, b.id);
    await apiJson(`/api/people/${a.id}/merge`, { into: b.id });
    expect(await state(y)).toBe("allowed");
  });
});

describe("#26 bulk apply to selected photos", () => {
  it("fills empty and AI values as a person's; leaves a different value a person confirmed and lists it; overwrite is per photo", async () => {
    const [empty, ai, mine, same] = await mkPhotos(4);
    const lake = { name: "Lake house", city: "Dalton", state: "Arizona", country: null };
    await enrichOnce([ai], () => ({ place: F({ name: "Beach", city: "Gulf Shores", state: "Arizona", country: null }), description: F("a beach day") }));
    await editField(mine, { field: "place", value: { name: "Grandma's house", city: "Thornton", state: "Arizona", country: null } });
    await editField(same, { field: "place", value: lake });
    const ids = [empty, ai, mine, same];
    const r = await apiJson("/api/photos/bulk", { photo_ids: ids, place: lake, description: "1994 lake trip", date_earliest: "1994-06-01", date_latest: "1994-08-31" });
    expect(r.applied).toEqual({ date: 4, place: 2, event: 0, description: 4, person: 0 });
    expect(r.unchanged).toBe(1);
    expect(r.conflicts).toEqual([{ photo_id: mine, field: "place", current: expect.objectContaining({ name: "Grandma's house" }), photo: expect.objectContaining({ id: mine }) }]);
    for (const id of [empty, ai, same]) expect(await shownPlace(id)).toMatchObject({ source: "user", locked: true, value: { name: "Lake house" } });
    expect((await shownPlace(mine)).value.name).toBe("Grandma's house");
    expect((await detail(ai)).shown.description).toMatchObject({ value: "1994 lake trip", source: "user", locked: true });
    expect((await placeRows()).filter((p: any) => p.name === "Lake house").length).toBe(1); // one record for every photo

    // the person picks "use the new one" for that photo
    const o = await apiJson("/api/photos/bulk", { photo_ids: [mine], place: lake, overwrite: [mine] });
    expect([o.applied.place, o.conflicts]).toEqual([1, []]);
    expect((await shownPlace(mine)).value.name).toBe("Lake house");
    // a second run changes nothing and lists nothing
    const again = await apiJson("/api/photos/bulk", { photo_ids: ids, place: lake, description: "1994 lake trip" });
    expect([again.applied.place, again.applied.description, again.unchanged, again.conflicts]).toEqual([0, 0, 8, []]);
    // a different locked date is a conflict too
    const d = await apiJson("/api/photos/bulk", { photo_ids: [empty], date_earliest: "1995-01-01", date_latest: "1995-12-31" });
    expect(d.conflicts.map((x: any) => [x.field, x.current])).toEqual([["date", ["1994-06-01", "1994-08-31"]]]);

    for (const bad of [{ photo_ids: [] }, { photo_ids: ids }, { photo_ids: ids, date_earliest: "1995-01-01" }, { photo_ids: ids, place: lake, place_id: "0".repeat(26) },
      { photo_ids: ids, event_id: "0".repeat(26) }, { photo_ids: ids, person_id: "0".repeat(26) }, { photo_ids: ids, mood: "x" }])
      expect((await api("/api/photos/bulk", bad)).status).toBe(400);
  });

  it("an AI value equal to the bulk value becomes a person's locked value, so a re-run cannot replace it", async () => {
    const [p] = await mkPhotos(1);
    await enrichOnce([p], () => ({ description: F("a lake trip") }));
    const r = await apiJson("/api/photos/bulk", { photo_ids: [p], description: "a lake trip" });
    expect([r.applied.description, r.unchanged]).toEqual([1, 0]);
    expect((await detail(p)).shown.description).toMatchObject({ value: "a lake trip", source: "user", locked: true });
  });

  it("tags a person on every photo once, as a person's tag for the whole photo; their sharing choice then applies", async () => {
    const ruby = await newPerson({ display_name: "Ruby" });
    await api(`/api/people/${ruby.id}`, { egress_pref: "never" }, "PATCH");
    const [a, b, c] = await mkPhotos(3);
    await faceOf(a, ruby.id);
    const sug = await faceOf(c, ruby.id, "suggested", null); // the matcher already put her on a face: that face is confirmed, no second tag
    const r = await apiJson("/api/photos/bulk", { photo_ids: [a, b, c], person_id: ruby.id });
    expect([r.applied.person, r.unchanged]).toEqual([2, 1]);
    expect(await E.DB.prepare("SELECT id, status FROM faces WHERE photo_id = ?").bind(c).all().then((x: any) => x.results)).toEqual([{ id: sug, status: "confirmed" }]);
    expect(await E.DB.prepare("SELECT x, y, w, h, status, manual, confirmed_by FROM faces WHERE photo_id = ?").bind(b).first())
      .toEqual({ x: 0, y: 0, w: 1, h: 1, status: "confirmed", manual: 1, confirmed_by: "neil@example.com" });
    expect((await row(b)).identified_count).toBe(1);
    expect((await apiJson(`/api/photos/${b}/egress`)).state).toBe("blocked");
  });
});

describe("#40 home: what's new this week", () => {
  it("counts this week's photos, people named and new places, skips old and discarded ones, and greets the linked person", async () => {
    const now = Date.now(), old = now - 30 * 24 * 3600 * 1000;
    const photo = (id: string, ready: number, discarded = 0) =>
      E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, discarded, enriched_at) VALUES (?, ?, 'ready', 'png', 1, 1, 1, ?, ?, ?, ?)")
        .bind(id, id, ready, ready, discarded, ready).run();
    const [a, b, gone, older] = [newId(), newId(), newId(), newId()];
    await photo(a, now); await photo(b, now); await photo(gone, now, 1); await photo(older, old);
    await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES ('rita', 'Rita', 'x', 0, 0), ('neil', 'Neil', 'x', 0, 0)").run();
    await E.DB.prepare("UPDATE users SET person_id = 'neil' WHERE email = 'neil@example.com'").run();
    const face = (photoId: string, at: number) => E.DB.prepare(
      `INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, confirmed_by, confirmed_at, created_at, updated_at)
       VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, 'confirmed', 'rita', 'neil@example.com', ?, 0, 0)`).bind(newId(), photoId, at).run();
    await face(a, now); await face(b, now); await face(gone, now); await face(older, old);
    await E.DB.prepare("INSERT INTO places (id, name, city, status, created_by, created_at, updated_at) VALUES ('pl1', 'Grandma''s house', 'Thornton', 'confirmed', 'x', ?, ?), ('pl0', 'Old', NULL, 'confirmed', 'x', ?, ?)").bind(now, now, old, old).run();

    const r = await (await call("/api/home", { headers: await asUser() })).json() as any;
    expect(r.name).toBe("Neil");
    expect(r.added).toBe(2);
    expect(r.recent.map((p: any) => p.id).sort()).toEqual([a, b].sort());
    expect(r.enriched).toBe(2);
    expect(r.named).toEqual([{ id: "rita", name: "Rita", photos: 2 }]);
    expect(r.places.map((p: any) => p.id)).toEqual(["pl1"]);
    expect((await call("/api/home")).status).toBe(401);
  });
});

describe("search suggestions (issue #1 step 4)", () => {
  const suggest = async (q: string) => (await apiJson(`/api/search/suggest?q=${encodeURIComponent(q)}`)).suggestions as any[];
  const tags = (id: string, value: string[]) =>
    E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, 'tags', ?, 'claude', 'proposed', 0, 0)")
      .bind(id, JSON.stringify(value)).run();

  it("offers places, events, people and tags by word start then count; each count is what its filter finds, hidden photos left out", async () => {
    const { ids: [p1, p2, p3] } = await placedBatch({ name: "Lake Morton", city: "Thornton", state: "Arizona", country: "US" }, "1971-01-01", "1971-12-31", 3);
    const [x] = await mkPhotos(1);
    await apiJson("/api/places", { name: "Lakewood" }); // no photos: not offered
    const ev = await apiJson("/api/events", { name: "Lake Morton picnic", date_earliest: "1971-07-04", date_latest: "1971-07-04" });
    await editField(p1, { field: "event", event_id: ev.id });
    const warren = await mkPerson("Warren Banks", { notes: "He grew up on Lake Morton" });
    const blake = await mkPerson("Blake");
    for (const p of [p1, p2, p3]) await mkFace(p, { status: "confirmed", person_id: warren.id });
    await mkFace(x, { status: "auto", person_id: blake.id });
    for (const p of [p1, p2, p3]) await tags(p, ["lake", "dock"]);
    await tags(x, ["Lake", "Lakeside"]);
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = 'neil@example.com' WHERE id = ?").bind(p3).run();
    const s = await suggest("LAK");
    expect(s.map((x) => [x.kind, x.label, x.count, x.match])).toEqual([
      ["tag", "lake", 3, undefined],
      ["place", "Lake Morton", 2, undefined],
      ["event", "Lake Morton picnic, 1971", 1, undefined],
      ["tag", "lakeside", 1, undefined],
      ["person", "Blake", 1, undefined], // inside a word
      ["person", "Warren Banks", 2, "He grew up on Lake Morton"], // only in their own text
    ]);
    for (const x of s) {
      const qs = x.kind === "tag" ? `tag=${encodeURIComponent(x.label)}` : `${x.kind}=${x.id}`;
      expect((await apiJson(`/api/search?${qs}`)).total).toBe(x.count);
    }
    expect(await suggest("l")).toEqual([]);
    expect(await suggest("  ")).toEqual([]);
    expect(await suggest("zzz")).toEqual([]);
    expect((await call("/api/search/suggest?q=lak")).status).toBe(401);
    expect((await api("/api/search?place=nope")).status).toBe(400);
  });
});
