// Automation lane: overnight re-checks (#39), look-alike photos (#12), plain-language search (#15), memories (#31).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { nightOf, PER_NIGHT } from "../src/backfill";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
const NIGHT = Object.create(E, { BACKFILL_HOURS_UTC: { value: "0-24" } }); // always inside the window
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
  await E.DB.exec("DELETE FROM backfill_runs; DELETE FROM backfill_photos; DELETE FROM auto_fixes; DELETE FROM scene_pairs; DELETE FROM scene_dismissed; DELETE FROM memory_dismissed; DELETE FROM album_photos; DELETE FROM albums; DELETE FROM faces; DELETE FROM people; DELETE FROM photos; DELETE FROM assertions; DELETE FROM jobs; DELETE FROM places; DELETE FROM events; DELETE FROM users; DELETE FROM batches WHERE id != 'unsorted';");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('neil@example.com', 'admin', 0), ('kat@example.com', 'member', 0)").run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}, e = E) => app.fetch(new Request(`https://x.test${path}`, init), e);
const asUser = async (email = "neil@example.com") => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const asAgent = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key" });
const send = async (method: string, path: string, body: unknown, h: Record<string, string>, e = E) =>
  call(path, { method, headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify(body) }, e);
const get = async (path: string, agent = false) => (await call(path, { headers: agent ? await asAgent() : await asUser() })).json() as Promise<any>;
const post = async (path: string, body: unknown, email?: string) => send("POST", path, body, await asUser(email));
async function claim(kinds: string[], e = E) {
  return ((await (await send("POST", "/agent/jobs/next", { kinds }, await asAgent(), e)).json()) as any).job as { id: string; claim_token: string; payload: any } | null;
}
const result = async (j: { id: string; claim_token: string }, res: unknown) =>
  send("POST", `/agent/jobs/${j.id}/result`, { claim_token: j.claim_token, result: res }, await asAgent());

