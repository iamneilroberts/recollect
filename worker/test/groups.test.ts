// Unknown-face groups (issue #9).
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
  await E.DB.exec("DELETE FROM face_groups; DELETE FROM face_rejections; DELETE FROM faces; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM jobs;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('neil@example.com', 'admin', 0)").run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const asUser = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ email: "neil@example.com" }) });
const asAgent = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key" });
const post = async (path: string, body: unknown, agent = false) =>
  call(path, { method: "POST", headers: { ...(agent ? await asAgent() : await asUser()), "Content-Type": "application/json" }, body: JSON.stringify(body) });
const get = async (path: string, agent = false) => (await call(path, { headers: agent ? await asAgent() : await asUser() })).json() as Promise<any>;

async function mkPhoto(o: { discarded?: number; status?: string } = {}) {
  const id = newId();
  await E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, discarded) VALUES (?, ?, ?, 'png', 1, 1, 1, 0, 0, ?)")
    .bind(id, id, o.status ?? "ready", o.discarded ?? 0).run();
  return id;
}
async function mkFace(photoId: string, status = "unknown", person_id: string | null = null) {
  const id = newId();
  await E.DB.prepare(
    "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, 0, 0)",
  ).bind(id, photoId, status, person_id).run();
  await E.DB.prepare(
    `UPDATE photos SET unidentified_count = (SELECT COUNT(*) FROM faces WHERE photo_id = ?1 AND status IN ('unknown','suggested')) WHERE id = ?1`,
  ).bind(photoId).run();
  return id;
}
/** n unknown faces, each on its own photo */
const unknownFaces = async (n: number) => Promise.all(Array.from({ length: n }, async () => mkFace(await mkPhoto())));
async function mkPerson(display_name: string) {
  return ((await (await post("/api/people", { display_name })).json()) as any).id as string;
}
const queued = (kind: string) => E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = ? AND status = 'queued'").bind(kind).first().then((r: any) => r.n);
async function claim(kind: string) {
  return ((await (await post("/agent/jobs/next", { kinds: [kind] }, true)).json()) as any).job as { id: string; claim_token: string; payload: any } | null;
}
const result = (j: { id: string; claim_token: string }, res: unknown) => post(`/agent/jobs/${j.id}/result`, { claim_token: j.claim_token, result: res }, true);
async function runGroupJob(groups: string[][]) {
  await E.DB.prepare("UPDATE jobs SET updated_at = 0 WHERE kind = 'group'").run(); // past the cooldown
  await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'group', 'queued', '{}', 0, 0)").bind(newId()).run();
  return result((await claim("group"))!, { groups });
}
const face = (id: string) => E.DB.prepare("SELECT * FROM faces WHERE id = ?").bind(id).first();
const rejections = (id: string) => E.DB.prepare("SELECT person_id FROM face_rejections WHERE face_id = ?").bind(id).all().then((r: any) => r.results.map((x: any) => x.person_id));

