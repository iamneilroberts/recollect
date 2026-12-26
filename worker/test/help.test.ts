// Help queues: attention cards, the help feed (#33, #28), ask-the-family (#10).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { forgetCounts } from "../src/help";
import { buildDigest } from "../src/notify";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const NEIL = "neil@example.com", KAT = "kat@example.com", SAL = "sal@example.com";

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
  forgetCounts();
  await E.DB.exec(
    "DELETE FROM questions; DELETE FROM notify_prefs; DELETE FROM feed_skips; DELETE FROM help_log; DELETE FROM face_groups; DELETE FROM faces; DELETE FROM assertions; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM jobs; DELETE FROM batches WHERE id != 'unsorted';",
  );
  for (const [email, role] of [[NEIL, "admin"], [KAT, "member"], [SAL, "member"]])
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, ?, 0)").bind(email, role).run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const as = async (email: string) => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const post = async (path: string, body: unknown, email = NEIL) =>
  call(path, { method: "POST", headers: { ...(await as(email)), "Content-Type": "application/json" }, body: JSON.stringify(body) });
const get = async (path: string, email = NEIL) => (await call(path, { headers: await as(email) })).json() as Promise<any>;

let seq = 0;
async function mkPhoto(o: { batch?: string; seq?: number; discarded?: number; note?: string } = {}) {
  const id = newId();
  await E.DB.prepare(
    "INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, discarded, batch_id, seq, note) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 0, ?, ?, ?, ?)",
  ).bind(id, id, o.discarded ?? 0, o.batch ?? "unsorted", o.seq ?? ++seq, o.note ?? null).run();
  return id;
}
const fact = (photo: string, field: string, value: unknown, o: { pending?: number; source?: string } = {}) =>
  E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, pending, created_at) VALUES ('photo', ?, ?, ?, ?, 'proposed', 0, ?, 0)")
    .bind(photo, field, JSON.stringify(value), o.source ?? "claude", o.pending ?? 0).run();
/** A photo with a date and a place, so it is not missing basics. */
async function complete(o: Parameters<typeof mkPhoto>[0] = {}) {
  const p = await mkPhoto(o);
  await fact(p, "date_earliest", "1980-01-01");
  await fact(p, "date_latest", "1980-12-31");
  await fact(p, "place", { name: "Home" });
  return p;
}
async function mkFace(photo: string, status = "unknown", person: string | null = null) {
  const id = newId();
  await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, match_score, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, ?, 0, 0)")
    .bind(id, photo, status, person, status === "suggested" ? 0.7 : null).run();
  await E.DB.prepare("UPDATE photos SET unidentified_count = (SELECT COUNT(*) FROM faces WHERE photo_id = ?1 AND status IN ('unknown','suggested')) WHERE id = ?1").bind(photo).run();
  return id;
}
const mkPerson = async (name: string) => ((await (await post("/api/people", { display_name: name })).json()) as any).id as string;
const cardsOf = async (email = NEIL) => (forgetCounts(), 0) || Object.fromEntries((await get("/api/attention", email)).cards.map((c: any) => [c.kind, c.count]));

