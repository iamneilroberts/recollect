// Explore (facet cloud): selections intersect, counts follow the narrowed set, hidden photos never show, the cap.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";
import { MAX_EXPLORE } from "../src/explore";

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
type Opts = { year?: string; place?: string; tags?: string[]; people?: string[]; hidden?: boolean };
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
  if (o.year) { await fact("date_earliest", `${o.year}-01-01`); await fact("date_latest", `${o.year}-12-31`); }
  if (o.place) await fact("place", { name: "x" }, o.place);
  if (o.tags) await fact("tags", o.tags);
  for (const p of o.people ?? [])
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, 'confirmed', ?, 0, 0)")
      .bind(newId(), id, p).run();
  return id;
}
async function person(name: string) {
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES (?, ?, 'x', 0, 0)").bind(id, name).run();
  return id;
}
async function place(name: string) {
  const id = newId();
  await E.DB.prepare("INSERT INTO places (id, name, status, created_by, created_at, updated_at) VALUES (?, ?, 'confirmed', 'x', 0, 0)").bind(id, name).run();
  return id;
}
const count = (facets: any[], id: string) => facets.find((f) => f.id === id)?.n ?? 0;

describe("GET /api/explore", () => {
  it("gives each person's birth year and relation, so two people with one name can be told apart (#8)", async () => {
    const [a, b] = [await person("Bea"), await person("Bea")];
    await E.DB.prepare("UPDATE people SET birth_year = 1990, relation_to_me = 'daughter' WHERE id = ?").bind(a).run();
    await photo({ people: [a, b] });
    const r = await getJ("/api/explore");
    expect(r.facets.person).toEqual(expect.arrayContaining([
      { id: a, name: "Bea", n: 1, birth_year: 1990, relation_to_me: "daughter" }, { id: b, name: "Bea", n: 1, birth_year: null, relation_to_me: null }]));
  });
  it("counts every facet over all listed photos, with labels", async () => {
    const ella = await person("Ella"), lake = await place("The lake");
    await photo({ year: "1964", place: lake, tags: ["Beach"], people: [ella] });
    await photo({ year: "1975", tags: ["beach", "dog"] });
    await photo();
    const r = await getJ("/api/explore");
    expect(r.total).toBe(3);
    expect(r.facets.person).toEqual([{ id: ella, name: "Ella", n: 1, birth_year: null, relation_to_me: null }]);
    expect(r.facets.decade.map((d: any) => [d.id, d.name, d.n])).toEqual([["1960", "1960s", 1], ["1970", "1970s", 1]]);
    expect(r.facets.place).toEqual([{ id: lake, name: "The lake", n: 1 }]);
    expect(r.facets.tag.map((t: any) => [t.id, t.n])).toEqual([["beach", 2], ["dog", 1]]);
    expect(count(r.facets.batch, "unsorted")).toBe(3);
    expect(r.photos[0]).toMatchObject({ rotation: 0, copies_v: 1, date_label: "1964", sensitive: false });
  });

  it("matches every selected value (AND) and narrows the counts", async () => {
    const ella = await person("Ella"), kat = await person("Kat");
    const both = await photo({ year: "1964", tags: ["beach"], people: [ella, kat] });
    await photo({ year: "1966", tags: ["snow"], people: [ella] });
    await photo({ year: "1985", tags: ["beach"], people: [kat] });
    const r = await getJ(`/api/explore?person=${ella}&person=${kat}`);
    expect(r.photos.map((p: any) => p.id)).toEqual([both]);
    const e = await getJ(`/api/explore?person=${ella}&decade=1960`);
    expect(e.total).toBe(2);
    expect(count(e.facets.person, kat)).toBe(1);
    expect(e.facets.tag.map((t: any) => [t.id, t.n])).toEqual([["beach", 1], ["snow", 1]]);
    expect(e.facets.decade.map((d: any) => d.id)).toEqual(["1960"]); // 1980s gone from the narrowed set
    const none = await getJ(`/api/explore?tag=snow&decade=1980`);
    expect(none.total).toBe(0);
    expect(none.facets.tag).toEqual([{ id: "snow", name: "snow", n: 0 }]); // a selected value keeps its label
  });

  it("never shows a hidden photo in counts, labels or photos", async () => {
    const sal = await person("Sal"), lake = await place("The lake");
    const seen = await photo({ year: "1990" });
    await photo({ year: "1950", place: lake, tags: ["secret"], people: [sal], hidden: true });
    const r = await getJ("/api/explore");
    expect(r.photos.map((p: any) => p.id)).toEqual([seen]);
    expect(r.total).toBe(1);
    expect(r.facets.person).toEqual([]);
    expect(r.facets.place).toEqual([]);
    expect(r.facets.tag).toEqual([]);
    expect(r.facets.decade.map((d: any) => d.id)).toEqual(["1990"]);
    expect((await getJ(`/api/explore?person=${sal}`)).total).toBe(0);
  });

  it("only counts confirmed faces", async () => {
    const kat = await person("Kat");
    const id = await photo();
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, 'auto', ?, 0, 0)")
      .bind(newId(), id, kat).run();
    expect((await getJ("/api/explore")).facets.person).toEqual([]);
  });

  it("groups the photos, decades in order and the rest last", async () => {
    const a = await photo({ year: "1975" }), b = await photo({ year: "1962" }), c = await photo();
    const r = await getJ("/api/explore?group=decade");
    expect(r.groups).toEqual([
      { key: "1960", label: "1960s", photo_ids: [b] },
      { key: "1970", label: "1970s", photo_ids: [a] },
      { key: null, label: "No date", photo_ids: [c] },
    ]);
  });

  it("caps the photos and says how many match", async () => {
    const ids = Array.from({ length: MAX_EXPLORE + 3 }, () => newId());
    await E.DB.batch(ids.map((id, i) => E.DB.prepare(
      `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, source_name, scanned_at)
       VALUES (?, ?, 'ready', 'png', 1, 600, 400, 0, ?, 'unsorted', ?, 'scan.jpg', 0)`,
    ).bind(id, id, i, i)));
    const r = await getJ("/api/explore");
    expect(r.photos).toHaveLength(MAX_EXPLORE);
    expect(r.total).toBe(MAX_EXPLORE + 3);
    expect(count(r.facets.batch, "unsorted")).toBe(MAX_EXPLORE + 3);
  });

  it("rejects a bad filter", async () => {
    expect((await get("/api/explore?person=nope")).status).toBe(400);
    expect((await get("/api/explore?decade=1965")).status).toBe(400);
    expect((await get("/api/explore?group=tag")).status).toBe(400);
  });
});