async function mkBatch(title: string) {
  const id = newId();
  await E.DB.prepare("INSERT INTO batches (id, title, created_by, created_at, updated_at) VALUES (?, ?, 'neil@example.com', 0, 0)").bind(id, title).run();
  return id;
}
/** A ready front photo, already enriched long ago unless said otherwise. */
async function mkPhoto(batch = "unsorted", o: { enriched_at?: number; stale?: number; status?: string | null } = {}) {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, enrich_status, enriched_at, enrich_stale)
     VALUES (?1, ?1, 'ready', 'png', 1, 1, 1, 0, 0, ?2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM photos WHERE batch_id = ?2), ?3, ?4, ?5)`,
  ).bind(id, batch, o.status === undefined ? "done" : o.status, o.enriched_at ?? 0, o.stale ?? 0).run();
  return id;
}
async function fact(photo: string, field: string, value: unknown, o: { source?: string; locked?: number; confidence?: number } = {}) {
  await E.DB.prepare(
    `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, pending, created_at)
     VALUES ('photo', ?, ?, ?, ?, ?, '[]', ?, ?, 0, 0)`,
  ).bind(photo, field, JSON.stringify(value), o.source ?? "claude", o.confidence ?? 0.6, o.locked ? "accepted" : "proposed", o.locked ?? 0).run();
}
const shown = async (id: string) => (await get(`/api/photos/${id}`)).shown;
const F = (value: unknown, confidence = 0.9) => ({ value, confidence, evidence: ["seen"] });

/** A night queued these photos (run `run`); claim their enrich job and post a result. */
async function nightResult(ids: string[], fields: (id: string) => Record<string, unknown>, run = "2026-12-23") {
  for (const id of ids) await E.DB.prepare("INSERT OR IGNORE INTO backfill_runs (id, started_at) VALUES (?, ?)").bind(run, Date.now()).run();
  await E.DB.prepare("INSERT INTO backfill_photos (run_id, photo_id, queued_at) SELECT ?, value, ? FROM json_each(?)").bind(run, Date.now(), JSON.stringify(ids)).run();
  await E.DB.prepare("UPDATE photos SET enrich_status = 'queued' WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).run();
  const j = (await claim(["enrich"]))!;
  return result(j, { model: "sonnet", photos: ids.map((id) => ({ id, fields: fields(id) })) });
}

describe("out-of-date photos are re-read after 10 quiet minutes", () => {
  const staleAt = (id: string, at: number) => E.DB.prepare("UPDATE photos SET enrich_stale = 1, enrich_stale_at = ? WHERE id = ?").bind(at, id).run();
  it("waits 10 minutes from the last change, then queues it; hidden photos are never read", async () => {
    const a = await mkPhoto(), h = await mkPhoto();
    await staleAt(a, Date.now() - 60_000);
    expect(await claim(["enrich"])).toBeNull(); // changed a minute ago: still waiting
    await staleAt(a, Date.now() - 11 * 60_000);
    await staleAt(h, Date.now() - 11 * 60_000);
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = 'neil@example.com' WHERE id = ?").bind(h).run();
    expect((await claim(["enrich"]))!.payload.photo_ids).toEqual([a]);
    expect((await E.DB.prepare("SELECT enrich_status, enrich_stale FROM photos WHERE id = ?").bind(a).first())).toEqual({ enrich_status: "running", enrich_stale: 0 });
  });
  it("a new change restarts the wait", async () => {
    const a = await mkPhoto();
    await staleAt(a, Date.now() - 11 * 60_000);
    const { markStale } = await import("../src/shown");
    await markStale(E.DB, "id = ?", a).run();
    expect(await claim(["enrich"])).toBeNull();
  });
  it("queues no more while 40 photos are already queued or running", async () => {
    for (let i = 0; i < 40; i++) await mkPhoto("unsorted", { status: "running" });
    const a = await mkPhoto();
    await staleAt(a, 0);
    await claim(["enrich"]);
    expect((await E.DB.prepare("SELECT enrich_status FROM photos WHERE id = ?").bind(a).first()).enrich_status).toBe("done");
  });
});

describe("overnight re-checks (#39)", () => {
  it("the window is in UTC hours and a night is named by the date it started", () => {
    const at = (iso: string) => Date.parse(iso);
    expect(nightOf("7-12", at("2026-12-23T08:00:00Z"))).toBe("2026-12-23");
    expect(nightOf("7-12", at("2026-12-23T13:00:00Z"))).toBeNull();
    expect(nightOf("22-4", at("2026-12-24T02:00:00Z"))).toBe("2026-12-23");
    expect(nightOf("", at("2026-12-23T08:00:00Z"))).toBeNull();
  });

  it("in the window, a poll queues one batch of old photos, stale first, only while nothing else waits", async () => {
    const x = await mkBatch("X"), y = await mkBatch("Y");
    const xs = [await mkPhoto(x), await mkPhoto(x)];
    const ys = await mkPhoto(y, { stale: 1 });
    await mkPhoto(x, { enriched_at: Date.now() }); // checked recently
    expect(await claim(["enrich"])).toBeNull(); // outside any window (off in tests)
    const busy = await mkPhoto(x, { status: "queued", enriched_at: Date.now() });
    await E.DB.prepare("UPDATE photos SET ready_at = ? WHERE id = ?").bind(Date.now(), busy).run(); // still arriving: not made into a job yet
    expect(await claim(["enrich"], NIGHT)).toBeNull();
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM backfill_photos").first()).n).toBe(0);
    await E.DB.prepare("DELETE FROM photos WHERE id = ?").bind(busy).run();
    expect((await claim(["enrich"], NIGHT))!.payload.photo_ids).toEqual([ys]);
    // that one is running, so the next batch waits for it
    expect(await claim(["enrich"], NIGHT)).toBeNull();
    await E.DB.prepare("UPDATE photos SET enrich_status = 'done' WHERE id = ?").bind(ys).run();
    expect((await claim(["enrich"], NIGHT))!.payload.photo_ids).toEqual(xs);
  });

  it("stops exactly at the night's cap", async () => {
    for (let i = 0; i < 5; i++) await mkPhoto();
    const night = nightOf("0-24", Date.now())!;
    const fill = (n: number) => E.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})
       INSERT INTO backfill_photos (run_id, photo_id, queued_at) SELECT ?, 'x' || i, 0 FROM n`,
    ).bind(night).run();
    await fill(PER_NIGHT - 2);
    expect((await claim(["enrich"], NIGHT))!.payload.photo_ids).toHaveLength(2);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM backfill_photos").first()).n).toBe(PER_NIGHT);
    await E.DB.prepare("UPDATE photos SET enrich_status = 'done'").run();
    expect(await claim(["enrich"], NIGHT)).toBeNull();
  });

  it("a date a person accepted is never half-changed: the pair and its precision wait instead", async () => {
    const a = await mkPhoto();
    await fact(a, "date_earliest", "1975-01-01", { locked: 1 });
    await fact(a, "date_latest", "1975-12-31");
    await nightResult([a], () => ({ date_earliest: F("1960-01-01"), date_latest: F("1965-12-31"), date_precision: F("range") }));
    const d = await get(`/api/photos/${a}`);
    expect(d.auto_fixes).toEqual([]);
    expect(d.shown.date_earliest).toMatchObject({ value: "1975-01-01", locked: true });
    expect(d.shown.date_latest.value).toBe("1975-12-31");
    expect(d.pending.map((p: any) => p.field).sort()).toEqual(["date_latest", "date_precision"]);
  });

  it("applies confident changes with a record, asks about the rest, and never touches locked or existing AI text", async () => {
    const a = await mkPhoto(), b = await mkPhoto();
    await fact(a, "place", { name: "Lake Park", city: null, state: null, country: null });
    await fact(a, "date_earliest", "1980-01-01");
    await fact(a, "date_latest", "1989-12-31");
    await fact(a, "caption", "Mine", { source: "user", locked: 1 });
    await fact(a, "description", "Old words");
    await fact(b, "category", "portrait");
    const thornton = { name: "Thornton house", city: "Springfield", state: null, country: null };
    expect((await nightResult([a, b], (id) => id === a ? {
      place: F(thornton), date_earliest: F("1974-01-01"), date_latest: F("1974-12-31"),
      caption: F("Kids by a lake"), description: F("New words"), event: F("Picnic", 0.5),
    } : { category: F("portrait") })).status).toBe(200);
    const s = await shown(a);
    expect(s.place.value.name).toBe("Thornton house");
    expect([s.date_earliest.value, s.date_latest.value]).toEqual(["1974-01-01", "1974-12-31"]);
    expect(s.caption.value).toBe("Mine");
    expect(s.description.value).toBe("Old words");
    expect(s.event).toBeUndefined();
    const d = await get(`/api/photos/${a}`);
    expect(d.pending.map((p: any) => p.field)).toEqual(["event"]);
    expect(d.auto_fixes.map((f: any) => [f.field, f.old_value]).sort()).toEqual([
      ["date_earliest", "1980-01-01"], ["date_latest", "1989-12-31"], ["place", { name: "Lake Park", city: null, state: null, country: null }],
    ]);
    const sum = await get("/api/backfill");
    expect(sum.last).toMatchObject({ id: "2026-12-23", checked: 2, fixes: 3, reverted: 0, to_check: 1 });
    expect(sum.window).toBeNull();
  });

  it("a change where the batch's context holds the field waits instead", async () => {
    const a = await mkPhoto();
    await fact(a, "place", { name: "Grandma's", city: null, state: null, country: null }, { source: "batch_context", confidence: 1 });
    await nightResult([a], () => ({ place: F({ name: "Thornton house", city: null, state: null, country: null }, 0.95) }));
    const d = await get(`/api/photos/${a}`);
    expect(d.auto_fixes).toEqual([]);
    expect(d.pending.map((p: any) => p.field)).toEqual(["place"]);
  });

  it("undo for a photo puts the old values back, and the same value is not applied again on a later night", async () => {
    const a = await mkPhoto(), b = await mkPhoto();
    for (const p of [a, b]) await fact(p, "occasion", "none");
    await nightResult([a, b], () => ({ occasion: F("Christmas") }));
    expect((await (await post("/api/backfill/revert", { photo_ids: [a] })).json())).toEqual({ reverted: 1 });
    expect((await shown(a)).occasion.value).toBe("none");
    expect((await shown(b)).occasion.value).toBe("Christmas");
    expect((await get(`/api/photos/${a}`)).auto_fixes).toEqual([]);
    await nightResult([a], () => ({ occasion: F("Christmas") }), "2026-12-24");
    expect((await shown(a)).occasion.value).toBe("none");
    expect((await get("/api/backfill/fixes?run=2026-12-24")).fixes).toEqual([]);
    // the whole first night: b too
    expect((await (await post("/api/backfill/revert", { run_id: "2026-12-23" })).json())).toEqual({ reverted: 1 });
    expect((await shown(b)).occasion.value).toBe("none");
  });

  it("an undone value with nothing showing does not come back on a later daytime re-check", async () => {
    const a = await mkPhoto();
    await nightResult([a], () => ({ event: F("Picnic"), date_earliest: F("1974-01-01"), date_latest: F("1974-12-31") }));
    expect((await (await post("/api/backfill/revert", { photo_ids: [a] })).json())).toEqual({ reverted: 3 });
    await E.DB.prepare("UPDATE photos SET enrich_status = 'queued' WHERE id = ?").bind(a).run();
    const j = (await claim(["enrich"]))!;
    await result(j, { model: "sonnet", photos: [{ id: a, fields: { event: F("Picnic"), date_earliest: F("1974-01-01"), date_latest: F("1974-12-31"), setting: F("outdoor") } }] });
    const s = await shown(a);
    expect([s.event, s.date_earliest, s.setting?.value]).toEqual([undefined, undefined, "outdoor"]);
  });

  it("undo leaves a value a person has accepted since", async () => {
    const a = await mkPhoto();
    await nightResult([a], () => ({ setting: F("outdoor") }));
    const s = await shown(a);
    await send("PATCH", `/api/photos/${a}/fields`, { field: "setting", accept: s.setting.assertion_id }, await asUser());
    expect((await (await post("/api/backfill/revert", { all: true })).json())).toEqual({ reverted: 0 });
    expect((await shown(a)).setting).toMatchObject({ value: "outdoor", locked: true });
  });
});

