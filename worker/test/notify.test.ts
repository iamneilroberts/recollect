// Email digests by kind (Resend) and phone push (Web Push), on real D1. Only fetch to Resend and the push services
// (and Access's certs) is mocked.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";
import { buildDigest, runNotifications, senderFor } from "../src/notify";
import { runPush } from "../src/push";
import { b64u, concat, contentKeys, encrypt } from "../src/webpush";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
const HOUR = 3_600_000;
const NELL_U = "nell.u@example.com";
const ELLA = "ella@example.com", KAT = "kat@example.com", SAL = "sal@example.com", OTTO = "otto@example.com", BEA = "bea@example.com";
const pid: Record<string, string> = {};
let key: CryptoKeyPair;
let V: any; // env with VAPID keys
let vapidPublic: CryptoKey;

type Hit = { url: string; method: string; headers: Headers; body: Uint8Array };
const hits: Hit[] = [];
const status = new Map<string, number>(); // push endpoint -> status to answer (default 201)
let resendStatus = 200;

beforeAll(async () => {
  key = (await generateKeyPair("RS256", { extractable: true })) as CryptoKeyPair;
  const jwk: JWK = { ...(await exportJWK(key.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    const body = init?.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init?.body ?? ""));
    hits.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body });
    if (url === "https://api.resend.com/emails") return Response.json(resendStatus === 200 ? { id: "x" } : { message: "nope" }, { status: resendStatus });
    if (url.startsWith("https://web.push.apple.com/")) return new Response(null, { status: status.get(url) ?? 201 });
    throw new Error(`unexpected fetch ${url}`);
  });
  const vk = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const j = (await crypto.subtle.exportKey("jwk", vk.privateKey)) as JsonWebKey;
  vapidPublic = vk.publicKey;
  V = { ...E, VAPID_PUBLIC_KEY: b64u.enc(concat(new Uint8Array([4]), b64u.dec(j.x!), b64u.dec(j.y!))), VAPID_PRIVATE_KEY: j.d };
});

beforeEach(async () => {
  hits.length = 0;
  status.clear();
  resendStatus = 200;
  await E.DB.exec(
    "DELETE FROM join_requests; DELETE FROM activity; DELETE FROM comments; DELETE FROM reactions; DELETE FROM settings; DELETE FROM notify_prefs; DELETE FROM notify_outbox; DELETE FROM push_subs; DELETE FROM push_state; DELETE FROM audit_log; DELETE FROM faces; DELETE FROM photos; DELETE FROM users; DELETE FROM people;",
  );
  for (const [email, role, name] of [[ELLA, "admin", null], [KAT, "member", "Kat"], [SAL, "member", "Sal"], [OTTO, "member", "Otto"], [BEA, "member", "Bea"], [NELL_U, "member", "Nell"]] as const) {
    let p: string | null = null;
    if (name) {
      p = pid[email] = newId();
      await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES (?, ?, 'x', 0, 0)").bind(p, name).run();
    }
    await E.DB.prepare("INSERT INTO users (email, role, created_at, person_id) VALUES (?, ?, 0, ?)").bind(email, role, p).run();
  }
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = async (method: string, path: string, email: string, body?: unknown, e: any = E) =>
  app.fetch(new Request(`https://x.test${path}`, {
    method, headers: { "Cf-Access-Jwt-Assertion": await jwt({ email }), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  }), e);
const ok = async (method: string, path: string, email: string, body?: unknown, e: any = E) => {
  const r = await call(method, path, email, body, e);
  expect(r.status, `${method} ${path}: ${await r.clone().text()}`).toBe(200);
  return r.json() as Promise<any>;
};
const prefs = async (email: string) => (await ok("GET", "/api/notify", email)).prefs;

/** A ready photo with confirmed faces of these users. */
async function photo(who: string[] = [], o: { hidden?: boolean } = {}) {
  const id = newId();
  await E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, hidden_by, hidden_at) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 0, ?, ?)")
    .bind(id, id, o.hidden ? ELLA : null, o.hidden ? 1 : null).run();
  for (const w of who)
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, 'confirmed', ?, 0, 0)")
      .bind(newId(), id, pid[w]).run();
  return id;
}
const comment = (p: string, text: string, email: string) => ok("POST", `/api/photos/${p}/comments`, email, { text });
const react = (p: string, emoji: string, email: string) => ok("POST", `/api/photos/${p}/reactions`, email, { emoji });
/** An activity row at a chosen time (the cadence tests run the clock ahead of real time). */
const event = (at: number, actor: string, kind: string, p: string, detail: string | null = null) =>
  E.DB.prepare("INSERT INTO activity (at, actor_email, kind, photo_id, detail) VALUES (?, ?, ?, ?, ?)").bind(at, actor, kind, p, detail).run();
