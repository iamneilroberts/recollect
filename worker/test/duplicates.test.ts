// Same print scanned twice? (issue #1 step 5): pairs by hash distance, answers, and "keep" (copy + hide).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { forgetCounts } from "../src/help";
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

const ADMIN = "neil@example.com", MOM = "mom@example.com", KID = "kid@example.com";

beforeEach(async () => {
  await E.DB.exec("DELETE FROM faces; DELETE FROM duplicate_dismissed; DELETE FROM audit_log; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM assertions; DELETE FROM places; DELETE FROM events; DELETE FROM jobs;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'admin', 0), (?, 'member', 0), (?, 'member', 0)").bind(ADMIN, MOM, KID).run();
  forgetCounts();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const req = async (email: string | null, path: string, body?: unknown) =>
  call(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(email ? { "Cf-Access-Jwt-Assertion": await jwt({ email }) } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const get = async (email: string, path: string) => (await (await req(email, path)).json()) as any;
const agent = async (path: string, body?: unknown) =>
  call(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** A 16-digit hash with the given bits (0..63) flipped. */
const flip = (h: string, bits: number[]) => {
  let v = BigInt("0x" + h);
  for (const b of bits) v ^= 1n << BigInt(b);
  return v.toString(16).padStart(16, "0");
};
const H = "9f3a5c7e1b2d4f60", R1 = "0123456789abcdef", R2 = "fedcba9876543210", R3 = "00ff00ff00ff00ff", FAR = "6c0f93a1d27e58b4";
/** Four turns: upright first. */
const hash4 = (t0: string, rest = [R1, R2, R3]) => t0 + rest.join("");

async function mkPhoto(dhash: string | null, extra: { back_of?: string; discarded?: number; media?: string; sharpness?: number; batch?: string } = {}) {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, source_name, created_at, ready_at, scanned_at, batch_id, seq, back_of, discarded, media, dhash, sharpness)
     VALUES (?, ?, 'ready', 'png', 1, 10, 10, 'a.png', 0, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM photos), ?, ?, ?, ?, ?)`,
  ).bind(id, id.toLowerCase().padEnd(64, "0"), Date.now(), Date.now(), extra.batch ?? "unsorted", extra.back_of ?? null, extra.discarded ?? 0,
    extra.media ?? null, dhash, extra.sharpness ?? null).run();
  return id;
}
async function mkPerson(name: string) {
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, created_at, updated_at, created_by) VALUES (?, ?, 0, 0, ?)").bind(id, name, ADMIN).run();
  return id;
}
const tag = (photoId: string, personId: string) => E.DB.prepare(
  "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, confirmed_by, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, 'confirmed', ?, ?, 0, 0)",
).bind(newId(), photoId, personId, ADMIN).run();
const assert = (photoId: string, field: string, value: unknown, source: string, locked: boolean) => E.DB.prepare(
  `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_by, created_at)
   VALUES ('photo', ?, ?, ?, ?, NULL, '[]', 'accepted', ?, ?, 0)`,
).bind(photoId, field, JSON.stringify(value), source, locked ? 1 : 0, locked ? ADMIN : null).run();
const shown = async (id: string) =>
  Object.fromEntries(((await get(ADMIN, `/api/photos/${id}`)).assertions as any[]).map((a) => [a.field, a]));
const pairsOf = async (email = KID) => ((await get(email, "/api/duplicates")).pairs as any[]).map((p) => [p.a.id, p.b.id, p.distance]);
const ord = (x: string, y: string) => (x < y ? [x, y] : [y, x]);

describe("same print scanned twice: pairs", () => {
  it("pairs photos within 6 bits at any turn, closest first, and counts them", async () => {
    const a = await mkPhoto(hash4(H));
    const b = await mkPhoto(hash4(flip(H, [1, 20, 40]))); // 3 bits
    const turned = await mkPhoto(hash4(R1, [R2, H, R3])); // a, fed in upside down
    const seven = await mkPhoto(hash4(flip(H, [0, 9, 18, 27, 36, 45, 54]), ["e1e1e1e1e1e1e1e1", "1e1e1e1e1e1e1e1e", "7777777777777777"])); // 7 bits: not the same
    const far = await mkPhoto(hash4(FAR, ["a5a5a5a5a5a5a5a5", "5a5a5a5a5a5a5a5a", "c3c3c3c3c3c3c3c3"]));
    const ps = await pairsOf();
    expect(ps[0]).toEqual([...ord(a, turned), 0]);
    expect(ps).toContainEqual([...ord(a, b), 3]);
    expect(ps.flat()).not.toContain(far);
    expect(ps.some((p) => p.includes(seven) && p.includes(a))).toBe(false);
    expect((await get(KID, "/api/duplicates/count")).count).toBe(ps.length);
    const att = (await get(KID, "/api/attention")).cards.find((c: any) => c.kind === "same_print");
    expect(att).toMatchObject({ count: ps.length, href: "#/review/duplicates" });
  });

  it("gives list fields, the sharper scan and plain reasons (same faces, same date)", async () => {
    const a = await mkPhoto(hash4(H), { sharpness: 100 }), b = await mkPhoto(hash4(H), { sharpness: 180 });
    const milo = await mkPerson("Milo"), sal = await mkPerson("Sal"), other = await mkPerson("Ann");
    for (const p of [a, b]) { await tag(p, milo); await tag(p, sal); }
    await tag(a, other);
    for (const p of [a, b]) await assert(p, "date_earliest", "1971-01-01", "claude", false), await assert(p, "date_latest", "1971-12-31", "claude", false);
    const [pair] = (await get(KID, "/api/duplicates")).pairs;
    expect(pair.sharper).toBe(b);
    expect(pair.keep).toBe(b);
    expect(pair.a).toMatchObject({ id: a, date_label: "1971", batch_id: "unsorted", sensitive: false });
    expect(pair.reasons).toEqual(["the pictures match exactly", "same faces (Milo, Sal)", "both dated 1971"]);
  });

  it("leaves out hidden, back, discarded, document, already resolved and dismissed photos", async () => {
    const a = await mkPhoto(hash4(H));
    const hidden = await mkPhoto(hash4(H));
    await E.DB.prepare("UPDATE photos SET hidden_by = ?, hidden_at = 1 WHERE id = ?").bind(ADMIN, hidden).run();
    await mkPhoto(hash4(H), { back_of: a });
    await mkPhoto(hash4(H), { discarded: 1 });
    await mkPhoto(hash4(H), { media: "document" });
    const resolved = await mkPhoto(hash4(H));
    await E.DB.prepare("UPDATE photos SET duplicate_of = ? WHERE id = ?").bind(a, resolved).run();
    const dismissed = await mkPhoto(hash4(H));
    await E.DB.prepare("INSERT INTO duplicate_dismissed (a, b, answer, created_by, created_at) VALUES (?, ?, 'both', ?, 0)").bind(...ord(a, dismissed), ADMIN).run();
    expect(await pairsOf()).toEqual([]);
    await mkPhoto(null); // not hashed yet
    expect((await get(ADMIN, "/api/duplicates/count")).count).toBe(0);
  });
});

describe("same print scanned twice: answers", () => {
  it("keep: copies confirmed dates, place and people to the kept scan, never over its own, and hides the other", async () => {
    const kept = await mkPhoto(hash4(H)), other = await mkPhoto(hash4(flip(H, [5])));
    const milo = await mkPerson("Milo");
    await tag(other, milo);
    await assert(kept, "date_earliest", "1980-01-01", "claude", false); // an AI guess: replaced
    await assert(kept, "date_latest", "1985-12-31", "claude", false);
    await assert(kept, "event", "Picnic", "user", true); // a person's: kept
    await assert(other, "date_earliest", "1971-06-01", "user", true);
    await assert(other, "date_latest", "1971-06-30", "user", true);
    await assert(other, "place", { name: "Lake Morton" }, "user", true);
    await assert(other, "event", "Birthday", "user", true);
    await assert(other, "description", "On the dock", "claude", false); // not a person's: not copied

    const r = (await (await req(MOM, "/api/duplicates/resolve", { a: other, b: kept, action: "keep", keep: kept })).json()) as any;
    expect(r).toMatchObject({ ok: true, hidden: other, copied: { date: 1, place: 1, event: 0, description: 0, person: 1 }, conflicts: 1 });
    const s = await shown(kept);
    expect([s.date_earliest.value, s.date_latest.value, s.date_earliest.source, s.date_earliest.locked]).toEqual(["1971-06-01", "1971-06-30", "user", true]);
    expect(s.place.value).toMatchObject({ name: "Lake Morton" });
    expect(s.event.value).toBe("Picnic");
    expect(s.description).toBeUndefined();
    const face = await E.DB.prepare("SELECT x, y, w, h, manual, status FROM faces WHERE photo_id = ? AND person_id = ?").bind(kept, milo).first();
    expect(face).toEqual({ x: 0, y: 0, w: 1, h: 1, manual: 1, status: "confirmed" });

    const row = await E.DB.prepare("SELECT hidden_by, duplicate_of FROM photos WHERE id = ?").bind(other).first();
    expect(row).toEqual({ hidden_by: MOM, duplicate_of: kept });
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM faces WHERE photo_id = ?").bind(other).first("n")).toBe(1); // nothing deleted
    expect((await get(MOM, "/api/hidden")).photos.map((p: any) => p.id)).toEqual([other]);
    expect((await req(KID, `/api/photos/${other}`)).status).toBe(404);
    expect(await pairsOf()).toEqual([]);
    // a second tap is fine; unhiding brings it back without pairing it again
    expect((await req(MOM, "/api/duplicates/resolve", { a: kept, b: other, action: "keep", keep: kept })).status).toBe(200);
    expect((await req(MOM, `/api/photos/${other}/unhide`, {})).status).toBe(200);
    expect((await req(KID, `/api/photos/${other}`)).status).toBe(200);
    expect(await pairsOf()).toEqual([]);
  });

  it("keep: the kept scan takes the stricter privacy (sensitive, per-person deny), never an allow", async () => {
    const kept = await mkPhoto(hash4(H)), other = await mkPhoto(hash4(flip(H, [3])));
    const sal = await mkPerson("Sal"), rita = await mkPerson("Rita");
    await E.DB.prepare("UPDATE photos SET sensitive_by = ?, sensitive_at = 5 WHERE id = ?").bind(ADMIN, other).run();
    const ov = (photo: string, person: string, d: string) => E.DB.prepare(
      "INSERT INTO egress_overrides (photo_id, person_id, decision, decided_by, decided_at) VALUES (?, ?, ?, ?, 1)").bind(photo, person, d, ADMIN).run();
    await ov(other, sal, "deny"); await ov(other, rita, "allow"); await ov(kept, sal, "allow");

    expect((await req(MOM, "/api/duplicates/resolve", { a: kept, b: other, action: "keep", keep: kept })).status).toBe(200);
    expect(await E.DB.prepare("SELECT sensitive_by, sensitive_at FROM photos WHERE id = ?").bind(kept).first()).toEqual({ sensitive_by: ADMIN, sensitive_at: 5 });
    const { results } = await E.DB.prepare("SELECT person_id, decision FROM egress_overrides WHERE photo_id = ? ORDER BY person_id").bind(kept).all();
    expect(results).toEqual([{ person_id: sal, decision: "deny" }]); // Sal's allow on the kept scan became deny; Rita's allow did not come over
  });

  it("both and different are remembered, and asked once", async () => {
    const a = await mkPhoto(hash4(H)), b = await mkPhoto(hash4(H)), c = await mkPhoto(hash4(H));
    expect((await req(KID, "/api/duplicates/resolve", { a: b, b: a, action: "both" })).status).toBe(200);
    expect((await req(KID, "/api/duplicates/resolve", { a: a, b: b, action: "both" })).status).toBe(200);
    expect((await req(KID, "/api/duplicates/resolve", { a, b: c, action: "different" })).status).toBe(200);
    const { results } = await E.DB.prepare("SELECT a, b, answer FROM duplicate_dismissed ORDER BY answer").all();
    expect(results).toEqual([{ a: ord(a, b)[0], b: ord(a, b)[1], answer: "both" }, { a: ord(a, c)[0], b: ord(a, c)[1], answer: "different" }]);
    expect(await pairsOf()).toEqual([[...ord(b, c), 0]]);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE hidden_at IS NOT NULL").first("n"))).toBe(0);
  });

  it("refuses a bad body (400), a pair it does not suggest (409), a hidden photo (404) and no sign-in (401)", async () => {
    const a = await mkPhoto(hash4(H)), b = await mkPhoto(hash4(H)), far = await mkPhoto(hash4(FAR, [FAR, FAR, FAR]));
    for (const body of [
      { a, b, action: "keep" }, { a, b, action: "keep", keep: far }, { a, b: a, action: "both" }, { a, b, action: "merge" },
      { a, b, action: "both", keep: a }, { a: "x", b, action: "both" }, null,
    ]) expect((await req(KID, "/api/duplicates/resolve", body)).status).toBe(400);
    expect((await req(KID, "/api/duplicates/resolve", { a, b: far, action: "keep", keep: a })).status).toBe(409);
    await E.DB.prepare("UPDATE photos SET hidden_by = ?, hidden_at = 1 WHERE id = ?").bind(ADMIN, b).run();
    expect((await req(KID, "/api/duplicates/resolve", { a, b, action: "both" })).status).toBe(404);
    expect((await req(null, "/api/duplicates")).status).toBe(401);
    expect((await req(null, "/api/duplicates/resolve", { a, b, action: "both" })).status).toBe(401);
  });
});

describe("same print scanned twice: homelab", () => {
  it("takes the hash with a new scan, lists photos without one, and takes a backfilled hash", async () => {
    const body = { sha256: "a".repeat(64), ext: "png", bytes: 3, width: 10, height: 10, dpi: null, source_name: "s.png", dhash: hash4(H), sharpness: 12.5 };
    expect((await agent("/agent/photos", { ...body, dhash: "nothex" })).status).toBe(400);
    expect((await agent("/agent/photos", { ...body, sharpness: -1 })).status).toBe(400);
    const { id } = (await (await agent("/agent/photos", body)).json()) as any;
    expect(await E.DB.prepare("SELECT dhash, sharpness FROM photos WHERE id = ?").bind(id).first()).toEqual({ dhash: hash4(H), sharpness: 12.5 });

    const old = await mkPhoto(null);
    await mkPhoto(null, { back_of: old });
    expect(((await (await agent("/agent/duplicates/unhashed")).json()) as any).photos).toEqual([{ id: old }]);
    expect(((await (await agent(`/agent/duplicates/unhashed?after=${old}`)).json()) as any).photos).toEqual([]);
    expect((await agent(`/agent/photos/${old}/dhash`, { dhash: "zz" })).status).toBe(400);
    expect((await agent(`/agent/photos/${old}/dhash`, { dhash: hash4(H), sharpness: 3 })).status).toBe(200);
    expect(((await (await agent("/agent/duplicates/unhashed")).json()) as any).photos).toEqual([]);
    expect((await req(KID, "/agent/duplicates/unhashed")).status).toBe(401);
  });
});
