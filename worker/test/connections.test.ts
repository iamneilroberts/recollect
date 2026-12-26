// Connections: who appears with whom. Pair counts are distinct photos, confirmed faces only, hidden photos never count.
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
  await E.DB.exec("DELETE FROM faces; DELETE FROM photos; DELETE FROM users; DELETE FROM people;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('ella@example.com', 'member', 0)").run();
});

const jwt = () =>
  new SignJWT({ email: "ella@example.com" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const getJ = async (path: string) => {
  const r = await app.fetch(new Request(`https://x.test${path}`, { headers: { "Cf-Access-Jwt-Assertion": await jwt() } }), E);
  return { status: r.status, body: (await r.json()) as any };
};

let n = 0;
async function photo(o: { hidden?: boolean; back_of?: string; sensitive?: boolean } = {}) {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, source_name, scanned_at, back_of, hidden_at, hidden_by, sensitive_at)
     VALUES (?, ?, 'ready', 'png', 1, 600, 400, 0, ?, 'unsorted', ?, 'scan.png', 0, ?, ?, ?, ?)`,
  ).bind(id, id, ++n, n, o.back_of ?? null, o.hidden ? 1 : null, o.hidden ? "ella@example.com" : null, o.sensitive ? 1 : null).run();
  return id;
}
async function person(name: string) {
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES (?, ?, 'x', 0, 0)").bind(id, name).run();
  return id;
}
const tag = (photoId: string, personId: string, status = "confirmed") => E.DB.prepare(
  "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, 0, 0)",
).bind(newId(), photoId, status, personId).run();

describe("GET /api/connections", () => {
  it("counts distinct shared photos per pair, confirmed faces on listed photos only", async () => {
    const [ella, kat, sal, rollins] = [await person("Ella"), await person("Kat"), await person("Sal"), await person("Rollins")];
    const p1 = await photo(), p2 = await photo(), p3 = await photo(), hidden = await photo({ hidden: true });
    await tag(p1, ella); await tag(p1, kat); await tag(p1, kat); // Kat twice on one photo: still one shared photo
    await tag(p2, ella); await tag(p2, kat); await tag(p2, sal);
    await tag(p3, ella); await tag(p3, rollins, "suggested"); // unconfirmed: no pair, Rollins not listed
    await tag(hidden, ella); await tag(hidden, sal); // hidden: adds nothing
    const back = await photo({ back_of: p3 });
    await tag(back, ella); await tag(back, sal); // a back is never listed on its own
    const { status, body } = await getJ("/api/connections");
    expect(status).toBe(200);
    const key = (a: string, b: string) => [a, b].sort().join("|");
    const pairs = Object.fromEntries(body.pairs.map((p: any) => [key(p.a, p.b), p.n]));
    expect(pairs).toEqual({ [key(ella, kat)]: 2, [key(ella, sal)]: 1, [key(kat, sal)]: 1 });
    for (const p of body.pairs) expect(p.a < p.b).toBe(true);
    const people = Object.fromEntries(body.people.map((p: any) => [p.name, p.n]));
    expect(people).toEqual({ Ella: 3, Kat: 2, Sal: 1 });
    expect(body.people[0].name).toBe("Ella");
    expect(body.people[0].cover).toMatchObject({ x: 0.1, w: 0.2, sensitive: false });
    expect([p1, p2, p3]).toContain(body.people[0].cover.photo_id);
  });

  it("flags a sensitive cover and still counts its pair", async () => {
    const [ella, kat] = [await person("Ella"), await person("Kat")];
    const s = await photo({ sensitive: true });
    await tag(s, ella); await tag(s, kat);
    const { body } = await getJ("/api/connections");
    expect(body.pairs).toHaveLength(1);
    expect(body.people.every((p: any) => p.cover.sensitive)).toBe(true);
  });
});

describe("GET /api/connections/photos", () => {
  it("lists listed photos where both are confirmed, once each", async () => {
    const [ella, kat, sal] = [await person("Ella"), await person("Kat"), await person("Sal")];
    const p1 = await photo(), p2 = await photo(), p3 = await photo(), hidden = await photo({ hidden: true }), s = await photo({ sensitive: true });
    await tag(p1, ella); await tag(p1, kat); await tag(p1, kat);
    await tag(p2, ella); await tag(p2, kat, "suggested");
    await tag(p3, ella); await tag(p3, sal);
    await tag(hidden, ella); await tag(hidden, kat);
    await tag(s, kat); await tag(s, ella);
    const { status, body } = await getJ(`/api/connections/photos?a=${kat}&b=${ella}`);
    expect(status).toBe(200);
    expect(body.photos.map((p: any) => p.id)).toEqual([p1, s]);
    expect(body.photos.map((p: any) => p.sensitive)).toEqual([false, true]);
  });

  it("refuses bad or equal ids", async () => {
    const ella = await person("Ella");
    expect((await getJ(`/api/connections/photos?a=${ella}&b=${ella}`)).status).toBe(400);
    expect((await getJ(`/api/connections/photos?a=x&b=${ella}`)).status).toBe(400);
  });
});

describe("a person's chosen face shot", () => {
  const put = async (path: string, body: unknown) =>
    (await app.fetch(new Request(`https://x.test${path}`, { method: "PUT", headers: { "Cf-Access-Jwt-Assertion": await jwt(), "Content-Type": "application/json" }, body: JSON.stringify(body) }), E)).status;
  const faceOn = async (photoId: string, personId: string, w: number, status = "confirmed") => {
    const id = newId();
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, ?, ?, 0.9, ?, ?, 0, 0)")
      .bind(id, photoId, w, w, status, personId).run();
    return id;
  };
  it("wins over the largest face everywhere, falls back when it stops counting, and must be theirs and confirmed", async () => {
    const [kat, sal] = [await person("Kat"), await person("Sal")];
    const p1 = await photo(), p2 = await photo();
    await faceOn(p1, kat, 0.4); await faceOn(p1, sal, 0.2); // the largest of Kat's faces: picked automatically
    const small = await faceOn(p2, kat, 0.1);
    const covers = async () => {
      const ppl = (await getJ("/api/people")).body.find((x: any) => x.id === kat).cover.photo_id;
      const cn = (await getJ("/api/connections")).body.people.find((x: any) => x.id === kat).cover.photo_id;
      return [ppl, cn];
    };
    expect(await covers()).toEqual([p1, p1]);
    expect(await put(`/api/people/${kat}/cover`, { face_id: small })).toBe(200);
    expect(await covers()).toEqual([p2, p2]);
    const salsFace = (await E.DB.prepare("SELECT id FROM faces WHERE person_id = ?").bind(sal).first()).id;
    expect(await put(`/api/people/${kat}/cover`, { face_id: salsFace })).toBe(400); // not Kat's
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = 'ella@example.com' WHERE id = ?").bind(p2).run();
    expect(await covers()).toEqual([p1, p1]); // the chosen face is on a hidden photo now: back to automatic
    await E.DB.prepare("UPDATE photos SET hidden_at = NULL, hidden_by = NULL WHERE id = ?").bind(p2).run();
    expect(await put(`/api/people/${kat}/cover`, { face_id: null })).toBe(200);
    expect(await covers()).toEqual([p1, p1]);
  });
});