/** The next time after now that is hour `h`:00 UTC. */
const next = (h: number) => { let t = Date.now() - (Date.now() % HOUR) + HOUR; while (new Date(t).getUTCHours() !== h) t += HOUR; return t; };
const outbox = async () => (await E.DB.prepare("SELECT email, subject, body, kind, sent_via, error FROM notify_outbox ORDER BY id").all()).results as any[];

describe("email kinds", () => {
  it("activity email is opt-in; admins get join requests by default; the old new_photo_of_me switch carries over", async () => {
    const p = await prefs(SAL);
    expect(p).toMatchObject({ email_reaction: false, email_comment: false, email_edit: false, email_new_photo_of_me: false, email_join_request: false,
      share_request: false, question: false, family_week: false });
    expect((await prefs(ELLA)).email_join_request).toBe(true);
    expect((await ok("PUT", "/api/notify", ELLA, { email_join_request: false })).prefs.email_join_request).toBe(false);
    // a saved 0016 row counts until the new switch is saved; PUT still takes the old name
    await E.DB.prepare("INSERT INTO notify_prefs (email, kind, enabled) VALUES (?, 'new_photo_of_me', 1)").bind(SAL).run();
    expect((await prefs(SAL)).email_new_photo_of_me).toBe(true);
    expect((await prefs(SAL)).new_photo_of_me).toBeUndefined();
    expect((await ok("PUT", "/api/notify", SAL, { new_photo_of_me: false })).prefs.email_new_photo_of_me).toBe(false);
    expect((await call("PUT", "/api/notify", SAL, { tz: "Mars/Olympus" })).status).toBe(400);
    expect((await call("PUT", "/api/notify", SAL, { email_bogus: true })).status).toBe(400);
    await ok("PUT", "/api/notify", SAL, { tz: "America/New_York" });
    expect(await E.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(`notify_tz:${SAL}`).first()).toEqual({ value: "America/New_York" });
  });

  it("the digest has the Activity lines and links, and no image URLs", async () => {
    const a = await photo([SAL]), b = await photo([SAL]);
    await comment(a, "Lovely hat", KAT);
    await react(b, "❤️", BEA);
    await comment(a, "My own comment", SAL); // never about your own actions
    expect(await buildDigest(E.DB, SAL, 0)).toBeNull(); // off until turned on
    await ok("PUT", "/api/notify", SAL, { email_comment: true, email_reaction: true });
    const d = (await buildDigest(E.DB, SAL, 0))!;
    expect(d.text).toContain(`- Kat commented on a photo of you: https://recollect.family/#/photo/${a}`);
    expect(d.text).toContain(`- Bea reacted to a photo of you ❤️: https://recollect.family/#/photo/${b}`);
    expect(d.text).toContain("See it all: https://recollect.family/#/activity");
    expect(d.text).toContain("Change what you get: https://recollect.family/#/settings");
    expect(d.text).not.toMatch(/\/img\/|thumb|\.png|\.jpe?g|copies|Lovely hat|Sal commented/);
    expect(d.subject).toBe("Recollect: 2 new things for you");
  });

  it("at most one digest a day, from 8 am to 9 pm local, with only what is new", async () => {
    await ok("PUT", "/api/notify", SAL, { email_comment: true, tz: "UTC" });
    const a = await photo([SAL]), six = next(6);
    await event(six - HOUR, KAT, "comment", a);
    await runNotifications(E, six); // 6 am: held
    expect(await outbox()).toEqual([]);
    await runNotifications(E, six + 3 * HOUR + 20 * 60_000); // 9:20: digests are built only in the first 10 minutes of an hour
    expect(await outbox()).toEqual([]);
    await runNotifications(E, six + 3 * HOUR); // 9 am
    expect((await outbox()).map((m) => [m.email, m.kind, m.sent_via])).toEqual([[SAL, "digest", "log"]]);
    await event(six + 3.5 * HOUR, OTTO, "comment", a);
    await runNotifications(E, six + 4 * HOUR); // same day: waits
    expect(await outbox()).toHaveLength(1);
    await runNotifications(E, six + 27 * HOUR); // 9 am the next day: only Otto's
    const m = await outbox();
    expect(m).toHaveLength(2);
    expect(m[1].body).toContain("Otto commented");
    expect(m[1].body).not.toContain("Kat commented");
  });

  it("the weekly recap goes out Sunday morning in the user's time zone, once, with counts and no images", async () => {
    await ok("PUT", "/api/notify", SAL, { family_week: true, tz: "UTC" });
    let sun = next(9);
    while (new Date(sun).getUTCDay() !== 0) sun += 24 * HOUR;
    const a = await photo([SAL]), b = await photo();
    await E.DB.prepare("UPDATE photos SET ready_at = ? WHERE id IN (?, ?)").bind(sun - 24 * HOUR, a, b).run();
    await E.DB.prepare("INSERT INTO activity (at, actor_email, kind, photo_id, person_id, detail) VALUES (?, ?, 'face_confirmed', ?, ?, 'f')")
      .bind(sun - 48 * HOUR, KAT, a, pid[SAL]).run();
    await event(sun - 30 * HOUR, KAT, "comment", a);
    await event(sun - 30 * HOUR, OTTO, "comment", a);
    await event(sun - 30 * HOUR, BEA, "reaction", a, "❤️");
    await runNotifications(E, sun - 24 * HOUR); // Saturday 9 am
    await runNotifications(E, sun - 2 * HOUR); // Sunday 7 am
    expect(await outbox()).toEqual([]);
    await runNotifications(E, sun);
    const m = await outbox();
    expect(m.map((x) => [x.email, x.kind, x.subject])).toEqual([[SAL, "week", "Recollect: your family's week"]]);
    expect(m[0].body).toContain("- 2 new photos in the family album");
    expect(m[0].body).toContain("- 1 new photo of you");
    expect(m[0].body).toContain("- 2 comments and 1 reaction on photos of you");
    expect(m[0].body).not.toMatch(/\/img\/|thumb|\.png|\.jpe?g/);
    await runNotifications(E, sun + HOUR);
    expect(await outbox()).toHaveLength(1);
  });

  it("sends through Resend when its key is set; logs otherwise", async () => {
    expect(senderFor(E).name).toBe("log");
    expect((await ok("GET", "/api/notify", SAL)).sending).toBe(false);
    const R = { ...E, RESEND_API_KEY: "re_test_key" };
    expect(senderFor(R).name).toBe("resend");
    await ok("PUT", "/api/notify", SAL, { email_comment: true, tz: "UTC" });
    const a = await photo([SAL]), noon = next(12);
    await event(noon - HOUR, KAT, "comment", a);
    await runNotifications(R, noon);
    const r = hits.filter((h) => h.url === "https://api.resend.com/emails");
    expect(r).toHaveLength(1);
    expect(r[0].method).toBe("POST");
    expect(r[0].headers.get("Authorization")).toBe("Bearer re_test_key");
    expect(r[0].headers.get("Content-Type")).toBe("application/json");
    expect(r[0].headers.get("Idempotency-Key")).toMatch(/^recollect-outbox-\d+$/);
    const body = JSON.parse(new TextDecoder().decode(r[0].body));
    expect(Object.keys(body).sort()).toEqual(["from", "subject", "text", "to"]);
    expect(body).toMatchObject({ from: "Recollect <notify@recollect.family>", to: [SAL], subject: "Recollect: 1 new thing for you" });
    expect(body.text).toContain("Kat commented on a photo of you");
    expect((await outbox())[0].sent_via).toBe("resend");
  });

  it("a 5xx or 429 from Resend leaves the email waiting; another 4xx fails it for good", async () => {
    const R = { ...E, RESEND_API_KEY: "re_test_key" };
    const resends = () => hits.filter((h) => h.url === "https://api.resend.com/emails").length;
    await ok("PUT", "/api/notify", SAL, { email_comment: true, tz: "UTC" });
    const a = await photo([SAL]), noon = next(12);
    await event(noon - HOUR, KAT, "comment", a);
    resendStatus = 500;
    await runNotifications(R, noon);
    expect((await outbox())[0]).toMatchObject({ sent_via: null, error: expect.stringContaining("resend 500") });
    resendStatus = 429;
    await runNotifications(R, noon + 10 * 60_000);
    expect((await outbox())[0]).toMatchObject({ sent_via: null, error: expect.stringContaining("resend 429") });
    resendStatus = 422;
    await runNotifications(R, noon + 20 * 60_000);
    expect((await outbox())[0]).toMatchObject({ sent_via: "failed:422", error: expect.stringContaining("resend 422") });
    expect(resends()).toBe(3);
    resendStatus = 200;
    await runNotifications(R, noon + 30 * 60_000); // not tried again
    expect(resends()).toBe(3);
    expect(await outbox()).toHaveLength(1);
  });

  it("the migration's baseline row keeps the first digest to what is new", async () => {
    await ok("PUT", "/api/notify", SAL, { email_comment: true, tz: "UTC" });
    const a = await photo([SAL]), noon = next(12);
    await event(Date.now() - 3 * 24 * HOUR, KAT, "comment", a); // the week-old backlog
    const sql = (E.TEST_MIGRATIONS as { name: string; queries: string[] }[]).find((m) => m.name.startsWith("0039"))!.queries.find((q) => q.includes("'baseline'"))!;
    await E.DB.prepare(sql).run(); // as when 0039 runs on a database that has users
    expect((await outbox()).map((m) => [m.email, m.sent_via])).toContainEqual([SAL, "baseline"]);
    await runNotifications(E, noon + 24 * HOUR); // the next day: nothing new
    expect((await outbox()).filter((m) => m.sent_via !== "baseline")).toEqual([]);
    await event(noon + 23 * HOUR, OTTO, "comment", a);
    await runNotifications(E, noon + 48 * HOUR);
    const m = (await outbox()).filter((x) => x.sent_via !== "baseline");
    expect(m).toHaveLength(1);
    expect(m[0].body).toContain("Otto commented");
    expect(m[0].body).not.toContain("Kat commented");
  });
});

