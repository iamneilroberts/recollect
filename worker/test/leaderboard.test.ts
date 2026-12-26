// The leaderboard: ranks and ties, periods, only people's work on shown photos, your place outside the top 10, the feed strip.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { forgetCounts } from "../src/help";
import { weekStart } from "../src/kudos";
import { forgetBoards, monthStart } from "../src/leaderboard";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const NEIL = "neil@example.com", KAT = "kat@example.com", SAL = "sal@example.com", OTTO = "otto@example.com";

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
  forgetBoards();
  await E.DB.exec(
    "DELETE FROM questions; DELETE FROM ai_answers; DELETE FROM badges; DELETE FROM help_log; DELETE FROM comments; DELETE FROM reactions; DELETE FROM uploads; DELETE FROM face_groups; DELETE FROM face_rejections; DELETE FROM faces; DELETE FROM assertions; DELETE FROM photos; DELETE FROM users; DELETE FROM people;",
  );
  for (const [email, role] of [[NEIL, "admin"], [KAT, "member"], [SAL, "member"], [OTTO, "member"]])
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, ?, 0)").bind(email, role).run();
});

const jwt = (email: string) =>
  new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = async (path: string, email: string | null = NEIL) =>
  app.fetch(new Request(`https://x.test${path}`, { headers: email ? { "Cf-Access-Jwt-Assertion": await jwt(email) } : {} }), E);
const board = async (period = "week", email = NEIL) => (await (await call(`/api/leaderboard?period=${period}&tz=0`, email)).json()) as any;
const strip = async (email = NEIL) => (await (await call("/api/leaderboard/strip?tz=0", email)).json()) as any;
const cat = (b: any, id: string) => b.categories.find((c: any) => c.id === id);
const scores = (b: any, id: string) => cat(b, id).top.map((e: any) => [e.name, e.score, e.rank]);

