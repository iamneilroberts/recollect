// This year in the family: photos in or overlapping a year ("maybe" after the certain ones), people with ages, hidden never show.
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
  await E.DB.exec("DELETE FROM faces; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM assertions; DELETE FROM places; DELETE FROM events;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('ella@example.com', 'admin', 0)").run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const get = async (path: string) => app.fetch(new Request(`https://x.test${path}`, { headers: { "Cf-Access-Jwt-Assertion": await jwt({ email: "ella@example.com" }) } }), E);
const getJ = async (path: string) => (await get(path)).json() as Promise<any>;

let n = 0;
type Opts = { year?: string; from?: string; to?: string; place?: string; tags?: string[]; people?: string[]; hidden?: boolean };
/** A ready front photo with shown facts and confirmed faces, straight in D1. */
async function photo(o: Opts = {}) {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, source_name, scanned_at, hidden_at, hidden_by)
     VALUES (?, ?, 'ready', 'png', 1, 600, 400, 0, ?, 'unsorted', ?, 'scan.jpg', 0, ?, ?)`,
  ).bind(id, id, ++n, n, o.hidden ? 1 : null, o.hidden ? "kat@example.com" : null).run();
  const fact = (field: string, value: unknown, ref: string | null = null) => E.DB.prepare(
    "INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at, ref_id) VALUES ('photo', ?, ?, ?, 'user', 'accepted', 1, 0, ?)",
  ).bind(id, field, JSON.stringify(value), ref).run();
  if (o.from) { await fact("date_earliest", `${o.from}-01-01`); await fact("date_latest", `${o.to ?? o.from}-12-31`); }
  if (o.year) { await fact("date_earliest", `${o.year}-01-01`); await fact("date_latest", `${o.year}-12-31`); }
  if (o.place) await fact("place", { name: "x" }, o.place);
  if (o.tags) await fact("tags", o.tags);
  for (const p of o.people ?? [])
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, 'confirmed', ?, 0, 0)")
      .bind(newId(), id, p).run();
  return id;
}
async function person(name: string, birth: number | null = null, death: number | null = null) {
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, birth_year, death_year, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'x', 0, 0)").bind(id, name, birth, death).run();
  return id;
}
async function place(name: string) {
  const id = newId();
  await E.DB.prepare("INSERT INTO places (id, name, status, created_by, created_at, updated_at) VALUES (?, ?, 'confirmed', 'x', 0, 0)").bind(id, name).run();
  return id;
}
const count = (facets: any[], id: string) => facets.find((f) => f.id === id)?.n ?? 0;

describe("GET /api/year/:y", () => {
  it("lists the year's photos (certain first, ranges as maybe), people with ages, places, and prev/next", async () => {
    const ella = await person("Ella", 1960), nell = await person("Nell"), lake = await place("The lake");
    const range = await photo({ from: "1960", to: "1970", people: [ella] });
    const sure = await photo({ year: "1964", place: lake, people: [ella, nell] });
    await photo({ year: "1975" });
    await photo();
    const r = await getJ("/api/year/1964");
    expect(r.photos.map((p: any) => [p.id, p.maybe])).toEqual([[sure, false], [range, true]]);
    expect(r.total).toBe(2);
    expect(r.people.map((p: any) => [p.name, p.n, p.age])).toEqual([["Ella", 2, 4], ["Nell", 1, null]]);
    expect(r.places).toEqual([{ id: lake, name: "The lake", n: 1 }]);
    expect([r.prev, r.next]).toEqual([1963, 1965]);
    expect((await getJ("/api/year/1975")).prev).toBe(1970);
    expect((await getJ("/api/year")).year).toBe(1964); // busiest year when none is asked for (ties: the later year)
    expect((await get("/api/year/abc")).status).toBe(400);
  });

  it("leaves out broad date guesses and gives no age after a death year", async () => {
    const otto = await person("Otto", 1900, 1950);
    await photo({ from: "1940", to: "1979" });
    await photo({ from: "1955", to: "1958", people: [otto] });
    const r = await getJ("/api/year/1956");
    expect(r.total).toBe(1);
    expect(r.people).toEqual([{ id: otto, name: "Otto", n: 1, age: null }]);
    expect(r.years.map((y: any) => y.year)).toEqual([1955, 1956, 1957, 1958]);
    expect((await getJ("/api/year/1956?limit=1")).photos).toHaveLength(1);
  });

  it("never shows a hidden photo in the photos, people or places", async () => {
    const sal = await person("Sal"), lake = await place("The lake");
    await photo({ year: "1980", place: lake, people: [sal], hidden: true });
    const r = await getJ("/api/year/1980");
    expect(r).toMatchObject({ total: 0, photos: [], people: [], places: [], years: [] });
  });
});