describe("look-alike photos (#12)", () => {
  const place = { name: "Thornton house", city: "Springfield", state: null, country: null };
  async function pairUp(a: string, b: string, score = 0.6) {
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'scenes', 'queued', '{}', 0, 0)").bind(newId()).run();
    const [x, y] = [a, b].sort();
    return result((await claim(["scenes"]))!, { pairs: [{ a: x, b: y, score }] });
  }

  it("a scenes job is queued when there are two batches, then not again within the cooldown", async () => {
    await mkPhoto();
    expect(await claim(["scenes"])).toBeNull();
    await mkPhoto(await mkBatch("B"));
    const j = (await claim(["scenes"]))!;
    expect(j.payload).toEqual({});
    expect((await get("/agent/scenes/photos", true)).photos).toHaveLength(2);
    expect((await result(j, { pairs: [] })).status).toBe(200);
    expect(await claim(["scenes"])).toBeNull();
  });

  it("keeps only pairs across batches and suggests a place for the photo without one", async () => {
    const b1 = await mkBatch("One"), b2 = await mkBatch("Two");
    const a = await mkPhoto(b1), b = await mkPhoto(b2), same = await mkPhoto(b1);
    await fact(a, "place", place, { source: "user", locked: 1 });
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'scenes', 'queued', '{}', 0, 0)").bind(newId()).run();
    const pairs = [[a, b], [a, same]].map(([x, y]) => ({ a: x < y ? x : y, b: x < y ? y : x, score: 0.5 }));
    expect((await result((await claim(["scenes"]))!, { pairs })).status).toBe(200);
    const r = await get("/api/scenes");
    expect(r.suggestions).toHaveLength(1);
    expect(r.suggestions[0]).toMatchObject({ photo: { id: b }, from: { id: a }, field: "place", label: "Thornton house, Springfield", current: null });
    expect((await post("/api/scenes/accept", { photo_id: b, from_id: a, field: "place" })).status).toBe(200);
    expect((await shown(b)).place).toMatchObject({ value: { name: "Thornton house" }, source: "user", locked: true });
    expect((await get("/api/scenes/count")).count).toBe(0);
  });

  it("a run with nothing new keeps the pairs", async () => {
    const a = await mkPhoto(await mkBatch("One")), b = await mkPhoto(await mkBatch("Two"));
    await pairUp(a, b);
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'scenes', 'queued', '{}', 0, 0)").bind(newId()).run();
    expect((await result((await claim(["scenes"]))!, { unchanged: true })).status).toBe(200);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM scene_pairs").first()).n).toBe(1);
  });

  it("never offers to change a value a person set, and No hides the suggestion", async () => {
    const a = await mkPhoto(await mkBatch("One")), b = await mkPhoto(await mkBatch("Two"));
    await fact(a, "event", "Picnic");
    await fact(b, "event", "Reunion", { source: "user", locked: 1 });
    await pairUp(a, b);
    // b's confirmed value is offered to a (whose value is only a guess); a's guess is never offered to b
    const s = (await get("/api/scenes")).suggestions;
    expect(s.map((x: any) => [x.photo.id, x.field, x.label])).toEqual([[a, "event", "Reunion"]]);
    expect((await post("/api/scenes/accept", { photo_id: b, from_id: a, field: "event" })).status).toBe(409);
    expect((await post("/api/scenes/dismiss", { photo_id: a, from_id: b, field: "event" })).status).toBe(200);
    expect((await get("/api/scenes/count")).count).toBe(0);
  });
});

