// Search by main colour (issue #1): colours from the stage-0 report and the backfill, and the colour search filter.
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

const KID = "kid@example.com";

beforeEach(async () => {
  await E.DB.exec("DELETE FROM photo_colours; DELETE FROM photos; DELETE FROM users; DELETE FROM assertions;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'member', 0)").bind(KID).run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const search = async (qs: string) => call(`/api/search?${qs}`, { headers: { "Cf-Access-Jwt-Assertion": await jwt({ email: KID }) } });
const ids = async (qs: string) => (((await (await search(qs)).json()) as any).photos as any[]).map((p) => p.id).sort();
const agent = async (path: string, body?: unknown) =>
  call(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function mkPhoto(colours: { name: string; share: number }[], caption?: string, back_of?: string) {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, source_name, created_at, ready_at, scanned_at, batch_id, seq, back_of)
     VALUES (?, ?, 'ready', 'png', 1, 10, 10, 'a.png', 0, ?, ?, 'unsorted', (SELECT COALESCE(MAX(seq), 0) + 1 FROM photos), ?)`,
  ).bind(id, id.toLowerCase().padEnd(64, "0"), Date.now(), Date.now(), back_of ?? null).run();
  for (const c of colours) await E.DB.prepare("INSERT INTO photo_colours (photo_id, name, share) VALUES (?, ?, ?)").bind(id, c.name, c.share).run();
  if (caption) await E.DB.prepare(
    `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_by, created_at)
     VALUES ('photo', ?, 'caption', ?, 'claude', NULL, '[]', 'accepted', 0, NULL, 0)`,
  ).bind(id, JSON.stringify(caption)).run();
  return id;
}
const rows = async (id: string) => (await E.DB.prepare("SELECT name, share FROM photo_colours WHERE photo_id = ? ORDER BY share DESC, name").bind(id).all()).results;

describe("search by main colour", () => {
  it("matches a photo when the colour is among its main colours; bw and sepia only those", async () => {
    const sky = await mkPhoto([{ name: "blue", share: 0.6 }, { name: "green", share: 0.3 }], "lake picnic");
    const coat = await mkPhoto([{ name: "red", share: 0.5 }, { name: "blue", share: 0.2 }], "birthday");
    const bw = await mkPhoto([{ name: "bw", share: 1 }], "lake swim");
    const sepia = await mkPhoto([{ name: "sepia", share: 1 }]);
    await mkPhoto([]);
    expect(await ids("colour=blue")).toEqual([sky, coat].sort());
    expect(await ids("colour=green")).toEqual([sky]);
    expect(await ids("colour=bw")).toEqual([bw]);
    expect(await ids("colour=sepia")).toEqual([sepia]);
    expect(await ids("colour=purple")).toEqual([]);
    expect(await ids("colour=blue&q=lake")).toEqual([sky]); // with words
    expect(await ids("q=lake")).toEqual([sky, bw].sort());
    expect((await search("colour=teal")).status).toBe(400);
    expect((await search("colour=Blue")).status).toBe(400);
  });

  it("takes colours with a new scan, lists photos without any, and takes backfilled ones", async () => {
    const body = { sha256: "c".repeat(64), ext: "png", bytes: 3, width: 10, height: 10, dpi: null, source_name: "s.png", colours: [{ name: "blue", share: 0.7 }, { name: "green", share: 0.3 }] };
    for (const colours of [[{ name: "teal", share: 1 }], [{ name: "blue", share: 2 }], [{ name: "blue", share: 0.5 }, { name: "blue", share: 0.5 }], "blue",
      [1, 2, 3, 4].map(() => ({ name: "red", share: 0.1 }))])
      expect((await agent("/agent/photos", { ...body, colours })).status).toBe(400);
    const { id } = (await (await agent("/agent/photos", body)).json()) as any;
    expect(await rows(id)).toEqual([{ name: "blue", share: 0.7 }, { name: "green", share: 0.3 }]);
    const plain = (await (await agent("/agent/photos", { ...body, sha256: "d".repeat(64), colours: undefined })).json()) as any;
    expect(await rows(plain.id)).toEqual([]);

    const old = await mkPhoto([]);
    const back = await mkPhoto([], undefined, old); // a back is never looked at
    const red = await mkPhoto([{ name: "red", share: 1 }]);
    expect(((await (await agent("/agent/colours/missing")).json()) as any).photos).toEqual([{ id: old }]);
    const all = ((await (await agent("/agent/colours/missing?all=1")).json()) as any).photos.map((p: any) => p.id);
    expect(all).toEqual(expect.arrayContaining([old, red]));
    expect(all).not.toContain(back);
    expect(((await (await agent(`/agent/colours/missing?all=1&after=${[old, red].sort()[1]}`)).json()) as any).photos.map((p: any) => p.id)).not.toContain(old);
    expect(((await (await agent(`/agent/colours/missing?after=${old}`)).json()) as any).photos).toEqual([]);
    expect((await agent(`/agent/photos/${old}/colours`, { colours: [{ name: "zz", share: 1 }] })).status).toBe(400);
    expect((await agent(`/agent/photos/${old}/colours`, {})).status).toBe(400);
    expect((await agent(`/agent/photos/${newId()}/colours`, { colours: [] })).status).toBe(404);
    expect((await agent(`/agent/photos/${old}/colours`, { colours: [{ name: "sepia", share: 1 }] })).status).toBe(200);
    expect(await rows(old)).toEqual([{ name: "sepia", share: 1 }]);
    expect(await ids("colour=sepia")).toEqual([old]);
    expect(((await (await agent("/agent/colours/missing")).json()) as any).photos).toEqual([]);
    expect((await call("/agent/colours/missing")).status).toBe(401);
  });
});

describe("colour counts", () => {
  const counts = async (headers?: Record<string, string>) =>
    call("/api/colours/counts", { headers: headers ?? { "Cf-Access-Jwt-Assertion": await jwt({ email: KID }) } });

  it("counts photos per colour as the colour filter shows them, skipping hidden, not-ready, discarded and backs", async () => {
    const a = await mkPhoto([{ name: "blue", share: 0.6 }, { name: "green", share: 0.3 }]);
    await mkPhoto([{ name: "blue", share: 0.5 }]);
    await mkPhoto([{ name: "bw", share: 1 }]);
    const hid = await mkPhoto([{ name: "blue", share: 1 }]);
    const pending = await mkPhoto([{ name: "blue", share: 1 }]);
    const gone = await mkPhoto([{ name: "blue", share: 1 }]);
    const back = await mkPhoto([{ name: "blue", share: 1 }], undefined, a);
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = 'x@example.com' WHERE id = ?").bind(hid).run();
    await E.DB.prepare("UPDATE photos SET status = 'uploading' WHERE id = ?").bind(pending).run();
    await E.DB.prepare("UPDATE photos SET discarded = 1 WHERE id = ?").bind(gone).run();
    const r = (await (await counts()).json()) as any;
    expect(r.counts).toEqual({ red: 0, orange: 0, yellow: 0, green: 1, blue: 2, purple: 0, pink: 0, brown: 0, sepia: 0, bw: 1 });
    for (const k of Object.keys(r.counts)) expect(r.counts[k]).toBe((await ids(`colour=${k}`)).length);
    expect(back).not.toBe(a);
  });

  it("needs a signed-in member", async () => {
    expect((await counts({})).status).toBe(401);
    expect((await counts({ "Cf-Access-Jwt-Assertion": await jwt({ email: "nobody@example.com" }) })).status).toBe(403);
  });
});

