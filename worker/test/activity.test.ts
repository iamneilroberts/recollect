// Activity (0036): each event written by its real route, who sees it, grouping, the unread count and seen.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";
import { visibleEvents, type Cursor } from "../src/activity";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const ELLA = "ella@example.com", KAT = "kat@example.com", SAL = "sal@example.com", OTTO = "otto@example.com", BEA = "bea@example.com", NELL = "nell@example.com";
const pid: Record<string, string> = {};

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
    "DELETE FROM activity; DELETE FROM comments; DELETE FROM reactions; DELETE FROM questions; DELETE FROM assertions; DELETE FROM settings; DELETE FROM notify_prefs; DELETE FROM audit_log; DELETE FROM faces; DELETE FROM photos; DELETE FROM users; DELETE FROM people;",
  );
  for (const [email, role, name] of [[ELLA, "admin", null], [KAT, "member", "Kat"], [SAL, "member", "Sal"], [OTTO, "member", "Otto"], [BEA, "member", "Bea"], [NELL, "member", "Nell"]] as const) {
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
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const send = async (method: string, path: string, body: unknown, email: string) => {
  const r = await call(path, { method, headers: { "Cf-Access-Jwt-Assertion": await jwt({ email }), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  expect(r.status, `${method} ${path}: ${await r.clone().text()}`).toBe(200);
  return r.json() as Promise<any>;
};
const get = async (path: string, email: string) => (await call(path, { headers: { "Cf-Access-Jwt-Assertion": await jwt({ email }) } })).json() as Promise<any>;
const feed = async (email: string) => (await get("/api/activity", email)).items as any[];
const texts = async (email: string) => (await feed(email)).map((i) => i.text);
const count = async (email: string) => (await get("/api/activity/count", email)).unread as number;

/** A ready photo with these faces: [email of the linked person, status]. Returns the photo id and its face ids. */
async function photo(faces: [string, string][] = [], o: { hidden?: boolean; sensitive?: boolean } = {}) {
  const id = newId();
  await E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, hidden_by, hidden_at, sensitive_by, sensitive_at) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 0, ?, ?, ?, ?)")
    .bind(id, id, o.hidden ? ELLA : null, o.hidden ? 1 : null, o.sensitive ? ELLA : null, o.sensitive ? 1 : null).run();
  const ids: string[] = [];
  for (const [who, status] of faces) {
    const f = newId();
    ids.push(f);
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, 0, 0)")
      .bind(f, id, status, who ? pid[who] : null).run();
  }
  return { id, faces: ids };
}
const react = (p: string, emoji: string, email: string) => send("POST", `/api/photos/${p}/reactions`, { emoji }, email);
const comment = (p: string, text: string, email: string) => send("POST", `/api/photos/${p}/comments`, { text }, email);
const rows = async () => (await E.DB.prepare("SELECT kind, actor_email, photo_id, person_id, detail FROM activity ORDER BY id").all()).results as any[];

describe("who sees an event", () => {
  it("a confirmed face counts, a suggested one does not; the actor and people not in it see nothing", async () => {
    const a = await photo([[SAL, "confirmed"]]);
    const b = await photo([[OTTO, "suggested"]]);
    await react(a.id, "❤️", KAT);
    await react(b.id, "❤️", KAT);
    expect(await rows()).toHaveLength(2);
    expect(await texts(SAL)).toEqual(["Kat reacted to a photo of you"]);
    expect(await texts(OTTO)).toEqual([]);
    expect(await texts(KAT)).toEqual([]); // the actor
    expect(await texts(ELLA)).toEqual([]); // no linked person, never commented
    expect((await feed(SAL))[0]).toMatchObject({ kind: "reaction", emojis: ["❤️"], actors: ["Kat"], photos: [{ id: a.id }], photo_count: 1, unread: true });
  });

  it("taking a reaction back removes its event", async () => {
    const a = await photo([[SAL, "confirmed"]]);
    await react(a.id, "😂", KAT);
    await react(a.id, "😂", KAT); // toggled off
    expect(await rows()).toEqual([]);
    expect(await count(SAL)).toBe(0);
  });

  it("a commenter gets later comments on that photo, not earlier ones; deleting a comment removes its event", async () => {
    const a = await photo();
    await comment(a.id, "Who took this?", KAT);
    const c = await comment(a.id, "I think Bea did", SAL);
    expect(await texts(SAL)).toEqual([]); // Kat's comment came before Sal's
    expect(await feed(KAT)).toMatchObject([{ text: "Sal commented on a photo you commented on", quote: "I think Bea did" }]);
    await send("DELETE", `/api/photos/${a.id}/comments/${c.id}`, undefined, SAL);
    expect(await texts(KAT)).toEqual([]);
    expect((await rows()).map((r) => r.detail)).not.toContain(c.id);
    await react(a.id, "👍", OTTO); // later reactions reach the commenter too
    expect(await texts(KAT)).toEqual(["Otto reacted to a photo you commented on"]);
  });

  it("hidden and sensitive photos produce nothing, not even a count", async () => {
    const hid = await photo([[SAL, "confirmed"]], { hidden: true });
    const sen = await photo([[SAL, "confirmed"]], { sensitive: true });
    await react(hid.id, "❤️", ELLA); // an admin can open a hidden photo
    await react(sen.id, "❤️", KAT);
    expect(await rows()).toHaveLength(2);
    expect(await texts(SAL)).toEqual([]);
    expect(await count(SAL)).toBe(0);
    // hiding a photo later takes its old events away too
    const a = await photo([[SAL, "confirmed"]]);
    await comment(a.id, "Lovely", KAT);
    expect(await count(SAL)).toBe(1);
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = ? WHERE id = ?").bind(ELLA, a.id).run();
    expect(await count(SAL)).toBe(0);
  });
});

describe("events from their routes", () => {
  it("a person's caption, date and place edits; AI values are not events", async () => {
    const a = await photo([[SAL, "confirmed"]]), b = await photo([[SAL, "confirmed"]]);
    await send("PATCH", `/api/photos/${a.id}`, { caption: "At the lake" }, KAT);
    await send("PATCH", `/api/photos/${a.id}/fields`, { field: "date_earliest", value: "1975-01-01" }, KAT);
    await send("PATCH", `/api/photos/${a.id}/fields`, { field: "event", value: "Picnic" }, KAT); // not caption, date or place
    await send("POST", "/api/photos/bulk", { photo_ids: [a.id, b.id], place: { name: "Lake Ella", city: "Tallahassee", state: "FL" } }, KAT);
    expect((await rows()).map((r) => r.detail)).toEqual(["caption", "date", "place", "place"]);
    expect(await texts(SAL)).toEqual(["Kat updated the caption, date and place of 2 photos of you"]);
    // an AI value goes in as an assertion, not through these routes: no event
    await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, created_at) VALUES ('photo', ?, 'caption', '\"x\"', 'claude', 0.9, '[]', 'proposed', 0, 1)").bind(b.id).run();
    expect(await rows()).toHaveLength(4);
  });

  it("a face confirmed as you, by one face, in bulk, by placing it, or by bulk tagging", async () => {
    const a = await photo([[SAL, "suggested"]]), b = await photo([[SAL, "suggested"]]), c = await photo([["", "unknown"]]), d = await photo();
    await send("POST", `/api/faces/${a.faces[0]}`, { action: "confirm", person_id: pid[SAL] }, KAT);
    expect(await texts(SAL)).toEqual(["Kat tagged you in a photo"]);
    await send("POST", "/api/faces/bulk", { face_ids: [b.faces[0]], action: "confirm" }, OTTO);
    await send("POST", `/api/photos/${c.id}/faces`, { x: 0.5, y: 0.5, w: 0.1, h: 0.1, person_id: pid[SAL] }, KAT);
    await send("POST", "/api/photos/bulk", { photo_ids: [d.id], person_id: pid[SAL] }, KAT);
    expect((await rows()).map((r) => [r.kind, r.person_id])).toEqual(Array(4).fill(["face_confirmed", pid[SAL]]));
    expect(await feed(SAL)).toMatchObject([{ kind: "face_confirmed", text: "4 new photos of you, tagged by Kat and Otto", photo_count: 4, person_id: pid[SAL] }]);
    // a face confirmed as Sal is not news to the others in the photo, nor to Sal when Sal did it
    await send("POST", `/api/faces/${a.faces[0]}`, { action: "confirm", person_id: pid[SAL] }, KAT); // already Sal: no new row
    expect(await rows()).toHaveLength(4);
    const e = await photo([[SAL, "suggested"], [OTTO, "confirmed"]]);
    await send("POST", `/api/faces/${e.faces[0]}`, { action: "confirm", person_id: pid[SAL] }, SAL);
    expect(await count(OTTO)).toBe(0);
    expect((await texts(SAL))).toHaveLength(1);
  });

  it("a question answered", async () => {
    const a = await photo([[SAL, "confirmed"]]), q = newId();
    await E.DB.prepare("INSERT INTO questions (id, photo_id, text, asked_by, ask_to, status, created_at) VALUES (?, ?, 'Where was this?', ?, NULL, 'open', 1)").bind(q, a.id, ELLA).run();
    await send("POST", `/api/photos/${a.id}/answer`, { question_id: q, answer: "Grandma's porch" }, KAT);
    expect(await texts(SAL)).toEqual(["Kat answered a question about a photo of you"]);
  });
});

