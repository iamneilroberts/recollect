// Batch date shift (#1 item 4): selected photos' dates move by whole years as a person's edit; undo once.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { shownValues } from "../src/shown";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const NEIL = "neil@example.com", KAT = "kat@example.com", ANN = "ann@example.com";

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
  await E.DB.exec("DELETE FROM date_shifts; DELETE FROM assertions; DELETE FROM photos; DELETE FROM users; DELETE FROM audit_log;");
  for (const [email, role] of [[NEIL, "admin"], [KAT, "member"], [ANN, "member"]])
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, ?, 0)").bind(email, role).run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const send = async (method: string, path: string, body: unknown, email = NEIL) =>
  app.fetch(new Request(`https://x.test${path}`, { method, headers: { "Cf-Access-Jwt-Assertion": await jwt({ email }), "Content-Type": "application/json" }, body: JSON.stringify(body) }), E);
const shift = async (photo_ids: string[], years: unknown, email = NEIL) => send("POST", "/api/photos/shift-dates", { photo_ids, years }, email);
const shiftJson = async (photo_ids: string[], years: number, email = NEIL) => (await (await shift(photo_ids, years, email)).json()) as any;
const undo = async (id: string, email = NEIL) => send("POST", `/api/photos/shift-dates/${id}/undo`, {}, email);

let n = 0;
async function photo() {
  const id = newId();
  await E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 1, 'unsorted', ?)")
    .bind(id, id, ++n).run();
  return id;
}
/** source claude (proposed) unless o.user: a person's (locked unless o.unlocked, as a note's facts are) */
async function date(photoId: string, field: string, value: string, o: { user?: boolean; unlocked?: boolean; pending?: boolean } = {}) {
  await E.DB.prepare(
    `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, pending, created_by, created_at)
     VALUES ('photo', ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 0)`,
  ).bind(photoId, field, JSON.stringify(value), o.user ? "user" : "claude", o.user ? null : 0.8, o.user && !o.unlocked ? "accepted" : "proposed",
    o.user && !o.unlocked ? 1 : 0, o.pending ? 1 : 0, o.user ? NEIL : null).run();
}
async function dated(lo: string, hi: string, o = {}) {
  const id = await photo();
  await date(id, "date_earliest", lo, o);
  await date(id, "date_latest", hi, o);
  return id;
}
const dates = async (id: string) => {
  const s = (await shownValues(E.DB, [id], ["date_earliest", "date_latest"])).get(id) ?? {};
  return { lo: s.date_earliest?.value, hi: s.date_latest?.value, source: s.date_earliest?.source, locked: s.date_earliest?.locked };
};

