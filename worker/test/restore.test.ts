// Lane L: restoration (#7) with keep / undo (#34 reset), and the viewable copy of a TIFF original.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;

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
  await E.DB.exec("DELETE FROM faces; DELETE FROM egress_overrides; DELETE FROM egress_requests; DELETE FROM audit_log; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM jobs; DELETE FROM restorations;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('neil@example.com', 'admin', 0)").run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const user = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ email: "neil@example.com" }) });
const agent = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key" });
const send = async (method: string, path: string, body?: unknown) =>
  call(path, { method, headers: { ...(await user()), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const get = async (path: string) => call(path, { headers: await user() });
const agentPost = async (path: string, body: unknown) =>
  call(path, { method: "POST", headers: { ...(await agent()), "Content-Type": "application/json" }, body: JSON.stringify(body) });
const agentPut = async (path: string, body: string, type: string) =>
  call(path, { method: "PUT", headers: { ...(await agent()), "Content-Type": type, "Content-Length": String(body.length) }, body });
const r2text = async (k: string) => (await E.BUCKET.get(k))?.text() ?? null;

let n = 0;
async function photo(o: { bw?: boolean; ext?: string } = {}) {
  const id = newId();
  const ext = o.ext ?? "png";
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, source_name, scanned_at, enhance)
     VALUES (?, ?, 'ready', ?, 4, 600, 400, 0, 1, 'unsorted', ?, 'scan', 1, ?)`,
  ).bind(id, id, ext, ++n, JSON.stringify({ v: 1, bw: o.bw ?? true })).run();
  await E.BUCKET.put(`originals/${id}.${ext}`, "orig");
  await E.BUCKET.put(`web/${id}.webp`, "plain-web");
  await E.BUCKET.put(`thumb/${id}.webp`, "plain-thumb");
  return id;
}
async function neverIn(photoId: string) {
  const p = (await (await send("POST", "/api/people", { display_name: "Nora" })).json()) as any;
  await send("PATCH", `/api/people/${p.id}`, { egress_pref: "never" });
  await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, 'confirmed', ?, 0, 0)")
    .bind(newId(), photoId, p.id).run();
}
/** The homelab side: claim the restore job, put the three copies, post the result. */
async function homelab(tag = "restored") {
  const job = ((await (await agentPost("/agent/jobs/next", { kinds: ["restore"] })).json()) as any).job;
  const rid = job.payload.restoration_id;
  for (const [part, type] of [["full", "image/jpeg"], ["web", "image/webp"], ["thumb", "image/webp"]])
    expect((await agentPut(`/agent/restorations/${rid}/${part}`, `${tag}-${part}`, type)).status).toBe(200);
  const r = await agentPost(`/agent/jobs/${job.id}/result`, { claim_token: job.claim_token, result: { settings: { v: 1, fade: { clahe: 1.5 } }, width: 1200, height: 800 } });
  return { job, rid, res: (await r.json()) as any };
}

describe("restoration (#7)", () => {
  it("queues a homelab job with the chosen fixes; colors only for black and white", async () => {
    const id = await photo();
    const r = (await (await send("POST", `/api/photos/${id}/restore`, { fixes: ["upscale", "dust", "colorize"] })).json()) as any;
    expect(r.restoration).toMatchObject({ status: "working", request: { fixes: ["dust", "colorize", "upscale"], base: "enhanced" } });
    const job = await E.DB.prepare("SELECT kind, payload FROM jobs").first();
    expect(job.kind).toBe("restore");
    expect(JSON.parse(job.payload)).toEqual({ restoration_id: r.restoration.id, photo_id: id, ext: "png", fixes: ["dust", "colorize", "upscale"], base: "enhanced" });
    const color = await photo({ bw: false });
    expect((await send("POST", `/api/photos/${color}/restore`, { fixes: ["colorize"] })).status).toBe(400);
    expect((await send("POST", `/api/photos/${color}/restore`, { fixes: ["sharpen"] })).status).toBe(400);
    expect((await send("POST", `/api/photos/${color}/restore`, { fixes: [], base: "plain" })).status).toBe(200); // #34 reset
  });

  it("carries the Adjust sliders to the job and keeps them with the restoration; bad values are refused", async () => {
    const id = await photo();
    const r = (await (await send("POST", `/api/photos/${id}/restore`, { fixes: ["dust"], adjust: { warmth: 30, contrast: 0, brightness: -100 } })).json()) as any;
    expect(r.restoration.request).toEqual({ fixes: ["dust"], base: "enhanced", adjust: { brightness: -100, warmth: 30 } });
    const job = await (E.DB as D1Database).prepare("SELECT payload FROM jobs").first<{ payload: string }>();
    expect(JSON.parse(job!.payload).adjust).toEqual({ brightness: -100, warmth: 30 });
    for (const adjust of [{ warmth: 101 }, { warmth: 1.5 }, { sharpen: 5 }, [3], "x"])
      expect((await send("POST", `/api/photos/${id}/restore`, { fixes: [], adjust })).status).toBe(400);
  });

  it("shows the result as a before/after without touching the gallery copy; keep swaps it in, undo puts the plain copy back", async () => {
    const id = await photo();
    await send("POST", `/api/photos/${id}/restore`, { fixes: ["fade"] });
    const { rid, res } = await homelab();
    expect(res).toEqual({ ok: true, applied: true });
    const st = (await (await get(`/api/photos/${id}/restore`)).json()) as any;
    expect(st).toMatchObject({ kept: null, bw: true, candidate: { id: rid, status: "ready", settings: { v: 1, fade: { clahe: 1.5 } }, width: 1200 } });
    expect(await r2text(`web/${id}.webp`)).toBe("plain-web");
    expect(await (await get(`/img/restore/${rid}/before`)).text()).toBe("plain-web");
    expect(await (await get(`/img/restore/${rid}/after`)).text()).toBe("restored-web");
    const v0 = (await E.DB.prepare("SELECT copies_v FROM photos WHERE id = ?").bind(id).first()).copies_v;

    expect((await send("POST", `/api/photos/${id}/restore/${rid}/keep`)).status).toBe(200);
    expect([await r2text(`web/${id}.webp`), await r2text(`thumb/${id}.webp`)]).toEqual(["restored-web", "restored-thumb"]);
    expect(await r2text(`plain/web/${id}.webp`)).toBe("plain-web");
    expect(await E.DB.prepare("SELECT restoration_id, copies_v FROM photos WHERE id = ?").bind(id).first()).toEqual({ restoration_id: rid, copies_v: v0 + 1 });
    expect(await (await get(`/img/restore/${rid}/before`)).text()).toBe("plain-web");
    // face finding and the AI keep reading the plain copy
    expect(await (await call(`/agent/photos/${id}/web`, { headers: await agent() })).text()).toBe("plain-web");
    expect(await r2text(`originals/${id}.png`)).toBe("orig");

    expect((await send("POST", `/api/photos/${id}/restore/undo`)).status).toBe(200);
    expect([await r2text(`web/${id}.webp`), await r2text(`thumb/${id}.webp`), await r2text(`plain/web/${id}.webp`), await r2text(`restore/${rid}/full.jpg`)])
      .toEqual(["plain-web", "plain-thumb", null, null]);
    expect(await E.DB.prepare("SELECT restoration_id, copies_v FROM photos WHERE id = ?").bind(id).first()).toEqual({ restoration_id: null, copies_v: v0 + 2 });
    expect((await send("POST", `/api/photos/${id}/restore/undo`)).status).toBe(409);
  });

  it("two Keeps at once: one wins, the plain copy is never overwritten with the restored one", async () => {
    const id = await photo();
    await send("POST", `/api/photos/${id}/restore`, { fixes: ["fade"] });
    const { rid } = await homelab();
    const codes = (await Promise.all([1, 2, 3].map(() => send("POST", `/api/photos/${id}/restore/${rid}/keep`)))).map((r) => r.status).sort();
    expect(codes).toEqual([200, 409, 409]);
    expect([await r2text(`plain/web/${id}.webp`), await r2text(`plain/thumb/${id}.webp`), await r2text(`web/${id}.webp`)]).toEqual(["plain-web", "plain-thumb", "restored-web"]);
    expect((await send("POST", `/api/photos/${id}/restore/${rid}/keep`)).status).toBe(409); // already kept: no second copy into plain/
    expect(await r2text(`plain/web/${id}.webp`)).toBe("plain-web");
    expect(await E.DB.prepare("SELECT status FROM restorations WHERE id = ?").bind(rid).first("status")).toBe("kept");
    expect((await send("POST", `/api/photos/${id}/restore/undo`)).status).toBe(200);
    expect(await r2text(`web/${id}.webp`)).toBe("plain-web");
  });

  it("a second request drops the first: its uploads are refused and its copies never apply", async () => {
    const id = await photo();
    await send("POST", `/api/photos/${id}/restore`, { fixes: ["dust"] });
    const job = ((await (await agentPost("/agent/jobs/next", { kinds: ["restore"] })).json()) as any).job;
    await send("POST", `/api/photos/${id}/restore`, { fixes: ["fade"] });
    expect((await agentPut(`/agent/restorations/${job.payload.restoration_id}/web`, "x", "image/webp")).status).toBe(409);
    const st = (await (await get(`/api/photos/${id}/restore`)).json()) as any;
    expect(st.candidate.request.fixes).toEqual(["fade"]);
    expect((await send("POST", `/api/photos/${id}/restore/${job.payload.restoration_id}/keep`)).status).toBe(409);
  });

  it("a failed job shows as failed with the reason", async () => {
    const id = await photo();
    await send("POST", `/api/photos/${id}/restore`, { fixes: ["dust"] });
    const job = ((await (await agentPost("/agent/jobs/next", { kinds: ["restore"] })).json()) as any).job;
    await agentPost(`/agent/jobs/${job.id}/fail`, { claim_token: job.claim_token, error: "the original is not a readable image", retry: false });
    const st = (await (await get(`/api/photos/${id}/restore`)).json()) as any;
    expect(st.candidate).toMatchObject({ status: "failed", error: "the original is not a readable image" });
  });

  it("the full-size restored copy is a download: never and sensitive block it like an original", async () => {
    const id = await photo();
    await send("POST", `/api/photos/${id}/restore`, { fixes: ["upscale"] });
    const { rid } = await homelab();
    const full = await get(`/img/restore/${rid}/full`);
    expect([full.status, await full.text()]).toEqual([200, "restored-full"]);
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'download_restored'").first("n")).toBe(1);
    await neverIn(id);
    expect((await get(`/img/restore/${rid}/full`)).status).toBe(403);
    expect((await get(`/img/restore/${rid}/after`)).status).toBe(200); // viewing inside the vault is not egress
    const s = await photo();
    await E.DB.prepare("UPDATE photos SET sensitive_at = 1, sensitive_by = 'x' WHERE id = ?").bind(s).run();
    await send("POST", `/api/photos/${s}/restore`, { fixes: ["dust"] });
    const b = await homelab();
    expect((await get(`/img/restore/${b.rid}/full`)).status).toBe(403);
  });
});

describe("viewable copy of a TIFF original", () => {
  it("is asked of the homelab on first view, then served as JPEG; never still blocks it", async () => {
    const id = await photo({ ext: "tif" });
    const first = await get(`/img/original/${id}?view=1`);
    expect(first.status).toBe(409);
    expect(((await first.json()) as any).state).toBe("preparing");
    await get(`/img/original/${id}?view=1`);
    const jobs = await E.DB.prepare("SELECT kind, payload FROM jobs").all();
    expect(jobs.results).toEqual([{ kind: "view_copy", payload: JSON.stringify({ view_of: id, ext: "tif" }) }]);

    const job = ((await (await agentPost("/agent/jobs/next", { kinds: ["view_copy"] })).json()) as any).job;
    expect((await agentPut(`/agent/photos/${id}/view`, "jpeg-bytes", "image/jpeg")).status).toBe(200);
    const done = await agentPost(`/agent/jobs/${job.id}/result`, { claim_token: job.claim_token, result: { width: 600, height: 400 } });
    expect(done.status).toBe(200);
    const v = await get(`/img/original/${id}?view=1`);
    expect([v.status, v.headers.get("Content-Type"), await v.text()]).toEqual([200, "image/jpeg", "jpeg-bytes"]);
    expect(await r2text(`originals/${id}.tif`)).toBe("orig");

    await neverIn(id);
    expect((await get(`/img/original/${id}?view=1`)).status).toBe(403);
    const png = await photo();
    expect((await agentPut(`/agent/photos/${png}/view`, "x", "image/jpeg")).status).toBe(404);
  });
});