describe("join request email", () => {
  it("nothing a stranger wrote can be read as a link", async () => {
    await ok("POST", "/api/join/request", "nell@example.com",
      { name: "Nell evil.example.com", relation: "Friend", detail: "see https://x.io/a or www.bad.net, from St. Louis, e.g. Ohio.", message: "", ref: "" });
    const [m] = await outbox();
    expect(m.subject).toBe("Someone asked to join Recollect");
    expect(m.body).toContain("Nell [link removed] asked to join Recollect (Friend: see [link removed] or [link removed] from St. Louis, e.g. Ohio.).");
    expect(m.body.replace(/https:\/\/recollect\.family\S*/g, "")).not.toMatch(/:\/\/|www\.|example\.com|x\.io|bad\.net/);
  });

  const NELL = "nell@example.com", NED = "ned@example.com";
  const ask = (email: string, name: string, detail = "") => ok("POST", "/api/join/request", email, { name, relation: "Cousin", detail, message: "", ref: "" });

  it("a new request queues one email to each admin who wants them, sent on the next run, without the requester's email", async () => {
    await ask(NELL, "Nell", "Kat's cousin");
    let m = await outbox();
    expect(m.map((x) => [x.email, x.kind, x.subject])).toEqual([[ELLA, "join", "Someone asked to join Recollect"]]);
    expect(m[0].body).toContain("Nell asked to join Recollect (Cousin: Kat's cousin).");
    expect(m[0].body).toContain("https://recollect.family/#/admin");
    expect(m[0].body).not.toContain(NELL);
    await ask(NELL, "Nell B", "edited"); // editing a waiting request: no second email
    expect(await outbox()).toHaveLength(1);
    await runNotifications(E, next(3)); // any hour; not a digest
    expect((await outbox())[0].sent_via).toBe("log");
    await ok("PUT", "/api/notify", ELLA, { email_join_request: false });
    await ask(NED, "Ned");
    expect(await outbox()).toHaveLength(1);
    // a join email doesn't count as the day's digest
    await ok("PUT", "/api/notify", ELLA, { email_comment: true, tz: "UTC" });
    const p = await photo(), noon = next(12);
    // Ella commented on the photo first, so later comments on it reach her
    await E.DB.prepare("INSERT INTO comments (id, photo_id, author, text, created_at) VALUES (?, ?, ?, 'x', ?)").bind(newId(), p, ELLA, noon - 3 * HOUR).run();
    await event(noon - HOUR, KAT, "comment", p);
    await runNotifications(E, noon);
    m = await outbox();
    expect(m.map((x) => [x.email, x.kind])).toEqual([[ELLA, "join"], [ELLA, "digest"]]);
  });
});

