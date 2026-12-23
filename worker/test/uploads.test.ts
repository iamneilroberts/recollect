// Slice MR (remote upload) and issue 24 (upload keys for the folder uploader).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { KEY_DAILY_CAP, MAX_UPLOAD } from "../src/uploads";
import daemonJobs from "../../recollectd/src/recollectd/jobs.py?raw";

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
  await E.DB.exec("DELETE FROM uploads; DELETE FROM upload_keys; DELETE FROM faces; DELETE FROM assertions; DELETE FROM photos; DELETE FROM users; DELETE FROM jobs; DELETE FROM batch_activations; DELETE FROM batches WHERE id != 'unsorted';");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('neil@example.com', 'admin', 0), ('kat@example.com', 'member', 0)").run();
  const { objects } = await E.BUCKET.list({ prefix: "incoming/" });
  for (const o of objects) await E.BUCKET.delete(o.key);
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(good.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const asUser = async (email = "kat@example.com") => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const asAgent = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key" });
const json = (h: Record<string, string>, body: unknown, method = "POST") => ({ method, headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify(body) });
const sha = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5]);
const sendFile = (path: string, body: Uint8Array, h: Record<string, string>) =>
  call(path, { method: "PUT", body, headers: { ...h, "Content-Length": String(body.length) } });

async function newBatch(title = "Aunt Sue's box", h?: Record<string, string>) {
  const r = await call("/api/batches", json(h ?? (await asUser()), { title }));
  return ((await r.json()) as { id: string }).id;
}
const upload = async (batch: string, name = "scan 1.png", body = PNG, h?: Record<string, string>) =>
  sendFile(`/api/batches/${batch}/uploads?name=${encodeURIComponent(name)}&modified=1700000000000`, body, h ?? (await asUser()));
async function claim() {
  const r = await call("/agent/jobs/next", json(await asAgent(), { kinds: ["ingest_upload"] }));
  return ((await r.json()) as any).job as { id: string; payload: { upload_id: string }; claim_token: string } | null;
}
const list = async (batch: string) => ((await (await call(`/api/batches/${batch}/uploads`, { headers: await asUser() })).json()) as any).uploads;
const status = async () => (await (await call("/api/uploads/status", { headers: await asUser() })).json()) as any;

/** What recollectd does for one claimed job: read the upload, make the photo with upload_id, store its files, complete. */
async function ingest(uploadId: string, bytes = PNG) {
  const h = await asAgent();
  const meta = (await (await call(`/agent/uploads/${uploadId}`, { headers: h })).json()) as any;
  const r = await call("/agent/photos", json(h, {
    sha256: await sha(bytes), ext: meta.ext, bytes: bytes.length, width: 600, height: 400, dpi: 300,
    source_name: meta.name, scanned_at: meta.modified_at, upload_id: uploadId,
  }));
  const p = (await r.json()) as { id: string; status: string };
  if (p.status !== "ready") {
    for (const [kind, type, body] of [["original", "image/png", bytes], ["web", "image/webp", PNG], ["thumb", "image/webp", PNG]] as const)
      expect((await call(`/agent/photos/${p.id}/${kind}`, { method: "PUT", body, headers: { ...h, "Content-Type": type, "Content-Length": String(body.length) } })).status).toBe(200);
    expect((await call(`/agent/photos/${p.id}/complete`, { method: "POST", headers: h })).status).toBe(200);
  }
  return p.id;
}
const result = async (j: { id: string; claim_token: string }, photo_id: string) =>
  call(`/agent/jobs/${j.id}/result`, json(await asAgent(), { claim_token: j.claim_token, result: { photo_id } }));

describe("browser upload", () => {
  it("needs sign-in; stores the file under incoming/ and queues one ingest job", async () => {
    const b = await newBatch();
    expect((await sendFile(`/api/batches/${b}/uploads?name=a.png`, PNG, {})).status).toBe(401);
    const r = await upload(b);
    expect(r.status).toBe(200);
    const { id } = (await r.json()) as { id: string };
    const row = await E.DB.prepare("SELECT * FROM uploads WHERE id = ?").bind(id).first();
    expect(row).toMatchObject({ batch_id: b, name: "scan 1.png", ext: "png", bytes: PNG.length, modified_at: 1700000000000, status: "received", created_by: "kat@example.com", via: "browser" });
    const obj = await E.BUCKET.get(`incoming/${id}.png`);
    expect(new Uint8Array(await obj.arrayBuffer())).toEqual(PNG);
    const jobs = (await E.DB.prepare("SELECT kind, payload FROM jobs").all()).results;
    expect(jobs).toEqual([{ kind: "ingest_upload", payload: JSON.stringify({ upload_id: id }) }]);
    expect(await list(b)).toMatchObject([{ id, state: "queued" }]);
    expect(await status()).toEqual({ queued: 1, processing: 0, failed: 0 });
  });

  it("refuses other file types, files whose bytes are not the image they claim, too-big files, and the unsorted batch", async () => {
    const b = await newBatch();
    expect((await upload(b, "notes.pdf")).status).toBe(415);
    expect((await upload(b, "fake.jpg")).status).toBe(415); // PNG bytes named .jpg
    expect((await E.BUCKET.list({ prefix: "incoming/" })).objects).toHaveLength(0);
    const big = await call(`/api/batches/${b}/uploads?name=big.tif`, { method: "PUT", body: PNG, headers: { ...(await asUser()), "Content-Length": String(MAX_UPLOAD + 1) } });
    expect(big.status).toBe(413);
    expect((await upload("unsorted")).status).toBe(404);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM uploads").first()).n).toBe(0);
  });
});