describe("group jobs", () => {
  it("the homelab gets only unknown faces on shown photos, as ids", async () => {
    const [a, b] = await unknownFaces(2);
    const kat = await mkPerson("Kat");
    const p = await mkPhoto();
    await mkFace(p, "confirmed", kat);
    await mkFace(p, "suggested", kat);
    await mkFace(await mkPhoto({ discarded: 1 }));
    const r = await get("/agent/faces/unknown", true);
    expect(r.faces.map((f: any) => f.face_id).sort()).toEqual([a, b].sort());
    expect(Object.keys(r.faces[0]).sort()).toEqual(["face_id", "photo_id"]);
  });

  it("a faces result and a match result each queue one group job", async () => {
    const p = await mkPhoto();
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'faces', 'queued', ?, 0, 0)")
      .bind(newId(), JSON.stringify({ photo_id: p })).run();
    const fj = (await claim("faces"))!;
    expect((await result(fj, { faces: [{ id: newId(), x: 0.1, y: 0.1, w: 0.2, h: 0.2, det_score: 0.9 }], rotation: null })).status).toBe(200);
    expect(await queued("group")).toBe(1);
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'match', 'queued', '{}', 0, 0)").bind(newId()).run();
    expect((await result((await claim("match"))!, { updates: [] })).status).toBe(200);
    expect(await queued("group")).toBe(1);
  });

  it("a result replaces every group; groups are listed largest first and counted", async () => {
    const f = await unknownFaces(7);
    await runGroupJob([[f[0], f[1]]]);
    expect((await runGroupJob([[f[2], f[3]], [f[4], f[5], f[6]]])).status).toBe(200);
    const r = await get("/api/face-groups");
    const big = [f[4], f[5], f[6]].sort(), small = [f[2], f[3]].sort(); // ids made in one millisecond are not in order
    expect(r.groups.map((g: any) => g.faces.map((x: any) => x.face_id))).toEqual([big, small]);
    expect(r.groups[0]).toMatchObject({ id: big[0], size: 3 });
    expect(Object.keys(r.groups[0].faces[0]).sort()).toEqual(["copies_v", "face_id", "h", "photo_id", "rotation", "sensitive", "w", "x", "y"]);
    expect(r.totals).toEqual({ groups: 2, grouped_faces: 5, to_name: 7 });
    expect(await get("/api/face-groups/count")).toEqual({ groups: 2, grouped_faces: 5, to_name: 7 });
  });

  it("preview lists each group's first face and its size; group= lists one group's faces; hidden photos stay out", async () => {
    const f = await unknownFaces(5);
    await runGroupJob([[f[0], f[1], f[2]], [f[3], f[4]]]);
    const big = [f[0], f[1], f[2]].sort();
    const p = await get("/api/face-groups?preview=1");
    expect(p.groups.map((g: any) => [g.id, g.size, g.faces.length])).toEqual([[big[0], 3, 1], [[f[3], f[4]].sort()[0], 2, 1]]);
    expect(p.groups[0].faces[0].face_id).toBe(big[0]);
    expect(p.totals).toEqual({ groups: 2, grouped_faces: 5, to_name: 5 });
    const one = await get(`/api/face-groups?group=${big[0]}`);
    expect(one.groups.map((g: any) => g.faces.map((x: any) => x.face_id))).toEqual([big]);
    const hiddenPhoto = (await E.DB.prepare("SELECT photo_id FROM faces WHERE id = ?").bind(big[1]).first() as any).photo_id;
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = 'kat@example.com' WHERE id = ?").bind(hiddenPhoto).run();
    expect((await get(`/api/face-groups?group=${big[0]}`)).groups[0]).toMatchObject({ size: 2, faces: [{ face_id: big[0] }, { face_id: big[2] }] });
    expect((await call("/api/face-groups?group=nope", { headers: await asUser() })).status).toBe(400);
  });

  it("faces that are no longer unknown drop out, and a group left with one face is not shown", async () => {
    const f = await unknownFaces(3);
    const kat = await mkPerson("Kat");
    await E.DB.prepare("UPDATE faces SET status = 'confirmed', person_id = ? WHERE id = ?").bind(kat, f[0]).run();
    await runGroupJob([[f[0], f[1], f[2]]]); // f[0] was named while the job ran
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM face_groups").first()).n).toBe(2);
    await E.DB.prepare("UPDATE faces SET status = 'ignored' WHERE id = ?").bind(f[1]).run();
    expect((await get("/api/face-groups")).groups).toEqual([]);
    expect((await get("/api/face-groups/count")).groups).toBe(0);
  });

  it("singles: unknown faces in no group of 2 or more, not on hidden photos, newest first", async () => {
    const f = await unknownFaces(5);
    await runGroupJob([[f[0], f[1]], [f[2], f[3]]]);
    await E.DB.prepare("UPDATE faces SET status = 'ignored' WHERE id = ?").bind(f[3]).run(); // f[2]'s group is left with one face
    const hiddenPhoto = (await E.DB.prepare("SELECT photo_id FROM faces WHERE id = ?").bind(f[4]).first() as any).photo_id;
    const r = await get("/api/face-groups/singles");
    expect(r.faces.map((x: any) => x.face_id).sort()).toEqual([f[2], f[4]].sort());
    expect(Object.keys(r.faces[0]).sort()).toEqual(["copies_v", "face_id", "h", "photo_id", "rotation", "sensitive", "w", "x", "y"]);
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = 'kat@example.com' WHERE id = ?").bind(hiddenPhoto).run();
    expect((await get("/api/face-groups/singles")).faces.map((x: any) => x.face_id)).toEqual([f[2]]);
  });

  it("a queued group job waits while one runs and for a few minutes after one finishes", async () => {
    const f = await unknownFaces(2);
    const queue = () => E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'group', 'queued', '{}', 0, 0)").bind(newId()).run();
    await queue();
    const first = (await claim("group"))!;
    await queue();
    expect(await claim("group")).toBeNull(); // one is running
    await result(first, { groups: [f] });
    expect(await claim("group")).toBeNull(); // just finished
    await E.DB.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").bind(Date.now() - 4 * 60 * 1000, first.id).run();
    expect(await claim("group")).not.toBeNull();
  });

  it("refuses a group of one and a face in two groups", async () => {
    const f = await unknownFaces(3);
    expect((await runGroupJob([[f[0]]])).status).toBe(400);
    expect((await runGroupJob([[f[0], f[1]], [f[1], f[2]]])).status).toBe(400);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'group' AND status = 'failed'").first()).n).toBe(2);
  });
});