describe("attention", () => {
  it("counts each kind for the signed-in user, omits zero counts, and leaves out discarded photos", async () => {
    const a = await complete(), b = await complete();
    await mkFace(a);
    await mkFace(b, "suggested", await mkPerson("Kat"));
    await fact(a, "date_earliest", "1975-01-01", { pending: 1 }); // one date change: two assertions, one card
    await fact(a, "date_latest", "1975-12-31", { pending: 1 });
    await fact(b, "caption", "Kids", { pending: 1 });
    await fact(b, "open_questions", ["Who is on the left?", "Which house is this?"]);
    await E.DB.prepare("UPDATE photos SET note = 'Q: Which house is this? A: Ruby''s' WHERE id = ?").bind(b).run();
    await mkPhoto(); // no date, no place
    const gone = await mkPhoto({ discarded: 1 });
    await mkFace(gone);
    await fact(gone, "open_questions", ["Hidden?"]);

    const r = await get("/api/attention");
    expect(r.cards.every((c: any) => c.count > 0 && c.title && c.href)).toBe(true);
    expect(await cardsOf()).toEqual({ faces: 2, changes: 2, basics: 1, questions: 1 });
  });

  it("hidden photos are left out of the counts and the feed; sensitive ones count but stay out of the feed", async () => {
    const shown = await mkPhoto(), hid = await mkPhoto(), sens = await mkPhoto();
    await E.DB.prepare("UPDATE photos SET hidden_by = ?, hidden_at = 1 WHERE id = ?").bind(NEIL, hid).run();
    await E.DB.prepare("UPDATE photos SET sensitive_by = ?, sensitive_at = 1 WHERE id = ?").bind(NEIL, sens).run();
    for (const p of [shown, hid, sens]) await mkFace(p);
    expect(await cardsOf()).toEqual({ faces: 2, basics: 1 }); // #19: a sensitive photo's face is still one to name
    const { cards } = await get("/api/feed?kind=all");
    expect(new Set(cards.map((c: any) => c.photo.id))).toEqual(new Set([shown]));
    expect((await post("/api/questions", { photo_id: hid, text: "Hi?" })).status).toBe(404);
  });

  it("a question to one person counts for them only; a question to everyone counts for all but the asker", async () => {
    const p = await complete();
    expect((await post("/api/questions", { photo_id: p, text: "Who is this next to Grandpa?", to: KAT })).status).toBe(200);
    expect(await cardsOf(KAT)).toEqual({ asked: 1 });
    expect(await cardsOf(SAL)).toEqual({});
    expect((await post("/api/questions", { photo_id: p, text: "When was this?", to: null }, KAT)).status).toBe(200);
    expect(await cardsOf(KAT)).toEqual({ asked: 1 });
    expect(await cardsOf(SAL)).toEqual({ asked: 1 });
    expect(await cardsOf(NEIL)).toEqual({ asked: 1 });
    expect(await buildDigest(E.DB, SAL, 0)).toBeNull(); // question emails are opt-in
    await E.DB.prepare("INSERT INTO notify_prefs (email, kind, enabled) VALUES (?, 'question', 1)").bind(SAL).run();
    expect((await buildDigest(E.DB, SAL, 0))?.text).toContain("1 family question is waiting for you");
    expect(await buildDigest(E.DB, SAL, Date.now() + 1000)).toBeNull(); // nothing new since then
  });
});

describe("one face count (#19)", () => {
  it("Home, Review, the tab badge and the Faces wall all show the same faces-to-name number, for admins and members", async () => {
    const kat = await mkPerson("Kat");
    const a = await mkPhoto(), b = await mkPhoto(), hid = await mkPhoto(), sens = await mkPhoto(), gone = await mkPhoto({ discarded: 1 });
    await E.DB.prepare("UPDATE photos SET hidden_by = ?, hidden_at = 1 WHERE id = ?").bind(NEIL, hid).run();
    await E.DB.prepare("UPDATE photos SET sensitive_by = ?, sensitive_at = 1 WHERE id = ?").bind(NEIL, sens).run();
    const g1 = await mkFace(a), g2 = await mkFace(b); // counted: no person yet, and a look-alike group of two
    await mkFace(a, "suggested", kat); // counted: the matcher's guess still waits for a yes
    for (const st of ["confirmed", "auto", "ignored"]) await mkFace(b, st, st === "ignored" ? null : kat); // not counted
    const s = await mkFace(sens); // counted: sensitive photos are shown blurred and can be named
    const h = await mkFace(hid); await mkFace(gone); // never counted
    await E.DB.prepare("INSERT INTO face_groups (face_id, group_id, created_at) VALUES (?, 'g', 0), (?, 'g', 0), (?, 'g', 0), (?, 'g', 0)").bind(g1, g2, s, h).run();
    for (const who of [NEIL, KAT]) {
      forgetCounts();
      const home = (await get("/api/attention", who)).cards.find((c: any) => c.kind === "faces").count;
      const review = await get("/api/review", who), badge = await get("/api/face-groups/count", who), wall = await get("/api/face-groups", who);
      const listed = review.photos.reduce((n: number, p: any) => n + p.unidentified_count, 0);
      expect([home, review.totals.unidentified, listed, badge.to_name, wall.totals.to_name]).toEqual([4, 4, 4, 4, 4]);
      expect(review.photos.map((p: any) => p.id)).not.toContain(hid);
      expect([badge.groups, badge.grouped_faces]).toEqual([1, 3]); // groups are a different number; the hidden face is in neither
    }
  });
});