describe("homelab ingest of an upload", () => {
  it("lands in the upload's batch (not the batch being scanned), then the staging copy is deleted", async () => {
    const b = await newBatch();
    const scanning = await newBatch("On the scanner now");
    await call(`/api/batches/${scanning}/start`, { method: "POST", headers: await asUser() });
    const { id } = (await (await upload(b)).json()) as { id: string };

    const j = (await claim())!;
    expect(j.payload.upload_id).toBe(id);
    expect(await status()).toMatchObject({ queued: 0, processing: 1 });
    expect(await list(b)).toMatchObject([{ state: "processing" }]);
    const f = await call(`/agent/uploads/${id}/file`, { headers: await asAgent() });
    expect(new Uint8Array(await f.arrayBuffer())).toEqual(PNG);
    // the browser cannot read the staging copy through the agent route
    expect((await call(`/agent/uploads/${id}/file`, { headers: await asUser() })).status).toBe(401);

    const pid = await ingest(id);
    expect((await E.DB.prepare("SELECT batch_id, source_name FROM photos WHERE id = ?").bind(pid).first())).toEqual({ batch_id: b, source_name: "scan 1.png" });
    expect((await result(j, pid)).status).toBe(200);
    expect(await list(b)).toMatchObject([{ id, state: "done", photo_id: pid, duplicate: false }]);
    expect(await E.BUCKET.head(`incoming/${id}.png`)).toBeNull();
    expect(await E.BUCKET.head(`originals/${pid}.png`)).not.toBeNull();
    expect(await status()).toEqual({ queued: 0, processing: 0, failed: 0 });
    // ingest queued the same follow-up work as a local scan
    const kinds = (await E.DB.prepare("SELECT kind FROM jobs WHERE status = 'queued'").all()).results.map((r: any) => r.kind);
    expect(kinds).toContain("faces");
  });

  it("a retry after a crash makes no second photo; a stale claim cannot finish the job", async () => {
    const b = await newBatch();
    const { id } = (await (await upload(b)).json()) as { id: string };
    const first = (await claim())!;
    const pid = await ingest(id); // the photo was made, then the homelab died before posting the result
    await E.DB.prepare("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").bind(Date.now() - 6 * 60 * 1000, first.id).run();
    const again = (await claim())!;
    expect(again.id).toBe(first.id);
    expect(await ingest(id)).toBe(pid);
    expect((await result(first, pid)).status).toBe(409);
    expect(await list(b)).toMatchObject([{ state: "processing" }]);
    expect((await result(again, pid)).status).toBe(200);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM photos").first()).n).toBe(1);
    expect(await list(b)).toMatchObject([{ state: "done", photo_id: pid }]);
  });

  it("the same scan uploaded twice gives one photo, and the second shows as already in the vault", async () => {
    const b1 = await newBatch("one");
    const b2 = await newBatch("two");
    const u1 = ((await (await upload(b1)).json()) as any).id;
    const u2 = ((await (await upload(b2)).json()) as any).id;
    const j1 = (await claim())!;
    const p1 = await ingest(u1);
    await result(j1, p1);
    const j2 = (await claim())!;
    expect(await ingest(u2)).toBe(p1);
    await result(j2, p1);
    expect(await list(b2)).toMatchObject([{ state: "done", duplicate: true }]);
  });

  it("duplicate is decided at ingest: twice into one batch counts once, and moving the photo changes nothing", async () => {
    const b = await newBatch("one");
    const other = await newBatch("two");
    const u1 = ((await (await upload(b)).json()) as any).id;
    const u2 = ((await (await upload(b)).json()) as any).id;
    const j1 = (await claim())!;
    const p1 = await ingest(u1);
    await result(j1, p1);
    const j2 = (await claim())!;
    await result(j2, await ingest(u2));
    const byId = async () => Object.fromEntries((await list(b)).map((u: any) => [u.id, u.duplicate]));
    expect(await byId()).toEqual({ [u1]: false, [u2]: true });
    await call(`/api/batches/${other}/photos`, json(await asUser(), { photo_ids: [p1] }));
    expect(await byId()).toEqual({ [u1]: false, [u2]: true });
  });

  it("a file the homelab cannot read fails for good; it can be tried again while its file is kept", async () => {
    const b = await newBatch();
    const { id } = (await (await upload(b)).json()) as { id: string };
    const j = (await claim())!;
    const h = await asAgent();
    await call(`/agent/jobs/${j.id}/fail`, json(h, { claim_token: j.claim_token, error: "not a readable image", retry: false }));
    expect(await list(b)).toMatchObject([{ state: "failed", error: "not a readable image" }]);
    expect(await status()).toMatchObject({ failed: 1 });
    expect(await E.BUCKET.head(`incoming/${id}.png`)).not.toBeNull();
    const r = await call(`/api/uploads/${id}/retry`, { method: "POST", headers: await asUser() });
    expect(r.status).toBe(200);
    expect((await call(`/api/uploads/${id}/retry`, { method: "POST", headers: await asUser() })).status).toBe(409);
    expect(await list(b)).toMatchObject([{ state: "queued" }]);
    expect((await claim())!.payload.upload_id).toBe(id);
  });

  it("a result naming a photo that is not ready is refused and the upload fails", async () => {
    const b = await newBatch();
    await upload(b);
    const j = (await claim())!;
    expect((await result(j, "01ARZ3NDEKTSV4RRFFQ69G5FAV")).status).toBe(422);
    expect(await list(b)).toMatchObject([{ state: "failed" }]);
  });

  it("an unknown upload_id on /agent/photos is refused", async () => {
    const r = await call("/agent/photos", json(await asAgent(), {
      sha256: await sha(PNG), ext: "png", bytes: PNG.length, width: 6, height: 4, source_name: "a.png", upload_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    }));
    expect(r.status).toBe(400);
  });
});