// ---- push ----

type Device = { endpoint: string; ua: CryptoKeyPair; uaPub: Uint8Array; auth: Uint8Array };
async function device(email: string, tz = "UTC"): Promise<Device> {
  const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const uaPub = new Uint8Array((await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const endpoint = `https://web.push.apple.com/${newId()}`;
  await ok("POST", "/api/push/subscribe", email, { endpoint, keys: { p256dh: b64u.enc(uaPub), auth: b64u.enc(auth) }, tz }, V);
  return { endpoint, ua, uaPub, auth };
}

/** Decrypts an aes128gcm push body the way a browser does (RFC 8291), with HKDF written out here, not taken from src. */
async function open(d: Device, body: Uint8Array) {
  const salt = body.slice(0, 16), rs = new DataView(body.buffer, body.byteOffset).getUint32(16), idlen = body[20];
  expect(rs).toBe(4096);
  const asPub = body.slice(21, 21 + idlen), ct = body.slice(21 + idlen);
  const as = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: as } as any, d.ua.privateKey, 256));
  const te = new TextEncoder();
  const h = async (s: Uint8Array, ikm: Uint8Array, info: Uint8Array, n: number) =>
    new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: s, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), n * 8));
  const ikm = await h(d.auth, secret, concat(te.encode("WebPush: info\0"), d.uaPub, asPub), 32);
  const cek = await h(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await h(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, k, ct));
  expect(pt[pt.length - 1]).toBe(2);
  return JSON.parse(new TextDecoder().decode(pt.slice(0, -1)));
}
const pushesTo = (d: Device) => hits.filter((h) => h.url === d.endpoint);