describe("help feed", () => {
  it("#28: groups neighbouring scans of a batch missing the same thing, biggest batch first", async () => {
    await E.DB.prepare("INSERT INTO batches (id, title, created_by, created_at, updated_at) VALUES ('b1', 'Blue album', 'x', 0, 0), ('b2', 'Shoebox', 'x', 0, 0)").run();
    const b1 = [await mkPhoto({ batch: "b1", seq: 1 }), await mkPhoto({ batch: "b1", seq: 2 }), await mkPhoto({ batch: "b1", seq: 3 })];
    for (const p of b1) await fact(p, "place", { name: "Lake" }); // these have a place, so only the date is missing
    await mkPhoto({ batch: "b1", seq: 20 }); // far from the others: its own run
    await mkPhoto({ batch: "b2", seq: 1 });
    await complete({ batch: "b2", seq: 2 });

    const { cards } = await get("/api/feed?kind=basics");
    const first = cards[0];
    expect(first).toMatchObject({ kind: "basics", field: "date", batch: { id: "b1", title: "Blue album", missing: 4 } });
    expect(first.photos.map((p: any) => p.id)).toEqual(b1);
    expect(cards.filter((c: any) => c.batch.id === "b1" && c.field === "date")).toHaveLength(2);
    expect(cards.filter((c: any) => c.field === "place").map((c: any) => c.photos.length).sort()).toEqual([1, 1]);
  });

  it("face cards come from suggestions and groups only, and a skipped card stays away", async () => {
    const kat = await mkPerson("Kat");
    const s = await mkFace(await complete(), "suggested", kat);
    const g = [await mkFace(await complete()), await mkFace(await complete())];
    const lone = await mkFace(await complete());
    for (const f of g) await E.DB.prepare("INSERT INTO face_groups (face_id, group_id, created_at) VALUES (?, ?, 0)").bind(f, [...g].sort()[0]).run();

    const { cards } = await get("/api/feed?kind=faces");
    const by = Object.fromEntries(cards.map((c: any) => [c.mode, c]));
    expect(by.suggested).toMatchObject({ key: `face:${s}`, person: { id: kat, name: "Kat" } });
    expect(by.group.group.faces.map((f: any) => f.face_id).sort()).toEqual([...g].sort());
    expect(by.single.face.face_id).toBe(lone);
    expect(cards).toHaveLength(3);

    expect((await post("/api/feed/skip", { key: `face:${s}` })).status).toBe(200);
    expect((await get("/api/feed?kind=faces")).cards.map((c: any) => c.mode).sort()).toEqual(["group", "single"]);
    expect((await get("/api/feed?kind=faces", KAT)).cards).toHaveLength(3); // a skip is per person
  });

  it("all mixes kinds, and puts a question asked of me first", async () => {
    const p = await complete();
    await mkFace(p);
    await fact(p, "caption", "Kids", { pending: 1 });
    await post("/api/questions", { photo_id: p, text: "Who is this?", to: KAT });
    const { cards } = await get("/api/feed?kind=all", KAT);
    expect(cards.map((c: any) => c.kind)).toEqual(["question", "face", "change"]);
    expect(cards[0].question).toMatchObject({ text: "Who is this?", from: NEIL, to_me: true });
    expect((await call("/api/feed?kind=bogus", { headers: await as(NEIL) })).status).toBe(400);
  });

  it("logs answers and reports today, a streak of days, and the family's week", async () => {
    const day = 86_400_000;
    await E.DB.prepare("INSERT INTO help_log (email, kind, n, at) VALUES (?, 'face', 1, ?), (?, 'face', 1, ?), (?, 'date', 3, ?)")
      .bind(NEIL, Date.now() - day, NEIL, Date.now() - 2 * day, KAT, Date.now()).run();
    const r = await (await post("/api/help/log", { kind: "date", n: 12, tz: 0 })).json() as any;
    expect(r.today).toMatchObject({ total: 12, date: 12, face: 0 });
    expect(r.streak).toBe(3);
    expect(r.family_week).toBe(17);
    expect((await post("/api/help/log", { kind: "nope", n: 1, tz: 0 })).status).toBe(400);
    const big = await (await post("/api/help/log", { kind: "face", n: 400, tz: 0 })).json() as any;
    expect(big.today.face).toBe(50); // at most 50 per answer
  });

  it("a feed face card that someone already answered is refused, not applied", async () => {
    const kat = await mkPerson("Kat"), sal = await mkPerson("Sal");
    const f = await mkFace(await complete(), "suggested", kat);
    await post(`/api/faces/${f}`, { action: "confirm", person_id: sal }, KAT); // answered elsewhere meanwhile
    const r = await post(`/api/faces/${f}`, { action: "confirm", person_id: kat, expect: "suggested" });
    expect(r.status).toBe(409);
    expect(await E.DB.prepare("SELECT status, person_id FROM faces WHERE id = ?").bind(f).first()).toEqual({ status: "confirmed", person_id: sal });
    expect((await post(`/api/faces/${f}`, { action: "ignore", expect: "unknown" })).status).toBe(409);
  });
});

