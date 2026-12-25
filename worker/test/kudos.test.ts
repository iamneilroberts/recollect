// Kudos: the family's week by category, badges, and the weekly recap in the email digest.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { forgetCounts } from "../src/help";
import { weekStart } from "../src/kudos";
import { buildDigest } from "../src/notify";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
const DAY = 86_400_000;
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
    "DELETE FROM questions; DELETE FROM ai_answers; DELETE FROM badges; DELETE FROM help_log; DELETE FROM face_groups; DELETE FROM face_rejections; DELETE FROM faces; DELETE FROM assertions; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM jobs; DELETE FROM notify_prefs; DELETE FROM notify_outbox; DELETE FROM places; DELETE FROM batches WHERE id != 'unsorted';",
  );
  for (const [email, role] of [[NEIL, "admin"], [KAT, "member"], [SAL, "member"]])
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, ?, 0)").bind(email, role).run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const as = async (email: string) => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const send = async (method: string, path: string, body: unknown, email = NEIL) =>
  call(path, { method, headers: { ...(await as(email)), "Content-Type": "application/json" }, body: JSON.stringify(body) });
const post = (path: string, body: unknown, email = NEIL) => send("POST", path, body, email);
const get = async (path: string, email = NEIL) => (await call(path, { headers: await as(email) })).json() as Promise<any>;
const kudos = (email = NEIL) => get("/api/kudos?tz=0", email);
const cat = (w: any, id: string) => w.categories.find((c: any) => c.id === id)?.people ?? [];

async function mkPhoto() {
  const id = newId();
  await E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 0)").bind(id, id).run();
  return id;
}
async function mkFace(photo: string, status = "unknown", person: string | null = null) {
  const id = newId();
  await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, match_score, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, ?, 0, 0)")
    .bind(id, photo, status, person, person ? 0.7 : null).run();
  return id;
}
const mkPerson = async (name: string) => ((await (await post("/api/people", { display_name: name })).json()) as any).id as string;
const link = (email: string, person: string) => E.DB.prepare("UPDATE users SET person_id = ? WHERE email = ?").bind(person, email).run();
const aiFact = (photo: string, field: string, value: unknown, at = 0) =>
  E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, pending, created_at) VALUES ('photo', ?, ?, ?, 'claude', 'proposed', 0, 0, ?)")
    .bind(photo, field, JSON.stringify(value), at).run();

const pendingFact = (photo: string, field: string, value: unknown) =>
  E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, pending, created_at) VALUES ('photo', ?, ?, ?, 'claude', 'proposed', 0, 1, 0)")
    .bind(photo, field, JSON.stringify(value)).run();