let person: string;
async function mkPhoto(o: { hidden?: boolean; discarded?: boolean; sensitive?: boolean } = {}) {
  const id = newId();
  await E.DB.prepare(
    "INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, hidden_at, discarded, sensitive_at) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 0, ?, ?, ?)",
  ).bind(id, id, o.hidden ? 1 : null, o.discarded ? 1 : 0, o.sensitive ? 1 : null).run();
  return id;
}
/** A face `by` confirmed at `at`; fresh: named from memory (no suggestion). */
async function named(by: string | null, o: { at?: number; fresh?: boolean; photo?: string; status?: string } = {}) {
  person ??= (await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES ('pe1', 'Bea', 'test', 0, 0) RETURNING id").first()).id;
  await E.DB.prepare(
    "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, confirmed_by, confirmed_at, unprompted, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, 'pe1', ?, ?, ?, 0, 0)",
  ).bind(newId(), o.photo ?? (await mkPhoto()), o.status ?? "confirmed", by, o.at ?? Date.now(), o.fresh ? 1 : 0).run();
}
const times = async (n: number, f: () => Promise<unknown>) => { for (let i = 0; i < n; i++) await f(); };

describe("leaderboard", () => {
  beforeEach(() => { person = undefined as any; });

  it("ranks by points, people with the same points share a rank, and nobody at zero is listed", async () => {
    await times(3, () => named(KAT, { fresh: true })); // 3 from memory: 9 points
    await times(9, () => named(SAL)); // 9 yeses: 9 points
    await named(NEIL);
    const b = await board();
    expect(scores(b, "faces")).toEqual([["kat", 9, 1], ["sal", 9, 1], ["neil", 1, 3]]);
    expect(cat(b, "faces").top[2].you).toBe(true);
    expect(cat(b, "faces").top[0].detail).toBe("3 faces · 3 from memory");
    expect(cat(b, "faces").people).toBe(3);
    expect(JSON.stringify(b)).not.toContain("@"); // names, never emails
    expect(cat(b, "questions").top).toEqual([]);
    expect(cat(b, "questions").you).toBeNull();
    expect(cat(b, "faces").about).toMatch(/helps everyone find photos/);
  });

  it("this week, this month and all time each count their own span", async () => {
    const now = Date.now(), ws = weekStart(now, 0), ms = monthStart(now, 0);
    await named(KAT, { at: now - 1000 });
    await named(SAL, { at: ws - 1 }); // before this week
    await named(OTTO, { at: ms - 1 }); // before this month
    await named(OTTO, { at: ms });
    const names = (b: any) => cat(b, "faces").top.map((e: any) => e.name).sort();
    expect(names(await board("week"))).toEqual(["kat"]);
    expect(names(await board("month"))).toEqual(["kat", "otto", ...(ws - 1 >= ms ? ["sal"] : [])].sort());
    expect(scores(await board("all"), "faces")).toEqual([["otto", 2, 1], ["kat", 1, 2], ["sal", 1, 2]]);
    expect((await call("/api/leaderboard?period=year&tz=0")).status).toBe(400);
  });

  it("only people's work counts: no auto-tags, no AI values, no faces nobody confirmed", async () => {
    const p = await mkPhoto();
    await named(KAT, { status: "auto", photo: p }); // an auto-tag, even one with a name on it
    await named(null, { photo: p }); // confirmed by no one
    await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, evidence, status, locked, created_by, created_at) VALUES ('photo', ?, 'date_earliest', '\"1962-01-01\"', 'claude', '[]', 'accepted', 1, ?, ?)")
      .bind(p, KAT, Date.now()).run(); // the AI's value, locked
    await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, evidence, status, locked, created_by, created_at) VALUES ('photo', ?, 'caption', '\"AI\"', 'jev', '[]', 'proposed', 0, ?, ?)")
      .bind(p, KAT, Date.now()).run();
    const b = await board("all");
    for (const c of b.categories) expect(c.top).toEqual([]);
  });

  it("leaves out work on hidden, discarded and sensitive photos", async () => {
    const shown = await mkPhoto(), hidden = await mkPhoto({ hidden: true }), gone = await mkPhoto({ discarded: true }), sens = await mkPhoto({ sensitive: true });
    for (const p of [shown, hidden, gone, sens]) {
      await named(KAT, { photo: p });
      await E.DB.prepare("INSERT INTO comments (id, photo_id, author, text, created_at) VALUES (?, ?, ?, 'Lovely', ?)").bind(newId(), p, SAL, Date.now()).run();
      await E.DB.prepare("INSERT INTO reactions (photo_id, email, emoji, created_at) VALUES (?, ?, '❤️', ?)").bind(p, SAL, Date.now()).run();
      await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, evidence, status, locked, created_by, created_at) VALUES ('photo', ?, 'caption', '\"Lake\"', 'user', '[]', 'accepted', 1, ?, ?)")
        .bind(p, OTTO, Date.now()).run();
      await E.DB.prepare("INSERT INTO uploads (id, batch_id, name, ext, bytes, status, photo_id, duplicate, created_by, via, created_at, updated_at) VALUES (?, 'b1', 'a.jpg', 'jpg', 1, 'ingested', ?, 0, ?, 'browser', ?, 0)")
        .bind(newId(), p, NEIL, Date.now()).run();
      await E.DB.prepare("INSERT INTO questions (id, photo_id, text, asked_by, status, answer, answered_by, answered_at, created_at) VALUES (?, ?, 'Who?', ?, 'answered', 'Bea', ?, ?, 0)")
        .bind(newId(), p, NEIL, OTTO, Date.now()).run();
    }
    const b = await board();
    expect(scores(b, "faces")).toEqual([["kat", 1, 1]]);
    expect(scores(b, "talk")).toEqual([["sal", 2, 1]]);
    expect(cat(b, "talk").top[0].detail).toBe("1 comment · 1 reaction");
    expect(scores(b, "captions")).toEqual([["otto", 1, 1]]);
    expect(scores(b, "scans")).toEqual([["neil", 1, 1]]);
    expect(scores(b, "questions")).toEqual([["otto", 1, 1]]);
  });

  it("shows the top 10 and, below them, your own place and points", async () => {
    for (let i = 0; i < 11; i++) {
      const email = `helper${i}@example.com`;
      await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'member', 0)").bind(email).run();
      await times(12 - i, () => named(email)); // 12 down to 2
    }
    await named(OTTO);
    const b = await board("week", OTTO);
    const f = cat(b, "faces");
    expect(f.top).toHaveLength(10);
    expect(f.top.some((e: any) => e.you)).toBe(false);
    expect(f.you).toMatchObject({ rank: 12, score: 1, you: true });
    expect(f.people).toBe(12);
  });

  it("is for family members only", async () => {
    expect((await call("/api/leaderboard?period=week&tz=0", null)).status).toBeGreaterThanOrEqual(401);
    expect([401, 403]).toContain((await call("/api/leaderboard?period=week&tz=0", "stranger@example.com")).status);
    expect([401, 403]).toContain((await call("/api/leaderboard/strip?tz=0", "stranger@example.com")).status);
  });

  it("lists earned badges and the next ones with progress", async () => {
    await times(3, () => named(KAT));
    const b = await board("all", KAT);
    expect(b.badges.earned.map((x: any) => x.id)).toEqual(["first_face"]);
    expect(b.badges.next.find((x: any) => x.id === "faces_100")).toMatchObject({ have: 3, need: 100 });
  });
});

describe("the feed's strip", () => {
  beforeEach(() => { person = undefined as any; });

  it("says nothing counts yet for someone who never helped", async () => {
    await named(KAT);
    expect(await strip(OTTO)).toMatchObject({ best: null, ever: false, next: null });
  });

  it("gives my best place this week and a card of the busiest category", async () => {
    await times(4, () => named(KAT));
    await times(2, () => named(NEIL));
    await named(SAL);
    await E.DB.prepare("INSERT INTO comments (id, photo_id, author, text, created_at) VALUES (?, ?, ?, 'Hi', ?)").bind(newId(), await mkPhoto(), NEIL, Date.now()).run();
    const s = await strip();
    expect(s.best).toMatchObject({ id: "talk", rank: 1 }); // #1 in comments beats #2 in faces
    expect(s.ever).toBe(true);
    expect(s.card).toMatchObject({ id: "faces" });
    expect(s.card.top.map((e: any) => [e.name, e.score, e.you])).toEqual([["kat", 4, false], ["neil", 2, true], ["sal", 1, false]]);
  });

  it("offers the closest badge when I did nothing this week, and says when I moved up", async () => {
    const ws = weekStart(Date.now(), 0);
    await times(2, () => named(KAT, { at: ws - 10 }));
    await named(SAL, { at: ws - 10 });
    expect(await strip(SAL)).toMatchObject({ best: null, ever: true, next: { id: "faces_100", left: 99 } });
    forgetBoards();
    await times(2, () => named(SAL));
    expect((await strip(SAL)).moved).toMatchObject({ id: "faces", rank: 1, was: 2 });
  });
});
