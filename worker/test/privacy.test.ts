// Lane G: hide-in-vault (#17), sensitive flag (#20), admin page (#29), email notifications (#18), backup endpoints (#19).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { materializeStatements } from "../src/enrich";
import { localTime, runNotifications, type Sender } from "../src/notify";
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

const ADMIN = "neil@example.com", MOM = "mom@example.com", KID = "kid@example.com";

beforeEach(async () => {
  await E.DB.exec("DELETE FROM faces; DELETE FROM album_photos; DELETE FROM albums; DELETE FROM shares; DELETE FROM egress_overrides; DELETE FROM egress_requests; DELETE FROM audit_log; DELETE FROM share_hits; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM assertions; DELETE FROM notify_prefs; DELETE FROM notify_outbox; DELETE FROM jobs;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'admin', 0), (?, 'member', 0), (?, 'member', 0)").bind(ADMIN, MOM, KID).run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const as = async (email: string) => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const agent = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key" });
const req = async (email: string, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
  call(path, { method, headers: { ...(await as(email)), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const get = async (email: string, path: string) => (await (await req(email, path)).json()) as any;

const ORIG = new TextEncoder().encode("original");
/** A ready photo straight in D1 and R2 (thumb, web, original). */
async function mkPhoto(extra: { back_of?: string } = {}) {
  const id = newId();
  const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)))].map((x) => x.toString(16).padStart(2, "0")).join("");
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, source_name, created_at, ready_at, batch_id, seq, back_of)
     VALUES (?, ?, 'ready', 'png', ?, 10, 10, 'a.png', 0, ?, 'unsorted', (SELECT COALESCE(MAX(seq), 0) + 1 FROM photos WHERE batch_id = 'unsorted'), ?)`,
  ).bind(id, hex, ORIG.length, Date.now(), extra.back_of ?? null).run();
  for (const k of ["thumb", "web"]) await E.BUCKET.put(`${k}/${id}.webp`, "img");
  await E.BUCKET.put(`originals/${id}.png`, ORIG);
  return id;
}
async function mkPerson(name: string, linkedEmail?: string) {
  const id = newId();
  await E.DB.prepare("INSERT INTO people (id, display_name, created_at, updated_at, created_by) VALUES (?, ?, 0, 0, ?)").bind(id, name, ADMIN).run();
  if (linkedEmail) await E.DB.prepare("UPDATE users SET person_id = ? WHERE email = ?").bind(id, linkedEmail).run();
  return id;
}
const tag = (photoId: string, personId: string, status = "confirmed", confirmedBy: string | null = null) => E.DB.prepare(
  "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, confirmed_by, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, ?, 0, ?)",
).bind(newId(), photoId, status, personId, confirmedBy, Date.now()).run();
const galleryIds = async (email: string) => ((await get(email, "/api/photos")).photos as any[]).map((p) => p.id);
async function share(photoIds: string[]) {
  const album = ((await (await req(ADMIN, "/api/albums", { title: "A", photo_ids: photoIds })).json()) as any).album;
  const out = (await (await req(ADMIN, "/api/shares", { target_type: "album", target_id: album.id, allow_download: true })).json()) as any;
  return { album, path: new URL(out.url).pathname };
}
const shownOn = async (path: string) => [...(await (await call(path)).text()).matchAll(/\/img\/thumb\/([0-9A-Z]{26})/g)].map((m) => m[1]);

describe("hide in vault (#17)", () => {
  it("only someone who decides for a tagged person, or an admin, can hide; then it is gone from lists for everyone", async () => {
    const [p, q] = [await mkPhoto(), await mkPhoto()];
    const mom = await mkPerson("Mom", MOM);
    await tag(p, mom);
    expect((await req(KID, `/api/photos/${p}/hide`, {})).status).toBe(403);
    const r = (await (await req(MOM, `/api/photos/${p}/hide`, {})).json()) as any;
    expect(r.privacy).toMatchObject({ hidden: true, hidden_by: MOM, can_unhide: true });
    for (const who of [ADMIN, MOM, KID]) expect(await galleryIds(who)).toEqual([q]);
    expect((await get(KID, "/api/search?q=a&unnamed=0")).photos.map((x: any) => x.id)).not.toContain(p);
    const album = ((await (await req(ADMIN, "/api/albums", { title: "A", photo_ids: [q] })).json()) as any).album;
    expect((await req(ADMIN, `/api/albums/${album.id}/photos`, { photo_ids: [p] })).status).toBe(400);
    const person = await get(KID, `/api/people/${mom}`);
    expect(JSON.stringify(person)).not.toContain(p);
    const batch = (await get(KID, "/api/albums")).albums.find((a: any) => a.id === "batch:unsorted");
    expect(batch.photo_count).toBe(1);
  });

  it("only the one who hid it and admins can open it; others get not found on every per-photo route and image", async () => {
    const p = await mkPhoto();
    await req(ADMIN, `/api/photos/${p}/hide`, {});
    for (const path of [`/api/photos/${p}`, `/api/photos/${p}/egress`, `/img/thumb/${p}`, `/img/web/${p}`])
      expect((await req(KID, path)).status).toBe(404);
    expect((await req(KID, `/api/photos/${p}/unhide`, {})).status).toBe(404);
    expect((await req(ADMIN, `/img/thumb/${p}`)).status).toBe(200);
    expect((await get(ADMIN, `/api/photos/${p}`)).privacy.hidden).toBe(true);
    expect((await get(ADMIN, "/api/hidden")).photos.map((x: any) => x.id)).toEqual([p]);
    expect((await get(KID, "/api/hidden")).photos).toEqual([]);
  });

  it("a back follows its hidden front", async () => {
    const front = await mkPhoto();
    const back = await mkPhoto({ back_of: front });
    await req(ADMIN, `/api/photos/${front}/hide`, {});
    expect((await req(KID, `/img/thumb/${back}`)).status).toBe(404);
  });

  it("only the one who hid it or an admin can unhide", async () => {
    const p = await mkPhoto();
    const mom = await mkPerson("Mom", MOM);
    await tag(p, mom);
    await E.DB.prepare("UPDATE people SET steward_email = ? WHERE id = ?").bind(KID, mom).run();
    await req(MOM, `/api/photos/${p}/hide`, {});
    expect((await req(KID, `/api/photos/${p}/unhide`, {})).status).toBe(404);
    expect(((await (await req(ADMIN, `/api/photos/${p}/unhide`, {})).json()) as any).privacy.hidden).toBe(false);
    expect(await galleryIds(KID)).toEqual([p]);
  });

  it("is blocked from every egress path, even for the one who hid it and with everyone allowing", async () => {
    const [p, q] = [await mkPhoto(), await mkPhoto()];
    const { path } = await share([p, q]);
    expect(await shownOn(path)).toEqual([p, q]);
    await req(ADMIN, `/api/photos/${p}/hide`, {});
    expect(await shownOn(path)).toEqual([q]);
    expect((await call(`${path}/img/web/${p}`)).status).toBe(404);
    expect((await call(`${path}/img/original/${p}`)).status).toBe(404);
    expect((await req(ADMIN, `/img/original/${p}`)).status).toBe(403);
    expect((await req(ADMIN, `/img/original/${p}?view=1`)).status).toBe(403);
    expect((await req(ADMIN, "/api/shares", { target_type: "photo", target_id: p })).status).toBe(400);
  });
});

describe("hidden: backs and ids in a request body", () => {
  it("the back of a hidden front is hidden too: batch list and count, changes, home", async () => {
    const front = await mkPhoto(), other = await mkPhoto();
    const back = await mkPhoto({ back_of: front });
    await E.DB.prepare(
      "INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, pending, created_at) VALUES ('photo', ?, 'caption', '\"x\"', 'claude', 0.9, '[]', 'proposed', 0, 1, 0)",
    ).bind(back).run();
    expect((await get(KID, "/api/batches/unsorted/photos")).photos.map((x: any) => x.id).sort()).toEqual([front, other, back].sort());
    await req(ADMIN, `/api/photos/${front}/hide`, {});
    expect((await get(KID, "/api/batches/unsorted/photos")).photos.map((x: any) => x.id)).toEqual([other]);
    expect((await get(KID, "/api/batches")).batches.find((b: any) => b.id === "unsorted").photo_count).toBe(1);
    expect((await get(KID, "/api/changes")).changes).toEqual([]);
    const home = await get(KID, "/api/home");
    expect([home.added, home.recent.map((x: any) => x.id)]).toEqual([1, [other]]);
  });

  it("photos with new info: the count leaves out hidden and sensitive photos, matching what Look again queues", async () => {
    const [a, b, h] = [await mkPhoto(), await mkPhoto(), await mkPhoto()];
    await E.DB.prepare("UPDATE photos SET enrich_stale = 1 WHERE id IN (?, ?, ?)").bind(a, b, h).run();
    await req(ADMIN, `/api/photos/${h}/hide`, {});
    await req(KID, `/api/photos/${b}/sensitive`, {});
    expect((await get(KID, "/api/changes")).stale).toBe(1);
    expect((await req(KID, "/api/enrich", { stale: true }).then((r) => r.json()) as any).queued).toBe(1);
  });

  it("a hidden id in a request body behaves exactly like an unknown id", async () => {
    const [p, q] = [await mkPhoto(), await mkPhoto()];
    await req(ADMIN, `/api/photos/${p}/hide`, {});
    const nope = newId();
    const bulk = async (id: string) => (await (await req(KID, "/api/photos/bulk", { photo_ids: [id, q], description: "Beach" })).json()) as any;
    await bulk(nope); // q now has the value, so the next two calls see the same state
    const hidden = await bulk(p);
    expect(hidden).toEqual(await bulk(nope));
    expect(hidden.missing).toBe(1);
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM assertions WHERE subject_id = ?").bind(p).first()).toEqual({ n: 0 });
    expect(await (await req(KID, "/api/enrich", { photo_ids: [p] })).json()).toEqual({ queued: 0 });
    const move = async (id: string) => { const r = await req(KID, "/api/batches/unsorted/photos", { photo_ids: [id] }); return [r.status, await r.json()]; };
    expect(await move(p)).toEqual(await move(nope));
    const back = async (id: string) => { const r = await req(KID, `/api/photos/${q}`, { back_of: id }, "PATCH"); return [r.status, await r.json()]; };
    expect(await back(p)).toEqual(await back(nope));
    expect((await req(ADMIN, `/api/photos/${q}`, { back_of: p }, "PATCH")).status).toBe(200); // admins still can
  });

  it("can't be hidden by someone who tagged themselves in it", async () => {
    const p = await mkPhoto();
    const kid = await mkPerson("Kid", KID);
    await tag(p, kid, "confirmed", KID);
    expect((await req(KID, `/api/photos/${p}/hide`, {})).status).toBe(403);
    await tag(p, kid, "suggested");
    expect((await req(KID, `/api/photos/${p}/hide`, {})).status).toBe(403);
    await tag(p, kid, "confirmed", MOM);
    expect((await req(KID, `/api/photos/${p}/hide`, {})).status).toBe(200);
  });
});

describe("the AI does not read hidden or sensitive photos", () => {
  const ready = (id: string) => E.DB.prepare("UPDATE photos SET enrich_status = 'queued' WHERE id = ?").bind(id).run();
  const statusOf = async (id: string) => (await E.DB.prepare("SELECT enrich_status FROM photos WHERE id = ?").bind(id).first()).enrich_status;

  it("flagging takes it out of the queue; no job includes it; clearing puts a never-read photo back", async () => {
    const [p, q] = [await mkPhoto(), await mkPhoto()];
    await ready(p); await ready(q);
    await req(KID, `/api/photos/${p}/sensitive`, {});
    expect(await statusOf(p)).toBeNull();
    await ready(p); // queued again some other way: still never handed out
    await E.DB.batch(materializeStatements(E.DB, Date.now() + 10 * 60_000));
    const jobs = (await E.DB.prepare("SELECT payload FROM jobs WHERE kind = 'enrich'").all()).results.map((j: any) => JSON.parse(j.payload).photo_ids);
    expect(jobs).toEqual([[q]]);
    await E.DB.prepare("UPDATE photos SET enrich_status = NULL WHERE id = ?").bind(p).run();
    await req(ADMIN, `/api/photos/${p}/sensitive`, undefined, "DELETE");
    expect(await statusOf(p)).toBe("queued");
  });

  it("the enrich context leaves flagged photos out, as chunk photos and as neighbours", async () => {
    const [a, b, c] = [await mkPhoto(), await mkPhoto(), await mkPhoto()];
    await req(ADMIN, `/api/photos/${b}/hide`, {});
    await req(KID, `/api/photos/${c}/sensitive`, {});
    const ctx = (await (await call(`/agent/enrich/context?ids=${a},${b}`, { headers: await agent() })).json()) as any;
    expect(ctx.photos.map((x: any) => x.id)).toEqual([a]);
    expect(ctx.neighbours.map((x: any) => x.id)).toEqual([]);
  });

  it("a note on a flagged photo is saved but not read", async () => {
    const p = await mkPhoto();
    await req(KID, `/api/photos/${p}/sensitive`, {});
    await req(KID, `/api/photos/${p}`, { note: "Bath time, 1985" }, "PATCH");
    expect(await E.DB.prepare("SELECT note, note_status FROM photos WHERE id = ?").bind(p).first()).toEqual({ note: "Bath time, 1985", note_status: null });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'parse_priors'").first()).n).toBe(0);
  });
});

describe("sensitive flag (#20)", () => {
  it("any member flags it; it stays listed, marked sensitive; only an admin clears it", async () => {
    const p = await mkPhoto();
    const r = (await (await req(KID, `/api/photos/${p}/sensitive`, {})).json()) as any;
    expect(r.privacy).toMatchObject({ sensitive: true, sensitive_by: null, can_clear_sensitive: false });
    expect((await get(MOM, "/api/photos")).photos[0]).toMatchObject({ id: p, sensitive: true });
    expect((await req(KID, `/api/photos/${p}/sensitive`, undefined, "DELETE")).status).toBe(403);
    expect((await get(ADMIN, `/api/photos/${p}`)).privacy).toMatchObject({ sensitive_by: KID, can_clear_sensitive: true });
    expect(((await (await req(ADMIN, `/api/photos/${p}/sensitive`, undefined, "DELETE")).json()) as any).privacy.sensitive).toBe(false);
    expect((await get(MOM, "/api/photos")).photos[0].sensitive).toBe(false);
  });

  it("is left out of share links and blocked from downloads until an admin clears it", async () => {
    const [p, q] = [await mkPhoto(), await mkPhoto()];
    const { path } = await share([p, q]);
    await req(KID, `/api/photos/${p}/sensitive`, {});
    expect(await shownOn(path)).toEqual([q]);
    expect((await call(`${path}/img/thumb/${p}`)).status).toBe(404);
    expect((await req(ADMIN, `/img/original/${p}`)).status).toBe(403);
    expect((await req(ADMIN, `/img/original/${p}?view=1`)).status).toBe(403);
    expect((await req(KID, `/img/thumb/${p}`)).status).toBe(200); // in-app thumbs still load (blurred by the app)
    expect((await get(ADMIN, `/api/photos/${p}/egress`)).state).toBe("blocked"); // people allow; the flag blocks
    await req(ADMIN, `/api/photos/${p}/sensitive`, undefined, "DELETE");
    expect(await shownOn(path)).toEqual([p, q]);
    expect((await req(ADMIN, `/img/original/${p}`)).status).toBe(200);
  });

  it("creates no sharing requests while flagged", async () => {
    const p = await mkPhoto();
    await tag(p, await mkPerson("Mom", MOM)); // linked, so 'ask' by default
    await req(KID, `/api/photos/${p}/sensitive`, {});
    await share([p]);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM egress_requests").first()).n).toBe(0);
  });
});

describe("admin page (#29)", () => {
  it("is admins only", async () => {
    expect((await req(KID, "/api/admin/users")).status).toBe(403);
    expect((await req(KID, "/api/admin/users", { email: "x@example.com", role: "admin" })).status).toBe(403);
    expect((await req(KID, `/api/admin/users/${encodeURIComponent(MOM)}`, undefined, "DELETE")).status).toBe(403);
  });

  it("adds a user with a person link, refuses duplicates and double links", async () => {
    const gran = await mkPerson("Gran");
    const r = (await (await req(ADMIN, "/api/admin/users", { email: " Gran@Example.com ", role: "member", person_id: gran })).json()) as any;
    expect(r.user).toMatchObject({ email: "gran@example.com", role: "member", person_id: gran, person_name: "Gran" });
    expect((await req(ADMIN, "/api/admin/users", { email: "gran@example.com", role: "member" })).status).toBe(409);
    expect((await req(ADMIN, "/api/admin/users", { email: "z@example.com", role: "member", person_id: gran })).status).toBe(409);
    expect((await req(ADMIN, "/api/admin/users", { email: "nope", role: "member" })).status).toBe(400);
    expect((await call("/api/me", { headers: await as("gran@example.com") })).status).toBe(200);
  });

  it("keeps at least one admin and won't remove yourself", async () => {
    expect((await req(ADMIN, `/api/admin/users/${encodeURIComponent(ADMIN)}`, { role: "member" }, "PATCH")).status).toBe(409);
    expect((await req(ADMIN, `/api/admin/users/${encodeURIComponent(ADMIN)}`, undefined, "DELETE")).status).toBe(400);
    expect(((await (await req(ADMIN, `/api/admin/users/${encodeURIComponent(MOM)}`, { role: "admin" }, "PATCH")).json()) as any).user.role).toBe("admin");
  });

  it("two admins demoting or removing each other at once leave one admin", async () => {
    await E.DB.prepare("UPDATE users SET role = 'admin' WHERE email = ?").bind(MOM).run();
    const admins = async () => (await E.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").first()).n;
    const demote = await Promise.all([
      req(ADMIN, `/api/admin/users/${encodeURIComponent(MOM)}`, { role: "member" }, "PATCH"),
      req(MOM, `/api/admin/users/${encodeURIComponent(ADMIN)}`, { role: "member" }, "PATCH"),
    ]);
    expect(demote.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await admins()).toBe(1);
    await E.DB.prepare("UPDATE users SET role = 'admin' WHERE email IN (?, ?)").bind(MOM, ADMIN).run();
    const remove = await Promise.all([
      req(ADMIN, `/api/admin/users/${encodeURIComponent(MOM)}`, undefined, "DELETE"),
      req(MOM, `/api/admin/users/${encodeURIComponent(ADMIN)}`, undefined, "DELETE"),
    ]);
    expect(remove.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await admins()).toBe(1);
  });

  it("removing a user keeps what they added and ends their access", async () => {
    const p = await mkPhoto();
    const album = ((await (await req(MOM, "/api/albums", { title: "Mom's", photo_ids: [p] })).json()) as any).album;
    expect((await req(ADMIN, `/api/admin/users/${encodeURIComponent(MOM)}`, undefined, "DELETE")).status).toBe(200);
    expect((await req(MOM, "/api/photos")).status).toBe(403);
    expect(await E.DB.prepare("SELECT created_by FROM albums WHERE id = ?").bind(album.id).first()).toEqual({ created_by: MOM });
    expect((await get(ADMIN, "/api/admin/users")).users.map((u: any) => u.email)).toEqual([KID, ADMIN]);
  });
});

describe("email notifications (#18)", () => {
  const captured: { to: string; subject: string }[] = [];
  // the digest goes out between 8 am and 9 pm in the user's time zone (NOTIFY_TZ here): the next noon there
  let DAYTIME = Date.now() - (Date.now() % 3_600_000);
  while (localTime(DAYTIME, "America/Chicago").hour !== 12) DAYTIME += 3_600_000;
  const fake: Sender = { name: "fake", async send(m) { captured.push(m); } };

  it("saves choices per user, with defaults", async () => {
    expect(await get(KID, "/api/notify")).toEqual({ sending: false, prefs: {
      share_request: false, question: false, family_week: false, // every email is opt-in
      activity_reaction: true, activity_comment: true, activity_edit: true, activity_face_confirmed: true, // Activity page and bell (0036)
      email_reaction: false, email_comment: false, email_edit: false, email_new_photo_of_me: false, email_join_request: false, email_mention: false, // opt-in (0039)
      activity_mention: true,
      push_reaction: true, push_comment: true, push_edit: false, push_new_photo_of_me: true, push_mention: true, // on once a device subscribes (edits off)
    } });
    expect((await req(KID, "/api/notify", { bogus: true }, "PUT")).status).toBe(400);
    expect((await (await req(KID, "/api/notify", { share_request: true }, "PUT")).json() as any).prefs.share_request).toBe(true);
    expect((await get(MOM, "/api/notify")).prefs.share_request).toBe(false);
    // a choice saved before the defaults changed still stands
    await E.DB.prepare("INSERT INTO notify_prefs (email, kind, enabled) VALUES (?, 'question', 1)").bind(MOM).run();
    expect((await get(MOM, "/api/notify")).prefs.question).toBe(true);
  });

  it("queues one digest per user with something new and sends it once", async () => {
    captured.length = 0;
    const p = await mkPhoto();
    const mom = await mkPerson("Mom", MOM);
    await tag(p, mom);
    await req(KID, "/api/shares", { target_type: "photo", target_id: p }); // asks Mom
    expect((await get(MOM, "/api/notify/preview")).subject).toBeNull(); // opt-in
    await req(MOM, "/api/notify", { share_request: true }, "PUT");
    expect((await get(MOM, "/api/notify/preview")).subject).toBe("Recollect: 1 new thing for you");
    expect((await get(KID, "/api/notify/preview")).subject).toBeNull();
    await runNotifications(E, DAYTIME, fake);
    expect(captured.map((m) => m.to)).toEqual([MOM]);
    await runNotifications(E, DAYTIME + 1, fake);
    expect(captured.length).toBe(1);
    expect(await E.DB.prepare("SELECT sent_via FROM notify_outbox").all().then((r: any) => r.results)).toEqual([{ sent_via: "fake" }]);
  });

  it("the default sender only logs", async () => {
    const p = await mkPhoto();
    await tag(p, await mkPerson("Mom", MOM));
    await req(MOM, "/api/notify", { share_request: true }, "PUT");
    await req(KID, "/api/shares", { target_type: "photo", target_id: p });
    await runNotifications(E, DAYTIME);
    expect(await E.DB.prepare("SELECT email, sent_via FROM notify_outbox").all().then((r: any) => r.results)).toEqual([{ email: MOM, sent_via: "log" }]);
  });
});

describe("backup endpoints (#19)", () => {
  it("need the agent", async () => {
    expect((await req(ADMIN, "/agent/backup/photos")).status).toBe(401);
  });

  it("page through every photo (hidden too) and stream originals", async () => {
    const ids = [await mkPhoto(), await mkPhoto(), await mkPhoto()].sort();
    await req(ADMIN, `/api/photos/${ids[0]}/hide`, {});
    const h = await agent();
    const a = (await (await call("/agent/backup/photos?limit=2", { headers: h })).json()) as any;
    expect(a.photos.map((p: any) => p.id)).toEqual(ids.slice(0, 2));
    const b = (await (await call(`/agent/backup/photos?limit=2&after=${a.next}`, { headers: h })).json()) as any;
    expect(b).toMatchObject({ photos: [{ id: ids[2], ext: "png" }], next: null });
    const o = await call(`/agent/backup/original/${ids[0]}`, { headers: h });
    expect(new Uint8Array(await o.arrayBuffer())).toEqual(ORIG);
  });

  it("export the schema and every table's rows by rowid", async () => {
    const h = await agent();
    const schema = ((await (await call("/agent/backup/schema", { headers: h })).json()) as any).schema;
    expect(schema.some((s: any) => s.type === "table" && s.name === "photos")).toBe(true);
    expect(schema.some((s: any) => s.name.startsWith("_cf_") || s.name.startsWith("sqlite_"))).toBe(false);
    const r = (await (await call("/agent/backup/rows?table=users&limit=2", { headers: h })).json()) as any;
    expect(r.columns.slice(0, 2)).toEqual(["rowid_", "id"]);
    expect(r.rows.length).toBe(2);
    const r2 = (await (await call(`/agent/backup/rows?table=users&limit=2&after=${r.next}`, { headers: h })).json()) as any;
    expect(r2.rows.length).toBe(1);
    expect(r2.next).toBeNull();
    expect((await call("/agent/backup/rows?table=users;drop", { headers: h })).status).toBe(400);
    expect((await call("/agent/backup/rows?table=nope", { headers: h })).status).toBe(400);
  });
});