describe("web push crypto", () => {
  it("matches the RFC 8291 Appendix A intermediate values", async () => {
    const u = (s: string) => b64u.dec(s.replace(/\s/g, ""));
    const asPub = u("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
    const uaPub = u("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4");
    const asPriv = await crypto.subtle.importKey("jwk",
      { kty: "EC", crv: "P-256", x: b64u.enc(asPub.slice(1, 33)), y: b64u.enc(asPub.slice(33)), d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" },
      { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const ua = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: ua } as any, asPriv, 256));
    expect(b64u.enc(secret)).toBe("kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs");
    const { cek, nonce } = await contentKeys(secret, u("BTBZMqHH6r4Tts7J_aSIgg"), uaPub, asPub, u("DGv6ra1nlYgDCS1FRnbzlw"));
    expect(b64u.enc(cek)).toBe("oIhVW04MRdy2XN9CiKLxTg");
    expect(b64u.enc(nonce)).toBe("4h_95klXJ5E_qnoN");
    const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, u("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0 byBiZSBhIHdhdGVybWVsb24C")));
    expect(b64u.enc(ct)).toBe("8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ");
  });

  it("round-trips a message, and signs a VAPID JWT the public key verifies", async () => {
    const d = await device(SAL);
    const body = await encrypt(new TextEncoder().encode(JSON.stringify({ hello: "Nell" })), d.uaPub, d.auth);
    expect(await open(d, body)).toEqual({ hello: "Nell" });
    const a = await photo([SAL]);
    await comment(a, "Hi", KAT);
    await runPush(V, next(14));
    const [h] = pushesTo(d);
    expect(h.headers.get("Content-Encoding")).toBe("aes128gcm");
    expect(h.headers.get("TTL")).toBe("86400");
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h.headers.get("Authorization")!)!;
    expect(m[4]).toBe(V.VAPID_PUBLIC_KEY);
    const claims = JSON.parse(new TextDecoder().decode(b64u.dec(m[2])));
    expect(claims).toMatchObject({ aud: "https://web.push.apple.com", sub: "https://recollect.family" });
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, vapidPublic, b64u.dec(m[3]), new TextEncoder().encode(`${m[1]}.${m[2]}`))).toBe(true);
  });
});