describe("plain-language search (#15)", () => {
  it("kids at the lake in the 70s: filler dropped, decade understood, everyday variants match", async () => {
    const hit = await mkPhoto(), late = await mkPhoto(), dry = await mkPhoto();
    for (const [p, y, tags] of [[hit, "1974", ["children", "lake"]], [late, "1985", ["children", "lake"]], [dry, "1975", ["children", "field"]]] as const) {
      await fact(p, "date_earliest", `${y}-01-01`);
      await fact(p, "date_latest", `${y}-12-31`);
      await fact(p, "tags", tags);
    }
    const r = await get(`/api/search?q=${encodeURIComponent("kids at the lake in the 70s")}`);
    expect(r.understood).toEqual({ decade: 1970, words: ["kids", "lake"] });
    expect(r.photos.map((p: any) => p.id)).toEqual([hit]);
    // with the filter chips too: a decade chip that disagrees finds nothing
    expect((await get(`/api/search?q=${encodeURIComponent("kids at the lake in the 70s")}&decade=1980`)).photos).toEqual([]);
  });

  it("a relation word finds the photos that person is in", async () => {
    const p = await mkPhoto();
    const pid = newId();
    await E.DB.prepare("INSERT INTO people (id, display_name, relation_to_me, created_by, created_at, updated_at) VALUES (?, 'Ruby', 'grandmother', 'x', 0, 0)").bind(pid).run();
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0, 0, 1, 1, 1, 'confirmed', ?, 0, 0)")
      .bind(newId(), p, pid).run();
    expect((await get("/api/search?q=grandma")).photos.map((x: any) => x.id)).toEqual([p]);
    await fact(p, "caption", "Johnson family in the summer season");
    expect((await get("/api/search?q=kids")).photos).toEqual([]); // no "son" inside other words
  });
});