describe("the family's week", () => {
  it("starts on Monday in the family's time zone", () => {
    // Friday 25 Dec 2026, UTC: the week began Monday 21 Dec
    expect(weekStart(Date.UTC(2026, 11, 25, 12), 0)).toBe(Date.UTC(2026, 11, 21));
    // Sunday 27 Dec 22:00 in New York (UTC-5) is Monday 03:00 UTC: still New York's week of 21 Dec
    expect(weekStart(Date.UTC(2026, 11, 28, 3), 300)).toBe(Date.UTC(2026, 11, 21, 5));
  });

  it("counts faces named on every route, and a face named from memory outweighs a yes to a suggestion", async () => {
    const kat = await mkPerson("Kat"), sal = await mkPerson("Sal");
    const p = await mkPhoto();
    // Kat says yes to five suggestions at once (the photo view's Y)
    const sugg = await Promise.all([1, 2, 3, 4, 5].map(() => mkFace(p, "suggested", sal)));
    expect((await post("/api/faces/bulk", { face_ids: sugg, action: "confirm" }, KAT)).status).toBe(200);
    // Sal names two faces nobody suggested: one alone, one through a look-alike group
    expect((await post(`/api/faces/${await mkFace(p)}`, { action: "confirm", person_id: kat }, SAL)).status).toBe(200);
    expect((await post("/api/face-groups/name", { face_ids: [await mkFace(p)], person_id: kat }, SAL)).status).toBe(200);
    const w = (await kudos()).week;
    expect(w.totals.faces).toBe(7);
    // Sal: 2 from memory (score 6) beats Kat's 5 yeses (score 5)
    expect(cat(w, "faces")).toEqual([{ name: "sal", n: 2, fresh: 2 }, { name: "kat", n: 5, fresh: 0 }]);
    expect(cat(w, "keeper")).toEqual([{ name: "sal", n: 2 }]);
  });

  it("shows the linked person's name, never an email, and leaves out anyone with nothing", async () => {
    await link(KAT, await mkPerson("Katherine"));
    const f = await mkFace(await mkPhoto());
    await post(`/api/faces/${f}`, { action: "new_person", person: { display_name: "Uncle Bob" } }, KAT);
    const body = JSON.stringify((await kudos()).week);
    expect(body).toContain("Katherine");
    expect(body).not.toContain("@");
    expect(body).not.toMatch(/neil|sal/i);
  });

  it("counts typed dates and places, one per action; dating an undated photo is knowledge, correcting an AI date is not", async () => {
    const undated = [await mkPhoto(), await mkPhoto(), await mkPhoto()], lone = await mkPhoto(), guessed = await mkPhoto();
    await aiFact(guessed, "date_earliest", "1970-01-01");
    await aiFact(guessed, "date_latest", "1970-12-31");
    // Kat: one bulk apply to three undated photos, then one date for another undated photo
    expect((await post("/api/photos/bulk", { photo_ids: undated, date_earliest: "1962-01-01", date_latest: "1962-12-31" }, KAT)).status).toBe(200);
    expect((await send("PATCH", `/api/photos/${lone}/fields`, { field: "date_earliest", value: "1964-01-01" }, KAT)).status).toBe(200);
    // Sal: corrects the AI's date (not a first), and places a photo that had no place (a first)
    expect((await send("PATCH", `/api/photos/${guessed}/fields`, { field: "date_earliest", value: "1970-06-01" }, SAL)).status).toBe(200);
    expect((await post("/api/photos/bulk", { photo_ids: [guessed], place: { name: "Lake house", city: null, state: null, country: null } }, SAL)).status).toBe(200);
    const w = (await kudos()).week;
    expect(w.totals).toMatchObject({ dates: 5, places: 1 }); // the family's totals count photos
    expect(cat(w, "dates")).toEqual([{ name: "kat", n: 2, fresh: 2 }, { name: "sal", n: 1, fresh: 0 }]);
    expect(cat(w, "places")).toEqual([{ name: "sal", n: 1, fresh: 1 }]);
    expect(cat(w, "keeper")).toEqual([{ name: "kat", n: 2 }]); // Sal's place was a first too: 1
  });

  it("records who accepted a suggested value and when, and only the first yes", async () => {
    const p = await mkPhoto();
    await pendingFact(p, "date_earliest", "1970-01-01");
    const { id } = await E.DB.prepare("SELECT id FROM assertions WHERE subject_id = ?").bind(p).first();
    const before = Date.now();
    expect((await post("/api/changes", { assertion_ids: [id], action: "accept" }, KAT)).status).toBe(200);
    expect((await send("PATCH", `/api/photos/${p}/fields`, { field: "date_earliest", accept: id }, SAL)).status).toBe(200);
    const a = await E.DB.prepare("SELECT accepted_by, accepted_at, source, created_by FROM assertions WHERE id = ?").bind(id).first();
    expect(a).toMatchObject({ accepted_by: KAT, source: "claude", created_by: null });
    expect(a.accepted_at).toBeGreaterThanOrEqual(before);
  });

  it("an accepted suggestion is one item per action, never from memory, and a third of a date typed from memory", async () => {
    const guessed = [await mkPhoto(), await mkPhoto()], ticked = await mkPhoto(), undated = await mkPhoto();
    for (const p of guessed) { await pendingFact(p, "date_earliest", "1970-01-01"); await pendingFact(p, "date_latest", "1970-12-31"); }
    const ids = (await E.DB.prepare("SELECT id FROM assertions").all()).results.map((r: any) => r.id);
    // Kat: "Accept all shown" on two photos' dates is one item, like any bulk action
    expect((await post("/api/changes", { assertion_ids: ids, action: "accept" }, KAT)).status).toBe(200);
    // Kat: both ends of a third photo's date, one ✓ each, are one more
    await aiFact(ticked, "date_earliest", "1980-01-01");
    await aiFact(ticked, "date_latest", "1980-12-31");
    for (const field of ["date_earliest", "date_latest"]) {
      const { id } = await E.DB.prepare("SELECT id FROM assertions WHERE subject_id = ? AND field = ?").bind(ticked, field).first();
      expect((await send("PATCH", `/api/photos/${ticked}/fields`, { field, accept: id }, KAT)).status).toBe(200);
    }
    // Sal: dates an undated photo from memory, which outweighs Kat's two yeses
    expect((await send("PATCH", `/api/photos/${undated}/fields`, { field: "date_earliest", value: "1964-01-01" }, SAL)).status).toBe(200);
    const w = (await kudos()).week;
    expect(w.totals.dates).toBe(4);
    expect(cat(w, "dates")).toEqual([{ name: "sal", n: 1, fresh: 1 }, { name: "kat", n: 2, fresh: 0 }]);
    expect(cat(w, "keeper")).toEqual([{ name: "sal", n: 1 }]);
  });

  it("a photo dated by typing one end and accepting the other counts once", async () => {
    const p = await mkPhoto();
    await pendingFact(p, "date_latest", "1970-12-31");
    expect((await send("PATCH", `/api/photos/${p}/fields`, { field: "date_earliest", value: "1970-01-01" }, KAT)).status).toBe(200);
    const { id } = await E.DB.prepare("SELECT id FROM assertions WHERE field = 'date_latest'").first();
    expect((await post("/api/changes", { assertion_ids: [id], action: "accept" }, KAT)).status).toBe(200);
    const w = (await kudos()).week;
    expect(w.totals.dates).toBe(1);
    expect(cat(w, "dates")).toEqual([{ name: "kat", n: 1, fresh: 0 }]); // the AI had a date for it: not a first
  });

  it("an AI value under a person's locked one cannot be accepted", async () => {
    const p = await mkPhoto();
    await aiFact(p, "place", { name: "Lake house" });
    expect((await send("PATCH", `/api/photos/${p}/fields`, { field: "place", value: { name: "Home", city: null, state: null, country: null } }, SAL)).status).toBe(200);
    const { id } = await E.DB.prepare("SELECT id FROM assertions WHERE source = 'claude'").first();
    expect((await send("PATCH", `/api/photos/${p}/fields`, { field: "place", accept: id }, KAT)).status).toBe(400);
    expect(await E.DB.prepare("SELECT locked, accepted_by FROM assertions WHERE id = ?").bind(id).first()).toEqual({ locked: 0, accepted_by: null });
  });

  it("one bulk action earns one item from memory, and a date shift is not a date added", async () => {
    const sal = await mkPerson("Sal");
    const p = await mkPhoto();
    const group = [await mkFace(p), await mkFace(p), await mkFace(p)];
    expect((await post("/api/face-groups/name", { face_ids: group, person_id: sal }, SAL)).status).toBe(200);
    const tagged = [await mkPhoto(), await mkPhoto(), await mkPhoto()];
    expect((await post("/api/photos/bulk", { photo_ids: tagged, person_id: sal }, KAT)).status).toBe(200);
    const shifted = await mkPhoto();
    await aiFact(shifted, "date_earliest", "1970-01-01");
    await aiFact(shifted, "date_latest", "1970-12-31");
    expect(((await (await post("/api/photos/shift-dates", { photo_ids: [shifted], years: 2 })).json()) as any).shifted).toBe(1);
    const w = (await kudos()).week;
    expect(cat(w, "faces")).toEqual([{ name: "kat", n: 3, fresh: 1 }, { name: "sal", n: 3, fresh: 1 }]);
    expect(cat(w, "keeper")).toEqual([{ name: "kat", n: 1 }, { name: "sal", n: 1 }]);
    expect(w.totals.dates).toBe(0);
    expect(cat(w, "dates")).toEqual([]);
  });

  it("saying again who an already named face is leaves who named it and when", async () => {
    const kat = await mkPerson("Kat");
    const f = await mkFace(await mkPhoto());
    await post(`/api/faces/${f}`, { action: "confirm", person_id: kat }, KAT);
    const before = await E.DB.prepare("SELECT confirmed_by, confirmed_at FROM faces WHERE id = ?").bind(f).first();
    expect((await post(`/api/faces/${f}`, { action: "confirm", person_id: kat }, SAL)).status).toBe(200);
    expect(await E.DB.prepare("SELECT confirmed_by, confirmed_at FROM faces WHERE id = ?").bind(f).first()).toEqual(before);
    expect(cat((await kudos()).week, "faces")).toEqual([{ name: "kat", n: 1, fresh: 1 }]);
  });

  it("an answer counts only for a question the AI asked, and only the first answer", async () => {
    const p = await mkPhoto();
    await aiFact(p, "open_questions", ["Which house is this?"]);
    expect((await post(`/api/photos/${p}/answer`, { question: "Is this made up?", answer: "Yes" }, SAL)).status).toBe(200);
    expect((await post(`/api/photos/${p}/answer`, { question: "Which house is this?", answer: "Ruby's" }, KAT)).status).toBe(200);
    expect((await post(`/api/photos/${p}/answer`, { question: "Which house is this?", answer: "The lake house" }, SAL)).status).toBe(200);
    expect(cat((await kudos()).week, "questions")).toEqual([{ name: "kat", n: 1 }]);
  });

  it("counts family and AI questions answered, and names the longest-waiting one solved", async () => {
    const p = await mkPhoto();
    await aiFact(p, "open_questions", ["Which house is this?"], Date.now() - 40 * DAY);
    expect((await post(`/api/photos/${p}/answer`, { question: "Which house is this?", answer: "Ruby's" }, KAT)).status).toBe(200);
    const q = ((await (await post("/api/questions", { photo_id: p, text: "Who took this?", to: SAL })).json()) as any).id;
    expect((await post(`/api/photos/${p}/answer`, { question_id: q, answer: "Grandpa" }, SAL)).status).toBe(200);
    const w = (await kudos()).week;
    expect(cat(w, "questions")).toEqual([{ name: "kat", n: 1 }, { name: "sal", n: 1 }]);
    expect(w.solved).toEqual({ name: "kat", days: 40 });
  });

  it("starts over each Monday: last week's work is not this week's", async () => {
    const f = await mkFace(await mkPhoto(), "confirmed", await mkPerson("Kat"));
    await E.DB.prepare("UPDATE faces SET confirmed_by = ?, confirmed_at = ? WHERE id = ?").bind(KAT, weekStart(Date.now(), 0) - 1, f).run();
    const w = (await kudos()).week;
    expect(w.totals.faces).toBe(0);
    expect(w.categories).toEqual([]);
  });
});