describe("push", () => {
  it("goes to the people in the photo, never to the actor, never for hidden photos, and keeps to each switch", async () => {
    const sal = await device(SAL), kat = await device(KAT);
    const a = await photo([SAL]), hid = await photo([SAL], { hidden: true });
    await comment(a, "Lovely", KAT);
    await comment(hid, "Secret", ELLA);
    const t = next(14);
    await runPush(V, t);
    expect(pushesTo(kat)).toEqual([]);
    expect(pushesTo(sal)).toHaveLength(1);
    expect(await open(sal, pushesTo(sal)[0].body)).toEqual({ title: "Recollect", body: "Kat commented on a photo of you", url: `https://recollect.family/#/photo/${a}`, badge: 1 });
    await ok("PUT", "/api/notify", SAL, { push_comment: false });
    await comment(a, "Again", OTTO);
    await runPush(V, t + 2 * HOUR);
    expect(pushesTo(sal)).toHaveLength(1);
  });

  it("at most one an hour, the rest summed up in the next", async () => {
    const sal = await device(SAL);
    const a = await photo([SAL]), b = await photo([SAL]);
    await comment(a, "One", KAT);
    const t = next(14);
    await runPush(V, t);
    expect(pushesTo(sal)).toHaveLength(1);
    await comment(a, "Two", OTTO);
    await comment(b, "Three", BEA);
    await react(b, "😂", NELL_U); // reactions wait for the evening roundup
    await runPush(V, t + 30 * 60_000);
    expect(pushesTo(sal)).toHaveLength(1);
    await runPush(V, t + 61 * 60_000);
    expect(pushesTo(sal)).toHaveLength(2);
    expect(await open(sal, pushesTo(sal)[1].body)).toMatchObject({ body: "Bea and Otto commented on 2 photos of you", url: "https://recollect.family/#/activity" });
    await runPush(V, t + 3 * HOUR); // nothing new
    expect(pushesTo(sal)).toHaveLength(2);
  });

  it("several people on several photos read as one line", async () => {
    const sal = await device(SAL);
    const a = await photo([SAL]), b = await photo([SAL]);
    await comment(a, "x", KAT);
    await comment(b, "y", OTTO);
    await comment(b, "z", BEA);
    await runPush(V, next(14));
    expect((await open(sal, pushesTo(sal)[0].body)).body).toBe("Bea and 2 others commented on 2 photos of you");
  });

  it("quiet hours hold the push until 8 am, then send one summary", async () => {
    const sal = await device(SAL, "UTC");
    const a = await photo([SAL]);
    await comment(a, "Late", KAT);
    const ten = next(22);
    await runPush(V, ten);
    await runPush(V, ten + 9 * HOUR); // 7 am
    expect(pushesTo(sal)).toEqual([]);
    await comment(a, "Later", OTTO);
    await runPush(V, ten + 10 * HOUR); // 8 am
    expect(pushesTo(sal)).toHaveLength(1);
    expect((await open(sal, pushesTo(sal)[0].body)).body).toBe("Otto and Kat commented on a photo of you");
  });

  it("reactions come once a day, in the evening roundup", async () => {
    const sal = await device(SAL);
    const a = await photo([SAL]), b = await photo([SAL]);
    await react(a, "❤️", KAT);
    await react(a, "😂", OTTO);
    await react(b, "❤️", BEA);
    const six = next(18);
    await runPush(V, six); // 6 pm: reactions never push on their own
    expect(pushesTo(sal)).toEqual([]);
    await runPush(V, six + HOUR); // 7 pm
    expect(pushesTo(sal)).toHaveLength(1);
    expect(await open(sal, pushesTo(sal)[0].body)).toMatchObject({ body: "3 people loved photos of you", url: "https://recollect.family/#/activity" });
    await react(b, "👍", NELL_U);
    await runPush(V, six + 2 * HOUR + 10 * 60_000); // 8:10 pm: one roundup a day
    expect(pushesTo(sal)).toHaveLength(1);
    await runPush(V, six + 25 * HOUR); // 7 pm the next day: only what came since
    expect(pushesTo(sal)).toHaveLength(2);
    expect((await open(sal, pushesTo(sal)[1].body)).body).toBe("Nell reacted to a photo of you");
  });

  it("no roundup without reactions, or with push_reaction off", async () => {
    const sal = await device(SAL);
    const a = await photo([SAL]), seven = next(19);
    await runPush(V, seven);
    expect(pushesTo(sal)).toEqual([]);
    await ok("PUT", "/api/notify", SAL, { push_reaction: false });
    await react(a, "❤️", KAT);
    await runPush(V, seven + 24 * HOUR);
    expect(pushesTo(sal)).toEqual([]);
  });

  it("at most 3 a day; the rest waits for the next day", async () => {
    const sal = await device(SAL);
    const a = await photo([SAL]), nine = next(9);
    const who = [KAT, OTTO, BEA, NELL_U];
    for (let i = 0; i < 4; i++) {
      await comment(a, `c${i}`, who[i]);
      await runPush(V, nine + i * HOUR);
    }
    expect(pushesTo(sal)).toHaveLength(3);
    expect(await E.DB.prepare("SELECT day_count FROM push_state WHERE email = ?").bind(SAL).first()).toEqual({ day_count: 3 });
    await runPush(V, nine + 10 * HOUR); // 7 pm, still that day
    expect(pushesTo(sal)).toHaveLength(3);
    await runPush(V, nine + 24 * HOUR); // the next morning
    expect(pushesTo(sal)).toHaveLength(4);
    expect((await open(sal, pushesTo(sal)[3].body)).body).toBe("Nell commented on a photo of you");
    expect(await E.DB.prepare("SELECT day_count FROM push_state WHERE email = ?").bind(SAL).first()).toEqual({ day_count: 1 });
  });

  it("edits don't push unless turned on", async () => {
    const sal = await device(SAL);
    expect((await prefs(SAL)).push_edit).toBe(false);
    const a = await photo([SAL]), t = next(14);
    await ok("PATCH", `/api/photos/${a}`, KAT, { caption: "At the lake" });
    await runPush(V, t);
    expect(pushesTo(sal)).toEqual([]);
    await ok("PUT", "/api/notify", SAL, { push_edit: true });
    await runPush(V, t + 2 * HOUR);
    expect(pushesTo(sal)).toHaveLength(1);
    expect((await open(sal, pushesTo(sal)[0].body)).body).toBe("Kat updated the caption of a photo of you");
  });

  it("a 410 removes the subscription", async () => {
    const sal = await device(SAL);
    status.set(sal.endpoint, 410);
    await comment(await photo([SAL]), "Hi", KAT);
    await runPush(V, next(14));
    expect(pushesTo(sal)).toHaveLength(1);
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM push_subs").first()).toEqual({ n: 0 });
  });

  it("does nothing without VAPID keys", async () => {
    expect(await ok("GET", "/api/push/key", SAL)).toEqual({ key: null });
    expect(await ok("GET", "/api/push/key", SAL, undefined, V)).toEqual({ key: V.VAPID_PUBLIC_KEY });
    await device(SAL);
    await comment(await photo([SAL]), "Hi", KAT);
    await runPush(E, next(14));
    expect(hits.filter((h) => h.url.startsWith("https://web.push.apple.com/"))).toEqual([]);
  });

  it("keeps at most 10 devices per person, the newest", async () => {
    const first = await device(SAL);
    for (let i = 0; i < 10; i++) await device(SAL);
    const { results } = await E.DB.prepare("SELECT endpoint FROM push_subs WHERE email = ?").bind(SAL).all();
    expect(results).toHaveLength(10);
    expect(results.map((r: any) => r.endpoint)).not.toContain(first.endpoint);
    await device(KAT); // other people's devices are their own
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM push_subs").first()).toEqual({ n: 11 });
  });

  it("takes subscriptions only to push services, with real keys; a device is turned off only by its user", async () => {
    const keys = { p256dh: b64u.enc(new Uint8Array(65).fill(4)), auth: b64u.enc(new Uint8Array(16)) };
    expect((await call("POST", "/api/push/subscribe", SAL, { endpoint: "https://evil.example.com/x", keys, tz: "UTC" })).status).toBe(400);
    expect((await call("POST", "/api/push/subscribe", SAL, { endpoint: "https://web.push.apple.com/x", keys: { ...keys, auth: "abc" }, tz: "UTC" })).status).toBe(400);
    expect((await call("POST", "/api/push/subscribe", SAL, { endpoint: "https://web.push.apple.com/x", keys, tz: "Nowhere/Land" })).status).toBe(400);
    const d = await device(SAL);
    await ok("POST", "/api/push/unsubscribe", KAT, { endpoint: d.endpoint });
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM push_subs").first()).toEqual({ n: 1 });
    await ok("POST", "/api/push/unsubscribe", SAL, { endpoint: d.endpoint });
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM push_subs").first()).toEqual({ n: 0 });
  });
});