describe("job kinds", () => {
  it("the Worker accepts every kind the daemon asks for, paused or not", async () => {
    const list = (name: string) => JSON.parse(new RegExp(`^${name} = (\\[.*\\])`, "m").exec(daemonJobs)![1]) as string[];
    const all = list("KINDS"), local = list("LOCAL_KINDS"), scanner = list("SCANNER_KINDS");
    expect(all).toContain("ingest_upload");
    expect(all).toContain("group");
    expect(scanner).toEqual(["scanner"]);
    for (const kinds of [all, local, scanner]) expect((await call("/agent/jobs/next", json(await asAgent(), { kinds }))).status).toBe(200);
  });
});

describe("phone capture (#22)", () => {
  const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  it("stores the photo as taken, marked phone, with the corners for the homelab", async () => {
    const b = await newBatch();
    const q = "0.1,0.12,0.9,0.1,0.92,0.88,0.08,0.9";
    const r = await sendFile(`/api/batches/${b}/uploads?name=phone-1.jpg&source=phone&quad=${q}`, JPG, await asUser());
    expect(r.status).toBe(200);
    const { id } = (await r.json()) as any;
    const meta = (await (await call(`/agent/uploads/${id}`, { headers: await asAgent() })).json()) as any;
    expect(meta).toMatchObject({ source: "phone", quad: [0.1, 0.12, 0.9, 0.1, 0.92, 0.88, 0.08, 0.9] });
    const file = await call(`/agent/uploads/${id}/file`, { headers: await asAgent() });
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(JPG); // the original is the bytes sent, unchanged
  });

  it("refuses bad corners; an upload key cannot claim to be a phone", async () => {
    const b = await newBatch();
    expect((await sendFile(`/api/batches/${b}/uploads?name=p.jpg&source=phone&quad=0,0,2,0,1,1,0,1`, JPG, await asUser())).status).toBe(400);
    const k = (await (await call("/api/upload-keys", json(await asUser(), { batch_id: b, label: "PC" }))).json()) as any;
    const r = await sendFile("/u/upload?name=s.jpg&source=phone&quad=0,0,1,0,1,1,0,1", JPG, { Authorization: `Bearer ${k.key}` });
    const meta = (await (await call(`/agent/uploads/${((await r.json()) as any).id}`, { headers: await asAgent() })).json()) as any;
    expect(meta).toMatchObject({ source: null, quad: null }); // keeps the scanner colour fix
  });
});