describe("batch date shift", () => {
  it("moves both dates N years later or earlier, as a person's locked edit; any member may", async () => {
    const a = await dated("1990-06-01", "1990-08-31"), b = await dated("1975-01-01", "1979-12-31");
    expect(await shiftJson([a], 3, KAT)).toMatchObject({ shifted: 1, skipped: { locked: 0, undated: 0 } });
    expect(await dates(a)).toEqual({ lo: "1993-06-01", hi: "1993-08-31", source: "user", locked: true });
    expect((await shiftJson([b], -2)).shifted).toBe(1);
    expect(await dates(b)).toEqual({ lo: "1973-01-01", hi: "1977-12-31", source: "user", locked: true });
    expect(await E.DB.prepare("SELECT action FROM audit_log ORDER BY id").all()).toMatchObject({ results: [{ action: "date_shift" }, { action: "date_shift" }] });
  });

  it("skips a photo with either date confirmed by a person, and one with no date", async () => {
    const confirmed = await dated("1960-01-01", "1960-12-31");
    await date(confirmed, "date_latest", "1961-12-31", { user: true });
    const undated = await photo(), ok = await dated("1980-01-01", "1980-12-31");
    const r = await shiftJson([confirmed, undated, ok], 5);
    expect(r).toMatchObject({ shifted: 1, skipped: { locked: 1, undated: 1 } });
    expect((await dates(confirmed)).hi).toBe("1961-12-31");
    expect((await shiftJson([confirmed, undated], 5))).toEqual({ shifted: 0, skipped: { locked: 1, undated: 1 }, shift_id: null });
  });

  it("Feb 29 becomes Feb 28 in a year without one", async () => {
    const a = await dated("1992-02-29", "1992-02-29"), b = await dated("1992-02-29", "1992-03-01");
    await shiftJson([a], 1);
    await shiftJson([b], 4);
    expect(await dates(a)).toMatchObject({ lo: "1993-02-28", hi: "1993-02-28" });
    expect(await dates(b)).toMatchObject({ lo: "1996-02-29", hi: "1996-03-01" });
  });

  it("undo brings back the dates shown before, a person's unlocked note dates and a waiting change included; once only", async () => {
    const ai = await dated("1990-06-01", "1990-08-31");
    const noted = await dated("1950-01-01", "1950-12-31", { user: true, unlocked: true });
    await date(noted, "date_earliest", "1951-01-01", { pending: true });
    const r = await shiftJson([ai, noted], 10);
    expect(await dates(noted)).toMatchObject({ lo: "1960-01-01", source: "user", locked: true });
    const res = await undo(r.shift_id);
    expect(await res.json()).toEqual({ undone: 2, skipped: 0 });
    expect(await dates(ai)).toEqual({ lo: "1990-06-01", hi: "1990-08-31", source: "claude", locked: false });
    expect(await dates(noted)).toEqual({ lo: "1950-01-01", hi: "1950-12-31", source: "user", locked: false });
    expect(await E.DB.prepare("SELECT status, pending FROM assertions WHERE subject_id = ? AND pending = 1").bind(noted).first()).toEqual({ status: "proposed", pending: 1 });
    expect((await undo(r.shift_id)).status).toBe(409);
  });

  it("undo leaves a photo whose dates someone changed since", async () => {
    const a = await dated("1990-06-01", "1990-08-31"), b = await dated("1970-01-01", "1970-12-31");
    const r = await shiftJson([a, b], 2);
    expect((await send("PATCH", `/api/photos/${b}/fields`, { field: "date_earliest", value: "1972-05-01" })).status).toBe(200);
    expect(await (await undo(r.shift_id)).json()).toEqual({ undone: 1, skipped: 1 });
    expect(await dates(a)).toMatchObject({ lo: "1990-06-01", source: "claude" });
    expect(await dates(b)).toMatchObject({ lo: "1972-05-01", hi: "1972-12-31", source: "user" });
  });

  it("shifts 60 photos with all-different dates in one write of at most 6 statements; undo restores them", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) ids.push(await dated(`${1900 + i}-03-0${1 + (i % 9)}`, `${1900 + i}-11-2${i % 10}`));
    const batch = vi.spyOn(E.DB, "batch");
    const r = await shiftJson(ids, 7);
    expect(r).toMatchObject({ shifted: 60, skipped: { locked: 0, undated: 0 } });
    expect((batch.mock.calls[0][0] as unknown[]).length).toBeLessThanOrEqual(6);
    batch.mockRestore();
    expect(await dates(ids[59])).toMatchObject({ lo: "1966-03-06", hi: "1966-11-29", source: "user", locked: true });
    expect(await (await undo(r.shift_id)).json()).toEqual({ undone: 60, skipped: 0 });
    for (const [i, id] of ids.entries()) expect(await dates(id)).toMatchObject({ lo: `${1900 + i}-03-0${1 + (i % 9)}`, source: "claude" });
  });

  it("only its maker or an admin may undo", async () => {
    const r = await shiftJson([await dated("1990-06-01", "1990-08-31")], 1, KAT);
    expect((await undo(r.shift_id, ANN)).status).toBe(403);
    expect((await undo(r.shift_id, NEIL)).status).toBe(200);
    expect((await undo("01ARZ3NDEKTSV4RRFFQ69G5FAV")).status).toBe(404);
  });

  it("bad years -> 400", async () => {
    const a = await dated("1990-06-01", "1990-08-31");
    for (const y of [0, 101, -101, 1.5, "2", null]) expect((await shift([a], y)).status).toBe(400);
    expect((await send("POST", "/api/photos/shift-dates", { photo_ids: [a], years: 1, extra: 1 }, NEIL)).status).toBe(400);
  });
});
