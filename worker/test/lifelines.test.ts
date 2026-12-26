// Lifelines: confirmed faces on listed, dated photos only; ranges come through as ranges; people with nothing to draw are counted.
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
  await E.DB.exec("DELETE FROM faces; DELETE FROM assertions; DELETE FROM photos; DELETE FROM users; DELETE FROM people;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('ella@example.com', 'member', 0)").run();
});

const jwt = () =>
  new SignJWT({ email: "ella@example.com" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const getJ = async (path: string) => {
  const r = await app.fetch(new Request(`https://x.test${path}`, { headers: { "Cf-Access-Jwt-Assertion": await jwt() } }), E);
  return { status: r.status, body: (await r.json()) as any };
};

let n = 0;
async function photo(o: { hidden?: boolean; lo?: string; hi?: string } = {}) {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, source_name, scanned_at, hidden_at, hidden_by)
     VALUES (?, ?, 'ready', 'png', 1, 600, 400, 0, ?, 'unsorted', ?, 'scan.png', 0, ?, ?)`,
  ).bind(id, id, ++n, n, o.hidden ? 1 : null, o.hidden ? "ella@example.com" : null).run();
  for (const [field, v] of [["date_earliest", o.lo], ["date_latest", o.hi ?? o.lo]] as const)
    if (v) await E.DB.prepare("INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, ?, ?, 'user', 'accepted', 1, 0)").bind(id, field, JSON.stringify(v)).run();
  return id;
}
async function person(name: string, birth: number | null = null) {
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, birth_year, created_by, created_at, updated_at) VALUES (?, ?, ?, 'x', 0, 0)").bind(id, name, birth).run();
  return id;
}
const tag = (photoId: string, personId: string, status = "confirmed") => E.DB.prepare(
  "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, 0, 0)",
).bind(newId(), photoId, status, personId).run();

describe("GET /api/lifelines", () => {
  it("places dated photos by confirmed person with their year range; hidden, undated and unconfirmed never appear", async () => {
    const [ella, kat] = [await person("Ella", 1950), await person("Kat")];
    const exact = await photo({ lo: "1975-01-01", hi: "1975-12-31" }), range = await photo({ lo: "1980-01-01", hi: "1984-12-31" });
    const hidden = await photo({ hidden: true, lo: "1990-06-01" }), undated = await photo(), maybe = await photo({ lo: "1999-01-01" });
    await tag(exact, ella); await tag(exact, kat); await tag(range, ella);
    await tag(hidden, ella); await tag(undated, ella); await tag(maybe, ella, "suggested");
    const { status, body } = await getJ("/api/lifelines");
    expect(status).toBe(200);
    const byId = new Map<string, any>(body.photos.map((p: any) => [p.id, p]));
    expect([...byId.keys()].sort()).toEqual([exact, range].sort());
    expect(byId.get(exact)).toMatchObject({ year_lo: 1975, year_hi: 1975, person_ids: expect.arrayContaining([ella, kat]) });
    expect(byId.get(range)).toMatchObject({ year_lo: 1980, year_hi: 1984, person_ids: [ella] });
    expect(body.people.map((p: any) => p.id).sort()).toEqual([ella, kat].sort());
    expect(body.not_shown).toBe(0);
  });

  it("counts people with no birth year and no dated photo instead of listing them", async () => {
    const [sal, otto] = [await person("Sal", 1960), await person("Otto")];
    await tag(await photo({ hidden: true, lo: "1990-01-01" }), otto);
    const { body } = await getJ("/api/lifelines");
    expect(body.people.map((p: any) => p.id)).toEqual([sal]);
    expect(body.not_shown).toBe(1);
  });
});