describe("ask the family", () => {
  it("an answer goes into the photo's note for the note reader, not into a field, and closes the question", async () => {
    const p = await mkPhoto({ note: "Grandpa's 60th" });
    const q = await (await post("/api/questions", { photo_id: p, text: "Who is next to Grandpa?", to: KAT })).json() as any;
    const r = await post(`/api/photos/${p}/answer`, { question_id: q.id, answer: "Aunt  Jo\nfrom Ohio" }, KAT);
    expect(r.status).toBe(200);
    const photo = await E.DB.prepare("SELECT note, note_status FROM photos WHERE id = ?").bind(p).first();
    expect(photo).toEqual({ note: "Grandpa's 60th\nQ: Who is next to Grandpa? A: Aunt Jo from Ohio", note_status: "parsing" });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'parse_priors' AND status = 'queued'").first()).n).toBe(1);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM assertions").first()).n).toBe(0);
    expect(await cardsOf(KAT)).toEqual({ basics: 1 });
    const list = await get(`/api/photos/${p}/questions`);
    expect(list.questions[0]).toMatchObject({ status: "answered", answer: "Aunt Jo from Ohio", answered_by: KAT, asked_by: NEIL });
    // a second answer does not reopen the question, and is not lost: it goes into the note too
    const again = await post(`/api/photos/${p}/answer`, { question_id: q.id, answer: "Jo Ann" });
    expect(await again.json()).toMatchObject({ ok: true, first: false });
    expect((await E.DB.prepare("SELECT note FROM photos WHERE id = ?").bind(p).first()).note).toContain("A: Jo Ann");
    expect((await get(`/api/photos/${p}/questions`)).questions[0].answer).toBe("Aunt Jo from Ohio");
  });

  it("answers sent at the same time all land in the note", async () => {
    const p = await mkPhoto({ note: "Start" });
    const qs = await Promise.all(["A?", "B?", "C?"].map(async (t) => (await (await post("/api/questions", { photo_id: p, text: t, to: null })).json() as any).id));
    const rs = await Promise.all(qs.map((id, i) => post(`/api/photos/${p}/answer`, { question_id: id, answer: `answer ${i}` }, i % 2 ? KAT : SAL)));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    const note = (await E.DB.prepare("SELECT note FROM photos WHERE id = ?").bind(p).first()).note as string;
    for (const i of [0, 1, 2]) expect(note).toContain(`A: answer ${i}`);
    expect(note.startsWith("Start\n")).toBe(true);
  });

  it("answering the AI's question hides it; asking yourself, a stranger, or about a discarded photo is refused", async () => {
    const p = await complete();
    await fact(p, "open_questions", ["Which house is this?"]);
    expect((await post(`/api/photos/${p}/answer`, { question: "Which house is this?", answer: "Ruby's" })).status).toBe(200);
    expect(await cardsOf()).toEqual({});
    expect((await post("/api/questions", { photo_id: p, text: "Hi?", to: NEIL })).status).toBe(400);
    expect((await post("/api/questions", { photo_id: p, text: "Hi?", to: "nobody@example.com" })).status).toBe(400);
    expect((await post("/api/questions", { photo_id: await mkPhoto({ discarded: 1 }), text: "Hi?" })).status).toBe(404);
  });
});