describe("memories (#31)", () => {
  async function runMemories(themes: unknown[]) {
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'memories', 'queued', '{}', 0, 0)").bind(newId()).run();
    return result((await claim(["memories"]))!, { themes });
  }

  it("the homelab gets text only, with names from confirmed faces", async () => {
    const p = await mkPhoto();
    await fact(p, "caption", "Kids on a dock");
    const ruby = newId(), guess = newId();
    await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES (?, 'Ruby', 'x', 0, 0), (?, 'Guess', 'x', 0, 0)").bind(ruby, guess).run();
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0, 0, 1, 1, 1, 'confirmed', ?, 0, 0), (?, ?, 0, 0, 1, 1, 1, 'suggested', ?, 0, 0)")
      .bind(newId(), p, ruby, newId(), p, guess).run();
    const ctx = await get("/agent/memories/context", true);
    expect(ctx.photos).toEqual([expect.objectContaining({ id: p, caption: "Kids on a dock", people: ["Ruby"] })]);
    expect(Object.keys(ctx.photos[0]).sort()).toEqual(["batch", "caption", "date_earliest", "date_latest", "event", "id", "occasion", "people", "place", "scene", "tags"]);
  });

  it("makes read-only memory albums, skips used titles, and an admin's removal is remembered", async () => {
    const ids = await Promise.all(Array.from({ length: 5 }, () => mkPhoto()));
    expect((await runMemories([
      { title: "Summers at the lake", intro: "Warm days.", photo_ids: ids.slice(0, 4) },
      { title: "summers at the  lake", intro: "", photo_ids: ids.slice(1, 5) },
    ])).status).toBe(200);
    const list = (await get("/api/memories")).memories;
    expect(list).toHaveLength(1);
    const id = list[0].id;
    expect((await get(`/api/albums/${id}`)).album).toMatchObject({ kind: "memory", intro: "Warm days." });
    expect((await post(`/api/albums/${id}/photos`, { photo_ids: [ids[4]] })).status).toBe(400);
    expect((await send("PATCH", `/api/albums/${id}`, { title: "Mine" }, await asUser())).status).toBe(400);
    expect((await call(`/api/albums/${id}`, { method: "DELETE", headers: await asUser("kat@example.com") })).status).toBe(403);
    expect((await call(`/api/albums/${id}`, { method: "DELETE", headers: await asUser() })).status).toBe(200);
    await runMemories([{ title: "Summers at the Lake", intro: "", photo_ids: ids.slice(0, 4) }]);
    expect((await get("/api/memories")).memories).toEqual([]);
    expect((await get("/agent/memories/context", true)).dismissed).toEqual(["Summers at the lake"]);
  });

  it("an invalid result is refused, and only an admin can ask for new memories", async () => {
    expect((await runMemories([{ title: "Too few", intro: "", photo_ids: [newId()] }])).status).toBe(400);
    expect((await post("/api/memories/refresh", {}, "kat@example.com")).status).toBe(403);
    expect(await (await post("/api/memories/refresh", {})).json()).toEqual({ queued: true });
    expect(await (await post("/api/memories/refresh", {})).json()).toEqual({ queued: false });
  });
});

