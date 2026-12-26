// The scroll feed: ranked by closeness (confirmed faces only), hidden photos never listed, stable pages, a seen window.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
const ELLA = "ella@example.com";
const DAY = 86_400_000;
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
  await E.DB.exec(
    "DELETE FROM faces; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM relationships; DELETE FROM feed_seen; DELETE FROM feed_skips; DELETE FROM reactions; DELETE FROM comments; DELETE FROM assertions;",
  );
});

const jwt = () =>
  new SignJWT({ email: ELLA }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = async (path: string, init: RequestInit = {}) =>
  app.fetch(new Request(`https://x.test${path}`, { ...init, headers: { "Cf-Access-Jwt-Assertion": await jwt(), "Content-Type": "application/json" } }), E);
const getJ = async (path: string) => { const r = await call(path); return { status: r.status, body: (await r.json()) as any }; };
const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });

let n = 0;
async function photo(o: { hidden?: boolean; back_of?: string; sensitive?: boolean; dated?: boolean; unnamed?: number } = {}) {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, source_name, scanned_at, back_of, hidden_at, hidden_by, sensitive_at, unidentified_count)
     VALUES (?, ?, 'ready', 'png', 1, 600, 400, 0, ?, 'unsorted', ?, 'scan.png', 0, ?, ?, ?, ?, ?)`,
  ).bind(id, id, ++n, n, o.back_of ?? null, o.hidden ? 1 : null, o.hidden ? "kat@example.com" : null, o.sensitive ? 1 : null, o.unnamed ?? 0).run();
  if (o.dated) for (const [f, v] of [["date_earliest", "1970-01-01"], ["date_latest", "1979-12-31"]])
    await E.DB.prepare(
      `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, pending, created_at)
       VALUES ('photo', ?, ?, ?, 'claude', 0.5, '[]', 'proposed', 0, 0, 0)`,
    ).bind(id, f, JSON.stringify(v)).run();
  return id;
}
async function person(name: string) {
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES (?, ?, 'x', 0, 0)").bind(id, name).run();
  return id;
}
const face = async (photoId: string, personId: string | null, status = "confirmed") => {
  const id = newId();
  await E.DB.prepare(
    "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, match_score, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, ?, 0, 0)",
  ).bind(id, photoId, status, personId, status === "suggested" ? 0.7 : null).run();
  return id;
};
const parent = (a: string, b: string) =>
  E.DB.prepare("INSERT INTO relationships (person_a, person_b, type, source, created_by, created_at) VALUES (?, ?, 'parent', 'user', 'x', 0)").bind(a, b).run();
async function me(personId: string | null) {
  await E.DB.prepare("INSERT INTO users (email, role, person_id, created_at) VALUES (?, 'member', ?, 0)").bind(ELLA, personId).run();
}
/** Every page, following the cursor. */
async function all() {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const { status, body } = await getJ(`/api/scroll${cursor ? `?cursor=${cursor}` : ""}`);
    expect(status).toBe(200);
    ids.push(...body.photos.map((p: any) => p.id));
    cursor = body.next;
    if (!cursor) break;
  }
  return ids;
}

describe("GET /api/scroll", () => {
  it("ranks photos of me first, then close family, then their families, then everyone else", async () => {
    const [ella, kat, otto, bea] = [await person("Ella"), await person("Kat"), await person("Otto"), await person("Bea")];
    await me(ella);
    await parent(kat, ella); // Kat is Ella's mother: close
    await parent(otto, kat); // Otto is Kat's father: Ella's grandfather, close family's family
    const other = await photo({ unnamed: 2 }); // needs every kind of help, still below family
    await face(other, bea);
    const wider = await photo({ dated: true }), close = await photo({ dated: true }), mine = await photo({ dated: true });
    await face(wider, otto);
    await face(close, kat);
    await face(mine, ella);
    const none = await photo({ dated: true });
    expect(await all()).toEqual([mine, close, wider, other, none]);
  });

  it("counts only confirmed faces as photos of me", async () => {
    const [ella, kat] = [await person("Ella"), await person("Kat")];
    await me(ella);
    await parent(kat, ella);
    const guess = await photo({ dated: true, unnamed: 1 });
    const sugg = await face(guess, ella, "suggested"); // the matcher's guess: not a photo of me yet
    const close = await photo({ dated: true });
    await face(close, kat);
    const ids = await all();
    expect(ids).toEqual([close, guess]);
    const { body } = await getJ("/api/scroll");
    const card = body.photos.find((p: any) => p.id === guess);
    expect(card.people).toEqual([]); // chips are confirmed faces only
    expect(card.question).toMatchObject({ kind: "face", face: { face_id: sugg }, person: { id: ella, name: "Ella" } });
  });

  it("never lists hidden photos or backs; lists sensitive ones without a question", async () => {
    const ella = await person("Ella");
    await me(ella);
    const hidden = await photo({ hidden: true });
    await face(hidden, ella);
    const front = await photo({ dated: true });
    const back = await photo({ back_of: front });
    await face(back, ella);
    const sens = await photo({ sensitive: true, unnamed: 1 });
    await face(sens, null, "unknown");
    const ids = await all();
    expect(ids.sort()).toEqual([front, sens].sort());
    const { body } = await getJ("/api/scroll");
    expect(body.photos.find((p: any) => p.id === sens)).toMatchObject({ sensitive: true, question: null });
  });

  it("pages without duplicates, even when a shown photo gets new activity", async () => {
    await me(null);
    const made = new Set<string>();
    for (let i = 0; i < 25; i++) made.add(await photo({ dated: i % 2 === 0 }));
    const first = await getJ("/api/scroll");
    expect(first.body.photos).toHaveLength(10);
    // activity after the scroll started does not reorder it
    await E.DB.prepare("INSERT INTO reactions (photo_id, email, emoji, created_at) VALUES (?, ?, '❤️', ?)").bind(first.body.photos[9].id, ELLA, Date.now()).run();
    const ids = first.body.photos.map((p: any) => p.id);
    let cursor = first.body.next;
    while (cursor) {
      const { body } = await getJ(`/api/scroll?cursor=${cursor}`);
      ids.push(...body.photos.map((p: any) => p.id));
      cursor = body.next;
    }
    expect(ids).toHaveLength(25);
    expect(new Set(ids)).toEqual(made);
  });

  it("leaves a seen photo out for three days, then brings it back", async () => {
    await me(null);
    const a = await photo(), b = await photo();
    const hidden = await photo({ hidden: true });
    expect((await post("/api/scroll/seen", { photo_ids: [a, hidden, newId()] })).status).toBe(200);
    // only listed photos leave a row
    expect((await E.DB.prepare("SELECT photo_id FROM feed_seen").all()).results.map((r: any) => r.photo_id)).toEqual([a]);
    expect(await all()).toEqual([b]);
    await E.DB.prepare("UPDATE feed_seen SET seen_at = ? WHERE photo_id = ?").bind(Date.now() - 3 * DAY - 60_000, a).run();
    expect(await all()).toEqual([b, a]); // back, but below a photo not seen lately
    // rows past 30 days are pruned when more are reported
    await E.DB.prepare("UPDATE feed_seen SET seen_at = ? WHERE photo_id = ?").bind(Date.now() - 31 * DAY, a).run();
    await post("/api/scroll/seen", { photo_ids: [b] });
    const { results } = await E.DB.prepare("SELECT photo_id FROM feed_seen WHERE email = ?").bind(ELLA).all();
    expect(results.map((r: any) => r.photo_id)).toEqual([b]);
  });

  it("gives each card its reactions, newest comment and one question", async () => {
    const ella = await person("Ella");
    await me(ella);
    const p = await photo({ unnamed: 1 });
    await face(p, ella);
    const unknown = await face(p, null, "unknown");
    await E.DB.prepare("INSERT INTO reactions (photo_id, email, emoji, created_at) VALUES (?, ?, '❤️', 1), (?, 'kat@example.com', '❤️', 2), (?, 'kat@example.com', '😂', 3)").bind(p, ELLA, p, p).run();
    await E.DB.prepare("INSERT INTO comments (id, photo_id, author, text, created_at) VALUES (?, ?, 'kat@example.com', 'first', 1), (?, ?, ?, 'newest', 2)").bind(newId(), p, newId(), p, ELLA).run();
    const { body } = await getJ("/api/scroll");
    expect(body.photos[0]).toMatchObject({
      id: p, people: [{ id: ella, name: "Ella" }],
      reactions: [{ emoji: "❤️", count: 2, mine: true }, { emoji: "😂", count: 1, mine: false }],
      comments: { count: 2, newest: { author_name: "Ella", text: "newest", mine: true } },
      question: { kind: "date" }, // undated comes before naming a face
    });
    // "not sure" on the date (a feed skip): the face is asked next
    await post("/api/feed/skip", { key: `date:${p}` });
    expect((await getJ("/api/scroll")).body.photos[0].question).toMatchObject({ kind: "who", face: { face_id: unknown } });
  });

  it("refuses a bad cursor and a bad seen body", async () => {
    await me(null);
    expect((await getJ("/api/scroll?cursor=nope")).status).toBe(400);
    expect((await post("/api/scroll/seen", { photo_ids: ["x"] })).status).toBe(400);
    expect((await post("/api/scroll/seen", { photo_ids: [] })).status).toBe(400);
  });
});