describe("badges", () => {
  it("are earned once, shown as new until seen, and kept after the work is undone", async () => {
    const f = await mkFace(await mkPhoto());
    expect((await kudos(KAT)).badges).toEqual([]);
    await post(`/api/faces/${f}`, { action: "confirm", person_id: await mkPerson("Kat") }, KAT);
    expect((await kudos(KAT)).badges).toMatchObject([{ id: "first_face", new: true }]);
    expect((await post("/api/kudos/seen", {}, KAT)).status).toBe(400);
    await post("/api/kudos/seen", { badges: ["first_face"] }, KAT);
    await post(`/api/faces/${f}`, { action: "clear" }, KAT);
    expect((await kudos(KAT)).badges).toMatchObject([{ id: "first_face", new: false }]);
  });

  it("100 faces, seven days in a row, Detective and Time traveller", async () => {
    const p = await mkPhoto(), kat = await mkPerson("Kat");
    await E.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
       INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, confirmed_by, confirmed_at, created_at, updated_at)
       SELECT 'F' || i, ?1, 0, 0, 0.1, 0.1, 0.9, 'confirmed', ?2, ?3, 0, 0, 0 FROM n`,
    ).bind(p, kat, KAT).run();
    for (let d = 0; d < 7; d++) await E.DB.prepare("INSERT INTO help_log (email, kind, n, at) VALUES (?, 'face', 1, ?)").bind(KAT, Date.now() - d * DAY).run();
    await E.DB.prepare("INSERT INTO questions (id, photo_id, text, asked_by, status, answer, answered_by, answered_at, created_at) VALUES (?, ?, 'Who?', ?, 'answered', 'Me', ?, ?, ?)")
      .bind(newId(), p, NEIL, KAT, Date.now(), Date.now() - 31 * DAY).run();
    for (const y of [1930, 1950, 1960, 1970, 1980]) {
      const ph = await mkPhoto();
      expect((await post("/api/photos/bulk", { photo_ids: [ph], date_earliest: `${y}-01-01`, date_latest: `${y}-12-31` }, KAT)).status).toBe(200);
    }
    expect((await kudos(KAT)).badges.map((b: any) => b.id)).toEqual(["first_face", "faces_100", "streak_7", "detective", "time_traveller"]);
    expect((await kudos(SAL)).badges).toEqual([]);
  });

  it("show on the page of the person an account is linked to", async () => {
    const kat = await mkPerson("Kat");
    await link(KAT, kat);
    await post(`/api/faces/${await mkFace(await mkPhoto())}`, { action: "confirm", person_id: kat }, KAT);
    expect((await get(`/api/people/${kat}/badges?tz=0`, SAL)).badges).toMatchObject([{ id: "first_face", title: "First face" }]);
    expect((await get(`/api/people/${await mkPerson("Nobody")}/badges?tz=0`)).badges).toEqual([]);
  });
});

describe("weekly recap email", () => {
  it("is off by default; when on, the first digest after Monday tells last week's story, once", async () => {
    const monday = weekStart(Date.now(), 0);
    const f = await mkFace(await mkPhoto());
    await post(`/api/faces/${f}`, { action: "new_person", person: { display_name: "Uncle Bob" } }, KAT);
    await E.DB.prepare("UPDATE faces SET confirmed_at = ? WHERE id = ?").bind(monday - DAY, f).run();
    expect(await buildDigest(E.DB, SAL, monday - 2 * DAY)).toBeNull();
    expect((await send("PUT", "/api/notify", { family_week: true }, SAL)).status).toBe(200);
    const d = await buildDigest(E.DB, SAL, monday - 2 * DAY);
    expect(d?.subject).toBe("Recollect: the family's week");
    expect(d?.text).toContain("Last week the family named 1 face.");
    expect(d?.text).toContain("Memory keeper: kat.");
    expect(d?.text).not.toContain("@example.com");
    expect(await buildDigest(E.DB, SAL, monday + 1)).toBeNull(); // already sent this week
  });
});