describe("hidden and sensitive photos (#17, #20) stay out of automation", () => {
  const flag = (id: string, col: "hidden_at" | "sensitive_at") =>
    E.DB.prepare(`UPDATE photos SET ${col} = 1${col === "hidden_at" ? ", hidden_by = 'kat@example.com'" : ""} WHERE id = ?`).bind(id).run();

  it("not queued overnight, not sent for memories, not put in a memory", async () => {
    const [ok, hid, sen, ok2, ok3, ok4] = await Promise.all(Array.from({ length: 6 }, () => mkPhoto()));
    await flag(hid, "hidden_at");
    await flag(sen, "sensitive_at");
    expect((await claim(["enrich"], NIGHT))!.payload.photo_ids.sort()).toEqual([ok, ok2, ok3, ok4].sort());
    await E.DB.prepare("UPDATE photos SET enrich_status = 'done'").run();
    expect((await get("/agent/memories/context", true)).photos.map((p: any) => p.id).sort()).toEqual([ok, ok2, ok3, ok4].sort());
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'memories', 'queued', '{}', 0, 0)").bind(newId()).run();
    const r = await result((await claim(["memories"]))!, { themes: [{ title: "All of them", intro: "", photo_ids: [ok, hid, sen, ok2, ok3, ok4] }] });
    expect(await r.json()).toEqual({ ok: true, applied: 1 });
    const m = (await get("/api/memories")).memories[0];
    expect(m.photo_count).toBe(4);
  });

  it("not fingerprinted, paired or suggested", async () => {
    const a = await mkPhoto(await mkBatch("One")), b = await mkPhoto(await mkBatch("Two"));
    await fact(a, "place", { name: "Thornton house", city: null, state: null, country: null }, { source: "user", locked: 1 });
    await E.DB.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'scenes', 'queued', '{}', 0, 0)").bind(newId()).run();
    const [x, y] = [a, b].sort();
    await result((await claim(["scenes"]))!, { pairs: [{ a: x, b: y, score: 0.7 }] });
    expect((await get("/api/scenes/count")).count).toBe(1);
    await flag(b, "hidden_at");
    expect((await get("/api/scenes/count")).count).toBe(0);
    expect((await post("/api/scenes/accept", { photo_id: b, from_id: a, field: "place" })).status).toBe(400);
    expect((await get("/agent/scenes/photos", true)).photos.map((p: any) => p.id)).toEqual([a]);
  });
});