describe("upload keys (folder uploader)", () => {
  const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
  async function makeKey(batch: string, h?: Record<string, string>) {
    const r = await call("/api/upload-keys", json(h ?? (await asUser()), { batch_id: batch, label: "Kat's PC" }));
    return (await r.json()) as { id: string; key: string };
  }

  it("a key uploads into its batch as its maker; only its hash is stored", async () => {
    const b = await newBatch();
    const k = await makeKey(b);
    expect(k.key).toMatch(/^rk_/);
    const row = await E.DB.prepare("SELECT token_hash FROM upload_keys WHERE id = ?").bind(k.id).first();
    expect(row.token_hash).not.toContain(k.key);
    expect(await (await call("/u/check", { headers: bearer(k.key) })).json()).toEqual({ batch_title: "Aunt Sue's box" });
    const r = await sendFile("/u/upload?name=IMG_0001.png", PNG, bearer(k.key));
    expect(r.status).toBe(200);
    const id = ((await r.json()) as any).id;
    expect(await E.DB.prepare("SELECT batch_id, created_by, via FROM uploads WHERE id = ?").bind(id).first()).toEqual({ batch_id: b, created_by: "kat@example.com", via: "key" });
    const keys = ((await (await call("/api/upload-keys", { headers: await asUser() })).json()) as any).keys;
    expect(keys).toMatchObject([{ id: k.id, label: "Kat's PC", batch_title: "Aunt Sue's box" }]);
    expect(keys[0].last_used_at).toBeGreaterThan(0);
    expect(JSON.stringify(keys)).not.toContain(k.key);
  });

  it("a key does nothing else: no browser routes, no agent routes; wrong, revoked or orphaned keys are refused", async () => {
    const b = await newBatch();
    const k = await makeKey(b);
    expect((await call("/api/photos", { headers: bearer(k.key) })).status).toBe(401);
    expect((await call("/agent/jobs/next", json(bearer(k.key), { kinds: ["ingest_upload"] }))).status).toBe(401);
    expect((await call("/u/check", { headers: bearer(k.key + "x") })).status).toBe(401);
    expect((await call("/u/check", { headers: await asUser() })).status).toBe(401); // Access sign-in is not a key
    // someone else cannot turn it off; its maker can
    const other = await call(`/api/upload-keys/${k.id}`, { method: "DELETE", headers: { "Cf-Access-Jwt-Assertion": await jwt({ email: "kat2@example.com" }) } });
    expect(other.status).toBe(403);
    expect((await call(`/api/upload-keys/${k.id}`, { method: "DELETE", headers: await asUser() })).status).toBe(200);
    expect((await sendFile("/u/upload?name=a.png", PNG, bearer(k.key))).status).toBe(401);
    // a key stops working when its maker is no longer a member
    const k2 = await makeKey(b);
    await E.DB.prepare("DELETE FROM users WHERE email = 'kat@example.com'").run();
    expect((await call("/u/check", { headers: bearer(k2.key) })).status).toBe(401);
  });

  it("a key can send at most KEY_DAILY_CAP files in 24 hours, checked before the file is stored", async () => {
    const b = await newBatch();
    const k = await makeKey(b);
    const old = Date.now() - 25 * 3600 * 1000;
    // the cap minus one in the last day, plus older ones that no longer count
    await E.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO uploads (id, batch_id, name, ext, bytes, status, created_by, via, key_id, created_at, updated_at)
       SELECT 'X' || i, ?, 'a.png', 'png', 1, 'ingested', 'kat@example.com', 'key', ?, CASE WHEN i < ? THEN ? ELSE ? END, 0 FROM n`,
    ).bind(KEY_DAILY_CAP + 10, b, k.id, KEY_DAILY_CAP, Date.now(), old).run();
    expect((await sendFile("/u/upload?name=a.png", PNG, bearer(k.key))).status).toBe(200);
    const r = await sendFile("/u/upload?name=b.png", PNG, bearer(k.key));
    expect(r.status).toBe(429);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM uploads WHERE name = 'b.png'").first()).n).toBe(0);
    expect((await E.BUCKET.list({ prefix: "incoming/" })).objects).toHaveLength(1);
    // the browser is not capped
    expect((await upload(b)).status).toBe(200);
  });

  it("a member cannot turn off another member's key; an admin can", async () => {
    const b = await newBatch();
    const k = await makeKey(b, await asUser("neil@example.com"));
    expect((await call(`/api/upload-keys/${k.id}`, { method: "DELETE", headers: await asUser() })).status).toBe(404);
    const k2 = await makeKey(b);
    expect((await call(`/api/upload-keys/${k2.id}`, { method: "DELETE", headers: await asUser("neil@example.com") })).status).toBe(200);
  });
});