describe("grouping, unread and seen", () => {
  it("coalesces people on one photo and one person on several photos", async () => {
    const a = await photo([[SAL, "confirmed"]]), b = await photo([[SAL, "confirmed"]]), c = await photo([[SAL, "confirmed"]]);
    for (const who of [KAT, OTTO, BEA, NELL]) await react(a.id, "❤️", who);
    await react(a.id, "😮", OTTO);
    await comment(b.id, "So young!", KAT);
    await comment(c.id, "Love it", KAT);
    const items = await feed(SAL);
    expect(items.map((i) => i.text)).toEqual(["Kat commented on 2 photos of you", "Otto and 3 others reacted to a photo of you"]);
    expect(items[1]).toMatchObject({ actors: ["Otto", "Nell", "Bea", "Kat"], emojis: ["😮", "❤️"], photo_count: 1 });
    expect(items[0]).toMatchObject({ quote: null, photo_count: 2 });
    expect(await count(SAL)).toBe(2);
  });

  it("seen clears the count, never moves back, and stops at now", async () => {
    const a = await photo([[SAL, "confirmed"]]);
    await react(a.id, "❤️", KAT);
    const { items, seen } = await get("/api/activity", SAL);
    expect(seen).toBe(0);
    await send("POST", "/api/activity/seen", { at: items[0].at }, SAL);
    expect(await count(SAL)).toBe(0);
    expect((await feed(SAL))[0].unread).toBe(false);
    await send("POST", "/api/activity/seen", { at: 5 }, SAL); // back: ignored
    expect((await get("/api/activity", SAL)).seen).toBe(items[0].at);
    await send("POST", "/api/activity/seen", { at: Date.now() + 86_400_000 }, SAL); // the future: clamped to now
    const s = (await get("/api/activity", SAL)).seen;
    expect(s).toBeLessThanOrEqual(Date.now());
    await new Promise((r) => setTimeout(r, 5));
    await comment(a.id, "Again", OTTO); // something after now still counts
    expect(await count(SAL)).toBe(1);
    expect(await count(KAT)).toBe(0); // per person
    expect((await call("/api/activity/seen", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": await jwt({ email: SAL }), "Content-Type": "application/json" }, body: "{\"at\":-1}" })).status).toBe(400);
  });

  it("a kind switched off in Settings leaves the page and the count", async () => {
    const a = await photo([[SAL, "confirmed"]]);
    await react(a.id, "❤️", KAT);
    await comment(a.id, "Hi", KAT);
    await send("PUT", "/api/notify", { activity_reaction: false }, SAL);
    expect(await texts(SAL)).toEqual(["Kat commented on a photo of you"]);
    expect(await count(SAL)).toBe(1);
  });

  it("pages through 250 events from one bulk action (one shared time) and an older one: each once, none lost", async () => {
    const older = await photo([[SAL, "confirmed"]]);
    await react(older.id, "❤️", KAT);
    await new Promise((r) => setTimeout(r, 5));
    const ids = Array.from({ length: 250 }, () => newId());
    await E.DB.batch(ids.map((id) => E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 0)").bind(id, id)));
    await send("POST", "/api/photos/bulk", { photo_ids: ids, person_id: pid[SAL] }, KAT); // 250 face_confirmed rows, one `at`
    expect(new Set((await rows()).filter((r) => r.kind === "face_confirmed").map((r) => r.photo_id)).size).toBe(250);
    // the route: two pages, the bulk group split across them, every photo counted once, the older reaction reached
    const pages: any[] = [];
    let before: string | null = null;
    do {
      const p: any = await get(`/api/activity${before ? `?before=${encodeURIComponent(before)}` : ""}`, SAL);
      pages.push(p);
      before = p.next;
    } while (before && pages.length < 5);
    expect(pages).toHaveLength(2);
    const items = pages.flatMap((p) => p.items);
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length); // no repeated keys
    expect(items.filter((i) => i.kind === "face_confirmed").reduce((n, i) => n + i.photo_count, 0)).toBe(250);
    expect(items.map((i) => i.text).at(-1)).toBe("Kat reacted to a photo of you");
    // the raw events behind them: all 251, each exactly once
    const seen: number[] = [];
    let cur: Cursor | undefined;
    for (;;) {
      const evs = await visibleEvents(E.DB, SAL, { before: cur, limit: 200 });
      seen.push(...evs.map((e) => e.id));
      if (evs.length < 200) break;
      cur = { at: evs[evs.length - 1].at, id: evs[evs.length - 1].id };
    }
    expect(seen).toHaveLength(251);
    expect(new Set(seen).size).toBe(251);
    expect((await call("/api/activity?before=123", { headers: { "Cf-Access-Jwt-Assertion": await jwt({ email: SAL }) } })).status).toBe(400);
  });

  it("the unread count looks back 30 days at most; the page still lists older events", async () => {
    const a = await photo([[SAL, "confirmed"]]);
    await E.DB.prepare("INSERT INTO activity (at, actor_email, kind, photo_id, detail) VALUES (?, ?, 'reaction', ?, '❤️')").bind(Date.now() - 40 * 86_400_000, KAT, a.id).run();
    expect(await count(SAL)).toBe(0);
    expect(await texts(SAL)).toEqual(["Kat reacted to a photo of you"]);
    await comment(a.id, "Hi", KAT);
    expect(await count(SAL)).toBe(1);
  });

  it("removing a user clears their events and seen time", async () => {
    const a = await photo([[SAL, "confirmed"]]);
    await react(a.id, "❤️", KAT);
    await send("POST", "/api/activity/seen", { at: 1 }, KAT);
    await send("DELETE", `/api/admin/users/${encodeURIComponent(KAT)}`, undefined, ELLA);
    expect(await rows()).toEqual([]);
    expect(await E.DB.prepare("SELECT 1 FROM settings WHERE key = ?").bind(`activity_seen:${KAT}`).first()).toBeNull();
  });
});
