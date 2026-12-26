// Photo edits (migration 0041): permissions, history and revert, params, the homelab's edited copies, egress, rate limit.
// Plus Auto-adjust (web/src/adjust.ts), which only sets slider values.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { cleanParams, EDITS_PER_HOUR } from "../src/adjust";
import { groupActivity, visibleEvents } from "../src/activity";
import { newId } from "../src/ulid";
import { adjustPixels, autoAdjust } from "../../web/src/adjust";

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

const ADMIN = "ella@example.com", KAT = "kat@example.com", SAL = "sal@example.com";

beforeEach(async () => {
  await E.DB.exec("DELETE FROM faces; DELETE FROM album_photos; DELETE FROM albums; DELETE FROM shares; DELETE FROM egress_overrides; DELETE FROM egress_requests; DELETE FROM audit_log; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM jobs; DELETE FROM restorations; DELETE FROM photo_edits; DELETE FROM activity; DELETE FROM settings WHERE key = 'adjust_by_people';");
  // most tests are about members confirmed in a photo, so the admin switch is on; "the admin switch" tests turn it off
  await E.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('adjust_by_people', '1', 0)").run();
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'admin', 0), (?, 'member', 0), (?, 'member', 0)").bind(ADMIN, KAT, SAL).run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const as = async (email: string) => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const agent = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key" });
const req = async (email: string, path: string, body?: unknown) =>
  call(path, { method: body === undefined ? "GET" : "POST", headers: { ...(await as(email)), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const get = async (email: string, path: string) => (await (await req(email, path)).json()) as any;
const agentPost = async (path: string, body: unknown) =>
  call(path, { method: "POST", headers: { ...(await agent()), "Content-Type": "application/json" }, body: JSON.stringify(body) });
const agentPut = async (path: string, body: string | Uint8Array, type: string) => {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return call(path, { method: "PUT", headers: { ...(await agent()), "Content-Type": type, "Content-Length": String(bytes.length) }, body: bytes });
};
const text = async (r: Response) => (r.status === 200 ? r.text() : `HTTP ${r.status}`);

/** A ready photo with plain copies; Kat (linked to the person Kat) is confirmed in it unless `tagged` is false. */
async function mkPhoto(o: { tagged?: boolean; status?: string } = {}) {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, source_name, created_at, ready_at, batch_id, seq)
     VALUES (?, ?, 'ready', 'jpg', 4, 600, 400, 'a.jpg', 0, 1, 'unsorted', (SELECT COALESCE(MAX(seq), 0) + 1 FROM photos WHERE batch_id = 'unsorted'))`,
  ).bind(id, id).run();
  for (const k of ["thumb", "web"]) await E.BUCKET.put(`${k}/${id}.webp`, `plain-${k}`);
  await E.BUCKET.put(`originals/${id}.jpg`, "orig");
  if (o.tagged !== false) await tag(id, await person("Kat", KAT, "allow"), o.status ?? "confirmed");
  return id;
}
async function person(name: string, linked?: string, egress: string | null = null) {
  const existing = linked && (await E.DB.prepare("SELECT person_id FROM users WHERE email = ?").bind(linked).first("person_id"));
  if (existing) return existing as string;
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, created_at, updated_at, created_by, egress_pref) VALUES (?, ?, 0, 0, ?, ?)").bind(id, name, ADMIN, egress).run();
  if (linked) await E.DB.prepare("UPDATE users SET person_id = ? WHERE email = ?").bind(id, linked).run();
  return id;
}
const tag = (photoId: string, personId: string, status = "confirmed") => E.DB.prepare(
  "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, 0, 0)",
).bind(newId(), photoId, status, status === "unknown" ? null : personId).run();
const edit = (email: string, id: string, params: unknown, base?: string) => req(email, `/api/photos/${id}/edits`, { params, ...(base ? { base } : {}) });
const revert = (email: string, id: string, to: string | null) => req(email, `/api/photos/${id}/edits/revert`, { to });
const photoRow = (id: string) => E.DB.prepare("SELECT edit_key, edit_want, copies_v FROM photos WHERE id = ?").bind(id).first();

/** The homelab: claim the edit job, put the three copies, post the result. */
async function homelab(tagText = "edited") {
  const job = ((await (await agentPost("/agent/jobs/next", { kinds: ["edit"] })).json()) as any).job;
  const { photo_id, key: k } = job.payload;
  for (const [part, type] of [["full", "image/jpeg"], ["web", "image/webp"], ["thumb", "image/webp"]])
    expect((await agentPut(`/agent/edits/${photo_id}/${k}/${part}`, part === "full" ? JPEG : `${tagText}-${part}`, type)).status).toBe(200);
  const r = await agentPost(`/agent/jobs/${job.id}/result`, { claim_token: job.claim_token, result: { width: 300, height: 300, settings: { v: 1 } } });
  return { job, res: (await r.json()) as any };
}
// a minimal JPEG (as in viewing.test.ts) for the full-size copy, so the download can embed its details
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 6, 1, 2, 3, 4, 0xff, 0xdb, 0, 4, 7, 7, 0xff, 0xd9]);

describe("who may edit", () => {
  it("admins and members confirmed in the photo; not others, not suggested tags, not signed-out visitors", async () => {
    const p = await mkPhoto();
    expect((await get(KAT, `/api/photos/${p}/edits`)).can_edit).toBe(true);
    expect((await edit(KAT, p, { adjust: { warmth: -20 } })).status).toBe(200);
    expect((await edit(ADMIN, p, { adjust: { warmth: -30 } })).status).toBe(200);
    const g = await get(SAL, `/api/photos/${p}/edits`);
    expect(g.can_edit).toBe(false);
    expect(g.history).toHaveLength(2); // anyone who can see the photo sees its history
    expect((await edit(SAL, p, { adjust: { warmth: 10 } })).status).toBe(403);
    expect((await revert(SAL, p, null)).status).toBe(403);
    const q = await mkPhoto({ status: "suggested" });
    expect((await edit(KAT, q, { adjust: { warmth: 10 } })).status).toBe(403);
    // share links and upload keys have no Access sign-in, so /api turns them away before any route
    expect((await call(`/api/photos/${p}/edits`, { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("not on hidden, sensitive or set-aside photos, even for admins", async () => {
    for (const set of ["hidden_at = 1, hidden_by = 'ella@example.com'", "sensitive_at = 1, sensitive_by = 'sal@example.com'", "discarded = 1"]) {
      const p = await mkPhoto();
      await E.DB.prepare(`UPDATE photos SET ${set} WHERE id = ?`).bind(p).run();
      expect((await edit(ADMIN, p, { adjust: { warmth: 10 } })).status).toBe(409);
      if (!set.startsWith("hidden")) expect((await get(KAT, `/api/photos/${p}/edits`)).can_edit).toBe(false);
    }
  });
});

describe("the admin switch (Let people in a photo adjust it)", () => {
  it("off at first: only admins adjust, crop or revert; tagged members don't get the option", async () => {
    await E.DB.prepare("DELETE FROM settings WHERE key = 'adjust_by_people'").run();
    const p = await mkPhoto();
    expect((await get(KAT, "/api/adjust-setting")).by_people).toBe(false);
    expect((await get(KAT, `/api/photos/${p}/edits`)).can_edit).toBe(false);
    expect((await edit(KAT, p, { adjust: { warmth: 10 } })).status).toBe(403);
    expect((await revert(KAT, p, null)).status).toBe(403);
    expect((await edit(ADMIN, p, { adjust: { warmth: 10 } })).status).toBe(200);
    expect((await revert(ADMIN, p, null)).status).toBe(200);
  });

  it("only an admin turns it on; then the tagged-member rule applies", async () => {
    await E.DB.prepare("DELETE FROM settings WHERE key = 'adjust_by_people'").run();
    const p = await mkPhoto();
    const as2 = async (email: string, v: unknown) =>
      call("/api/adjust-setting", { method: "PUT", headers: { ...(await as(email)), "Content-Type": "application/json" }, body: JSON.stringify({ by_people: v }) });
    expect((await as2(KAT, true)).status).toBe(403);
    expect((await as2(ADMIN, "yes")).status).toBe(400);
    expect((await as2(ADMIN, true)).status).toBe(200);
    expect((await get(KAT, `/api/photos/${p}/edits`)).can_edit).toBe(true);
    expect((await edit(KAT, p, { adjust: { warmth: 10 } })).status).toBe(200);
    expect((await edit(SAL, p, { adjust: { warmth: 10 } })).status).toBe(403); // not in the photo
    expect((await as2(ADMIN, false)).status).toBe(200);
    expect((await edit(KAT, p, { adjust: { warmth: 20 } })).status).toBe(403);
  });
});

describe("crop guard", () => {
  it("a member may not crop out a confirmed face; unknown faces may go; admins crop freely", async () => {
    const p = await mkPhoto(); // Kat confirmed at x 0.1..0.3, y 0.1..0.3
    const cut = await edit(KAT, p, { crop: { x: 0.5, y: 0, w: 0.5, h: 1 } });
    expect(cut.status).toBe(400);
    expect(((await cut.json()) as any).error).toBe("This crop would cut out Kat. Ask an admin if it should.");
    expect((await edit(KAT, p, { crop: { x: 0.2, y: 0, w: 0.8, h: 1 } })).status).toBe(400); // half a face is cut too
    const g = await get(KAT, `/api/photos/${p}/edits`);
    expect(g.crop_guard).toBe(true);
    expect(g.faces).toEqual([{ x: 0.1, y: 0.1, w: 0.2, h: 0.2, name: "Kat" }]);
    const q = await mkPhoto({ tagged: false });
    await tag(q, await person("Kat", KAT, "allow"));
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, created_at, updated_at) VALUES (?, ?, 0.7, 0.7, 0.2, 0.2, 0.9, 'unknown', 0, 0)").bind(newId(), q).run();
    expect((await edit(KAT, q, { crop: { x: 0, y: 0, w: 0.5, h: 0.5 } })).status).toBe(200); // the unknown face is cut: fine
    const a = (await (await edit(ADMIN, p, { crop: { x: 0.5, y: 0, w: 0.5, h: 1 } })).json()) as any;
    expect(a.id).toBeTruthy();
    expect((await get(ADMIN, `/api/photos/${p}/edits`)).crop_guard).toBe(false);
    // the admin's crop is in place: Kat may change the colors under it, not move it to cut her out
    expect((await edit(KAT, p, { adjust: { warmth: 20 }, crop: { x: 0.5, y: 0, w: 0.5, h: 1 } })).status).toBe(200);
    expect((await edit(KAT, p, { adjust: { warmth: 20 }, crop: { x: 0.4, y: 0, w: 0.6, h: 1 } })).status).toBe(400);
    await revert(ADMIN, p, null);
    expect((await revert(KAT, p, a.id)).status).toBe(400); // nor bring back an admin's crop that is no longer in place
  });
});

describe("params", () => {
  it("clamps sliders and the crop box, drops what changes nothing", () => {
    expect(cleanParams({ adjust: { warmth: 150, tint: -12.6, contrast: 0 }, crop: { x: -0.5, y: 0.2, w: 2, h: 0.5 } }))
      .toEqual({ params: { adjust: { warmth: 100, tint: -13 }, crop: { x: 0, y: 0.2, w: 1, h: 0.5 } } });
    expect(cleanParams({ crop: { x: 0, y: 0, w: 1, h: 1 } })).toEqual({ params: {} });
    expect(cleanParams({ crop: { x: 0.999, y: 0.5, w: 0.0001, h: 0.1 } })).toEqual({ params: { crop: { x: 0.98, y: 0.5, w: 0.02, h: 0.1 } } });
  });

  it("rejects junk", async () => {
    for (const bad of [null, "x", [], { adjust: { exposure: 10 } }, { adjust: { warmth: "9" } }, { adjust: { warmth: NaN } }, { adjust: [] },
      { crop: { x: 0, y: 0, w: 1 } }, { crop: { x: 0, y: 0, w: 1, h: "1" } }, { crop: { x: 0, y: 0, w: 1, h: 1, z: 2 } }, { pixels: "data:image/png" }])
      expect("error" in cleanParams(bad), JSON.stringify(bad)).toBe(true);
    const p = await mkPhoto();
    expect((await edit(KAT, p, { adjust: { warmth: 1e9, brightness: "x" } })).status).toBe(400);
    expect((await edit(KAT, p, { adjust: { warmth: 0 } })).status).toBe(400); // nothing to save
    expect((await edit(KAT, p, { adjust: { warmth: 5 } }, "browser")).status).toBe(400);
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM photo_edits").first("n")).toBe(0);
  });
});

describe("history and revert", () => {
  it("every save and revert adds a row; nothing is deleted; the newest row is the current edit", async () => {
    const p = await mkPhoto();
    const a = (await (await edit(KAT, p, { adjust: { warmth: -20 } })).json()) as any;
    const b = (await (await edit(ADMIN, p, { adjust: { warmth: -20 }, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } })).json()) as any;
    expect((await revert(KAT, p, a.id)).status).toBe(200);
    let g = await get(KAT, `/api/photos/${p}/edits`);
    expect(g.current).toMatchObject({ kind: "revert", reverts_to: a.id, params: { adjust: { warmth: -20 } }, by: "Kat" });
    expect(g.history.map((h: any) => h.kind)).toEqual(["revert", "edit", "edit"]);
    expect(g.history[1]).toMatchObject({ id: b.id, by: "ella", params: { crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } } });
    expect((await revert(ADMIN, p, null)).status).toBe(200); // back to the original
    g = await get(KAT, `/api/photos/${p}/edits`);
    expect(g.current).toBeNull();
    expect(g.history).toHaveLength(4);
    expect((await revert(KAT, p, newId())).status).toBe(404);
    const other = await mkPhoto();
    expect((await revert(KAT, other, a.id)).status).toBe(404); // an edit of another photo
  });

  it("logs edit activity, so the people in the photo see who adjusted it", async () => {
    const p = await mkPhoto();
    await edit(ADMIN, p, { adjust: { tint: -40 }, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } });
    await revert(ADMIN, p, null);
    const { results } = await E.DB.prepare("SELECT actor_email, kind, detail FROM activity ORDER BY id").all();
    expect(results).toEqual([
      { actor_email: ADMIN, kind: "edit", detail: "adjust" }, { actor_email: ADMIN, kind: "edit", detail: "crop" },
      { actor_email: ADMIN, kind: "edit", detail: "revert" },
    ]);
    const items = groupActivity(await visibleEvents(E.DB, KAT, { limit: 50 }), 0);
    expect(items.map((i) => i.text)).toEqual(["ella adjusted, cropped and undid edits to a photo of you"]);
  });

  it("allows 20 changes per person per photo per hour", async () => {
    const p = await mkPhoto();
    for (let i = 1; i <= EDITS_PER_HOUR; i++) expect((await edit(KAT, p, { adjust: { warmth: i } })).status).toBe(200);
    expect((await edit(KAT, p, { adjust: { warmth: 50 } })).status).toBe(429);
    expect((await revert(KAT, p, null)).status).toBe(429);
    expect((await edit(ADMIN, p, { adjust: { warmth: 50 } })).status).toBe(200); // per person
  });
});

describe("edited copies", () => {
  it("the homelab makes them from the original and params; the gallery shows them; face crops keep the plain copy", async () => {
    const p = await mkPhoto();
    const v0 = (await photoRow(p)).copies_v;
    await edit(KAT, p, { adjust: { tint: -40 }, crop: { x: 0.05, y: 0, w: 0.5, h: 1 } });
    const job = await E.DB.prepare("SELECT kind, payload FROM jobs").first();
    const pl = JSON.parse(job.payload);
    expect(job.kind).toBe("edit");
    expect(pl).toMatchObject({ photo_id: p, ext: "jpg", base: "enhanced", adjust: { tint: -40 }, crop: { x: 0.05, y: 0, w: 0.5, h: 1 } });
    expect(pl.key).toMatch(/^[0-9a-f]{20}$/);
    expect(pl.restore).toBeUndefined();
    expect((await get(KAT, `/api/photos/${p}/edits`)).bake).toBe("baking");
    expect(await text(await req(KAT, `/img/thumb/${p}`))).toBe("plain-thumb"); // until the copies land
    const { res } = await homelab();
    expect(res).toEqual({ ok: true, applied: true });
    expect(await photoRow(p)).toMatchObject({ edit_key: pl.key, edit_want: pl.key });
    expect((await photoRow(p)).copies_v).toBeGreaterThan(v0);
    expect(await text(await req(KAT, `/img/thumb/${p}`))).toBe("edited-thumb");
    expect(await text(await req(SAL, `/img/web/${p}`))).toBe("edited-web");
    expect(await text(await req(SAL, `/img/web/${p}?base=1`))).toBe("plain-web");
    expect(await E.BUCKET.get(`originals/${p}.jpg`).then((o: any) => o.text())).toBe("orig");
    const g = await get(KAT, `/api/photos/${p}/edits`);
    expect(g).toMatchObject({ bake: "ready", edited: true });
    // the download is the edited full-size copy with the photo's details, past the egress check
    const dl = await req(SAL, `/img/edit/${p}/full`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new TextDecoder().decode(await dl.arrayBuffer())).toContain("http://ns.adobe.com/xap/1.0/"); // XMP embedded (#8)
  });

  it("reverting shows earlier copies at once, or the plain ones; a replaced edit's late copies are refused", async () => {
    const p = await mkPhoto();
    const a = (await (await edit(KAT, p, { adjust: { warmth: -20 } })).json()) as any;
    const first = await homelab("first");
    await edit(KAT, p, { adjust: { warmth: 40 } });
    const second = JSON.parse((await E.DB.prepare("SELECT payload FROM jobs WHERE status = 'queued'").first()).payload);
    expect(await text(await req(KAT, `/img/thumb/${p}`))).toBe("plain-thumb");
    expect(((await (await revert(KAT, p, a.id)).json()) as any).bake).toBe("ready"); // same params: the copies are already there
    expect((await photoRow(p)).edit_key).toBe(first.job.payload.key);
    expect(await text(await req(KAT, `/img/thumb/${p}`))).toBe("first-thumb");
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'").first("n")).toBe(0); // the second's job was dropped
    expect((await agentPut(`/agent/edits/${p}/${second.key}/web`, "late", "image/webp")).status).toBe(409);
    await revert(KAT, p, null);
    expect(await photoRow(p)).toMatchObject({ edit_key: null, edit_want: null });
    expect(await text(await req(KAT, `/img/thumb/${p}`))).toBe("plain-thumb");
  });

  it("an edit on a restored photo is made with the kept restoration, and made again when another is kept", async () => {
    const p = await mkPhoto();
    const rid = newId();
    await E.DB.prepare("INSERT INTO restorations (id, photo_id, request, status, job_id, created_by, created_at, updated_at) VALUES (?, ?, ?, 'kept', 'J', ?, 0, 0)")
      .bind(rid, p, JSON.stringify({ fixes: ["dust"], base: "enhanced" }), ADMIN).run();
    await E.DB.prepare("UPDATE photos SET restoration_id = ? WHERE id = ?").bind(rid, p).run();
    await edit(KAT, p, { adjust: { warmth: -20 } });
    const pl = JSON.parse((await E.DB.prepare("SELECT payload FROM jobs").first()).payload);
    expect(pl.restore).toEqual({ fixes: ["dust"], base: "enhanced" });
    await homelab();
    // undo the restoration: the edited copies came from it, so the plain ones show and the photo view asks for new ones
    await E.BUCKET.put(`plain/web/${p}.webp`, "pw");
    await E.BUCKET.put(`plain/thumb/${p}.webp`, "pt");
    expect((await req(ADMIN, `/api/photos/${p}/restore/undo`, {})).status).toBe(200);
    expect(await photoRow(p)).toMatchObject({ edit_key: null, edit_want: null });
    expect((await get(SAL, `/api/photos/${p}/edits`)).bake).toBeNull(); // Sal can't edit it: no job from Sal's look
    expect((await get(KAT, `/api/photos/${p}/edits`)).bake).toBe("baking");
    const again = JSON.parse((await E.DB.prepare("SELECT payload FROM jobs WHERE status = 'queued'").first()).payload);
    expect(again.key).not.toBe(pl.key);
    expect(again.restore).toBeUndefined();
  });
});

describe("the base is made like the gallery copy", () => {
  it("the job says how the gallery copy was made, and a change to that makes new copies", async () => {
    const p = await mkPhoto();
    await E.DB.prepare("UPDATE photos SET media = 'digital' WHERE id = ?").bind(p).run();
    await edit(KAT, p, { adjust: { warmth: -20 } });
    const pl = JSON.parse((await E.DB.prepare("SELECT payload FROM jobs").first()).payload);
    expect(pl).toMatchObject({ media: "digital", scanner: false });
    expect(pl.quad).toBeUndefined();
    await homelab();
    expect((await get(KAT, `/api/photos/${p}/edits`)).bake).toBe("ready");
    // the batch is redone as negatives (recopy): the edited copies came from the other kind
    await E.DB.prepare("UPDATE photos SET media = 'negative' WHERE id = ?").bind(p).run();
    expect((await get(KAT, `/api/photos/${p}/edits`)).bake).toBe("baking");
    const again = JSON.parse((await E.DB.prepare("SELECT payload FROM jobs WHERE status = 'queued'").first()).payload);
    expect(again.media).toBe("negative");
    expect(again.key).not.toBe(pl.key);
  });
});

describe("jobs", () => {
  it("only someone who may edit makes a photo queue a job", async () => {
    const p = await mkPhoto();
    await edit(ADMIN, p, { adjust: { warmth: -20 } });
    await E.DB.prepare("DELETE FROM jobs").run();
    await E.DB.prepare("UPDATE photos SET edit_want = NULL").run();
    expect((await get(SAL, `/api/photos/${p}/edits`)).bake).toBeNull(); // Sal is not in the photo
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs").first("n")).toBe(0);
    expect((await get(KAT, `/api/photos/${p}/edits`)).bake).toBe("baking");
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs").first("n")).toBe(1);
  });

  it("a job the homelab dropped because a newer edit replaced it does not hold that version back", async () => {
    const p = await mkPhoto();
    const a = (await (await edit(KAT, p, { adjust: { warmth: -20 } })).json()) as any;
    const job = ((await (await agentPost("/agent/jobs/next", { kinds: ["edit"] })).json()) as any).job;
    await edit(KAT, p, { adjust: { warmth: 30 } });
    await agentPost(`/agent/jobs/${job.id}/fail`, { claim_token: job.claim_token, error: "a newer edit replaced it", retry: false }); // edit.py REPLACED
    expect(((await (await revert(KAT, p, a.id)).json()) as any).bake).toBe("baking");
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued' AND json_extract(payload, '$.key') = ?").bind(job.payload.key).first("n")).toBe(1);
  });

  it("refuses an upload over 40 MB", async () => {
    const p = await mkPhoto();
    await edit(KAT, p, { adjust: { warmth: -20 } });
    const { key: k } = JSON.parse((await E.DB.prepare("SELECT payload FROM jobs").first()).payload);
    const r = await call(`/agent/edits/${p}/${k}/web`, { method: "PUT", headers: { ...(await agent()), "Content-Type": "image/webp", "Content-Length": String(41 * 1024 * 1024) }, body: "x" });
    expect(r.status).toBe(413);
  });
});

describe("egress", () => {
  it('"never" blocks the edited download and the edited copy on a share link, like the plain ones', async () => {
    const p = await mkPhoto();
    await edit(KAT, p, { adjust: { warmth: -20 } });
    await homelab();
    const album = ((await (await req(ADMIN, "/api/albums", { title: "A", photo_ids: [p] })).json()) as any).album;
    const share = (await (await req(ADMIN, "/api/shares", { target_type: "album", target_id: album.id, allow_download: true })).json()) as any;
    const path = new URL(share.url).pathname;
    expect(await text(await call(`${path}/img/web/${p}`))).toBe("edited-web");
    const nora = await person("Nora");
    await call(`/api/people/${nora}`, { method: "PATCH", headers: { ...(await as(ADMIN)), "Content-Type": "application/json" }, body: JSON.stringify({ egress_pref: "never" }) });
    await tag(p, nora);
    const dl = await req(KAT, `/img/edit/${p}/full`);
    expect(dl.status).toBe(403);
    expect(((await dl.json()) as any).state).toBe("blocked");
    expect((await call(`${path}/img/web/${p}`)).status).toBe(404);
    expect((await call(`${path}/img/thumb/${p}`)).status).toBe(404);
    expect((await req(KAT, `/img/export/${p}`)).status).toBe(403);
  });
});

describe("Auto-adjust", () => {
  it("moves a magenta cast's channel means toward neutral, by slider values only", () => {
    const W = 120, H = 90, px = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, v = 0.6 + 0.4 * (y / H);
      const c = x < 50 ? [225, 220, 215] : x < 90 ? [190, 150, 125] : [70, 80, 75]; // wall, face, shadow
      px[i] = c[0] * v * 1.12; px[i + 1] = c[1] * v * 0.75; px[i + 2] = c[2] * v * 1.02; px[i + 3] = 255; // pink everywhere
    }
    const a = autoAdjust(px);
    expect(a.tint).toBeLessThan(0); // toward green
    expect(Object.values(a).every((v) => Number.isInteger(v) && Math.abs(v!) <= 100)).toBe(true);
    const out = new Uint8ClampedArray(px.length);
    adjustPixels(px, out, a);
    const spread = (d: Uint8ClampedArray) => {
      const s = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) s[c] += d[i + c];
      return Math.max(...s) / (d.length / 4) - Math.min(...s) / (d.length / 4);
    };
    expect(spread(out)).toBeLessThan(spread(px) / 3);
    const gray = new Uint8ClampedArray(W * H * 4).map((_, i) => (i % 4 === 3 ? 255 : 40 + ((i >> 2) % 170)));
    const g = autoAdjust(gray);
    expect(Math.abs(g.warmth ?? 0)).toBeLessThanOrEqual(2);
    expect(Math.abs(g.tint ?? 0)).toBeLessThanOrEqual(2); // a neutral picture keeps its color
  });
});