describe("naming a group", () => {
  it("confirms the ticked faces, records the unticked as not this person, and queues matching", async () => {
    const f = await unknownFaces(4);
    await runGroupJob([f]);
    const kat = await mkPerson("Kat");
    const r = await post("/api/face-groups/name", { face_ids: [f[0], f[1], f[2]], not_ids: [f[3]], person_id: kat });
    expect(await r.json()).toEqual({ person_id: kat, named: 3, skipped: 0 });
    for (const id of f.slice(0, 3)) expect(await face(id)).toMatchObject({ status: "confirmed", person_id: kat, confirmed_by: "neil@example.com" });
    expect(await face(f[3])).toMatchObject({ status: "unknown", person_id: null });
    expect(await rejections(f[3])).toEqual([kat]);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM face_groups").first()).n).toBe(0);
    const photo = await E.DB.prepare("SELECT identified_count, unidentified_count FROM photos WHERE id = (SELECT photo_id FROM faces WHERE id = ?)").bind(f[0]).first();
    expect(photo).toEqual({ identified_count: 1, unidentified_count: 0 });
    expect(await queued("match")).toBe(1);
  });

  it("an unticked face stays rejected: a later match never suggests that person for it", async () => {
    const f = await unknownFaces(2);
    const kat = await mkPerson("Kat");
    await post("/api/face-groups/name", { face_ids: [f[0]], not_ids: [f[1]], person_id: kat });
    const j = (await claim("match"))!;
    await result(j, { updates: [{ face_id: f[1], person_id: kat, match_score: 0.7, match_basis: null }] });
    expect(await face(f[1])).toMatchObject({ status: "unknown", person_id: null });
  });

  it("an unticked face named as that person in the meantime gets no 'not this person'", async () => {
    const kat = await mkPerson("Kat");
    const [a] = await unknownFaces(1);
    const b = await mkFace(await mkPhoto(), "confirmed", kat);
    await post("/api/face-groups/name", { face_ids: [a], not_ids: [b], person_id: kat });
    expect(await face(b)).toMatchObject({ status: "confirmed", person_id: kat });
    expect(await rejections(b)).toEqual([]);
  });

  it("an unticked face suggested as that person goes back to unknown", async () => {
    const kat = await mkPerson("Kat");
    const [a] = await unknownFaces(1);
    const b = await mkFace(await mkPhoto(), "suggested", kat);
    await post("/api/face-groups/name", { face_ids: [a], not_ids: [b], person_id: kat });
    expect(await face(b)).toMatchObject({ status: "unknown", person_id: null });
    expect(await rejections(b)).toEqual([kat]);
  });

  it("skips faces already named or ignored, and faces someone said are not this person", async () => {
    const kat = await mkPerson("Kat"), sal = await mkPerson("Sal");
    const [open, rejected] = await unknownFaces(2);
    const named = await mkFace(await mkPhoto(), "confirmed", sal);
    const ignored = await mkFace(await mkPhoto(), "ignored");
    await E.DB.prepare("INSERT INTO face_rejections (face_id, person_id, created_at) VALUES (?, ?, 0)").bind(rejected, kat).run();
    const r = await post("/api/face-groups/name", { face_ids: [open, rejected, named, ignored], person_id: kat });
    expect(await r.json()).toMatchObject({ named: 1, skipped: 3 });
    expect(await face(open)).toMatchObject({ status: "confirmed", person_id: kat });
    expect(await face(rejected)).toMatchObject({ status: "unknown" });
    expect(await face(named)).toMatchObject({ status: "confirmed", person_id: sal });
    expect(await face(ignored)).toMatchObject({ status: "ignored" });
  });

  it("can add a new person; nothing is created when no face can be named", async () => {
    const f = await unknownFaces(2);
    const r = (await (await post("/api/face-groups/name", { face_ids: f, person: { display_name: " Aunt Kat ", relation_to_me: "aunt" } })).json()) as any;
    expect(r.named).toBe(2);
    expect(await E.DB.prepare("SELECT display_name, relation_to_me FROM people WHERE id = ?").bind(r.person_id).first()).toEqual({ display_name: "Aunt Kat", relation_to_me: "aunt" });
    const again = await post("/api/face-groups/name", { face_ids: f, person: { display_name: "Someone" } });
    expect(again.status).toBe(409);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM people").first()).n).toBe(1);
  });

  it("refuses bad bodies", async () => {
    const [a, b] = await unknownFaces(2);
    const kat = await mkPerson("Kat");
    for (const body of [
      { face_ids: [], person_id: kat },
      { face_ids: [a], not_ids: [a], person_id: kat },
      { face_ids: ["nope"], person_id: kat },
      { face_ids: [a], person_id: newId() },
      { face_ids: [a], person: { display_name: "" } },
      { face_ids: [a, b] },
    ]) expect((await post("/api/face-groups/name", body)).status).toBe(400);
    expect(await face(a)).toMatchObject({ status: "unknown" });
  });
});
