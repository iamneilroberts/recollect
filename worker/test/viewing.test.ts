// Lane J: timeline/map (#14), slideshow (#35), exports (#36), smart galleries (#30), metadata in downloads (#8). Album and selection zips (#23).
// Every egress-sensitive path: never/deny left out, pending not included, share scope respected.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";
import { POST_RATE_LIMIT } from "../src/sharepage";
import { MAX_OPEN_SUGGESTIONS } from "../src/galleries";
import { MAX_ZIP_BYTES, MAX_ZIP_PHOTOS } from "../src/viewing";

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
  await E.DB.exec("DELETE FROM faces; DELETE FROM album_photos; DELETE FROM albums; DELETE FROM shares; DELETE FROM egress_overrides; DELETE FROM egress_requests; DELETE FROM audit_log; DELETE FROM share_hits; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM assertions; DELETE FROM places; DELETE FROM galleries; DELETE FROM gallery_takedowns; DELETE FROM viewer_suggestions;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('neil@example.com', 'admin', 0)").run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const user = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ email: "neil@example.com" }) });
const send = async (method: string, path: string, body: unknown) =>
  call(path, { method, headers: { ...(await user()), "Content-Type": "application/json" }, body: JSON.stringify(body) });
const get = async (path: string) => call(path, { headers: await user() });
const getJ = async (path: string) => (await get(path)).json() as Promise<any>;

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 6, 1, 2, 3, 4, 0xff, 0xdb, 0, 4, 7, 7, 0xff, 0xd9]);
let n = 0;
/** A ready front photo straight in D1 + R2 (original, web, thumb). */
async function photo(o: { year?: [string, string]; caption?: string; ext?: string; bytes?: Uint8Array } = {}) {
  const id = newId();
  const ext = o.ext ?? "png";
  const orig = o.bytes ?? new TextEncoder().encode(`orig-${++n}`);
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, source_name, scanned_at)
     VALUES (?, ?, 'ready', ?, ?, 600, 400, 0, ?, 'unsorted', ?, 'scan.jpg', 1700000000000)`,
  ).bind(id, id, ext, orig.length, ++n, n).run();
  await E.BUCKET.put(`originals/${id}.${ext}`, orig);
  await E.BUCKET.put(`web/${id}.webp`, "web");
  await E.BUCKET.put(`thumb/${id}.webp`, "thumb");
  const fact = (field: string, value: unknown) => E.DB.prepare(
    "INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, ?, ?, 'user', 'accepted', 1, 0)",
  ).bind(id, field, JSON.stringify(value)).run();
  if (o.year) { await fact("date_earliest", o.year[0]); await fact("date_latest", o.year[1]); }
  if (o.caption) await fact("caption", o.caption);
  return id;
}
async function person(name: string, pref: string | null = null) {
  const p = (await (await send("POST", "/api/people", { display_name: name })).json()) as any;
  if (pref) await send("PATCH", `/api/people/${p.id}`, { egress_pref: pref });
  return p.id as string;
}
const tag = (photoId: string, personId: string, status = "confirmed") => E.DB.prepare(
  "INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, ?, ?, 0, 0)",
).bind(newId(), photoId, status, personId).run();
const deny = (photoId: string, personId: string) =>
  E.DB.prepare("INSERT INTO egress_overrides (photo_id, person_id, decision, decided_by, decided_at) VALUES (?, ?, 'deny', 'x', 0)").bind(photoId, personId).run();
async function album(ids: string[]) {
  return ((await (await send("POST", "/api/albums", { title: "Beach", photo_ids: ids })).json()) as any).album.id as string;
}
/** An album with: ok (1990), never (1950), denied (1960), pending (1970, an 'ask' person). */
async function mixed() {
  const ok = await photo({ year: ["1990", "1990"], caption: "beach ok" });
  const never = await photo({ year: ["1950", "1950"], caption: "beach never" });
  const denied = await photo({ year: ["1960", "1960"], caption: "beach denied" });
  const pending = await photo({ year: ["1970", "1979"], caption: "beach pending" });
  await tag(never, await person("Nora", "never"));
  const dan = await person("Dan");
  await tag(denied, dan);
  await deny(denied, dan);
  await tag(pending, await person("Ash", "ask"));
  return { ok, never, denied, pending, album: await album([ok, never, denied, pending]) };
}
async function share(target_id: string, allow_download = false) {
  const r = (await (await send("POST", "/api/shares", { target_type: "album", target_id, allow_download })).json()) as any;
  return { ...r, path: new URL(r.url).pathname };
}
const thumbsOn = async (path: string) => [...(await (await call(path)).text()).matchAll(/\/img\/(?:thumb|web)\/([0-9A-Z]{26})/g)].map((m) => m[1]);
const uniq = (a: string[]) => [...new Set(a)];

describe("#35 slideshow", () => {
  it("in the app: oldest to newest; never and deny left out; pending (in-vault) shown", async () => {
    const m = await mixed();
    const r = await getJ(`/api/slideshow?album=${m.album}`);
    expect(r.photos.map((p: any) => p.id)).toEqual([m.pending, m.ok]);
    expect(r.left_out).toBe(2);
    expect((await get("/api/slideshow?album=nope")).status).toBe(404);
  });
  it("for a person: only their confirmed or auto photos, never-blocked ones left out", async () => {
    const kat = await person("Kat");
    const a = await photo({ year: ["2001", "2001"] }), b = await photo({ year: ["1999", "1999"] }), c = await photo();
    for (const p of [a, b, c]) await tag(p, kat);
    await tag(c, await person("Nev", "never"));
    const r = await getJ(`/api/slideshow?person=${kat}`);
    expect(r.photos.map((p: any) => p.id)).toEqual([b, a]);
    expect(r.left_out).toBe(1);
  });
  it("on a share link: only what the link shows, oldest first, with its own script nonce", async () => {
    const m = await mixed();
    const s = await share(m.album);
    const res = await call(`${s.path}/play`);
    const html = await res.text();
    expect(uniq([...html.matchAll(/\/img\/web\/([0-9A-Z]{26})/g)].map((x) => x[1]))).toEqual([m.ok]);
    const csp = res.headers.get("Content-Security-Policy")!;
    const nonce = /'nonce-([0-9a-f]+)'/.exec(csp)![1];
    expect(html).toContain(`<script nonce="${nonce}">`);
    for (const id of [m.never, m.denied, m.pending]) expect(html).not.toContain(id);
  });
});

describe("#36 album exports", () => {
  it("only allowed photos; never/deny counted as left out; pending asked for, not included", async () => {
    const m = await mixed();
    const r = (await (await send("POST", "/api/exports", { album_id: m.album })).json()) as any;
    expect(r.photos.map((p: any) => p.id)).toEqual([m.ok]);
    expect([r.blocked, r.pending]).toEqual([2, 1]);
    const reqs = (await E.DB.prepare("SELECT photo_id, purpose FROM egress_requests").all()).results;
    expect(reqs).toEqual([{ photo_id: m.pending, purpose: "download" }]);
    expect((await get(`/img/export/${m.ok}`)).status).toBe(200);
    for (const id of [m.never, m.denied, m.pending]) expect((await get(`/img/export/${id}`)).status).toBe(403);
    expect((await get(`/img/xmp/${m.never}`)).status).toBe(403);
  });
});

describe("#30 smart galleries", () => {
  it("a published gallery follows its search, leaves out never/deny/pending, and never offers downloads", async () => {
    const m = await mixed();
    await photo({ caption: "mountain" });
    const g = ((await (await send("POST", "/api/galleries", { title: "Beaches", filters: { q: "beach" } })).json()) as any).gallery;
    expect((await send("POST", "/api/galleries", { title: "Empty", filters: {} })).status).toBe(400);
    const inApp = await getJ(`/api/galleries/${g.id}`);
    expect(inApp.photos.map((p: any) => p.id).sort()).toEqual([m.ok, m.never, m.denied, m.pending].sort());
    const s = await share(`gallery:${g.id}`, true);
    expect(s.share).toMatchObject({ allow_download: false, title: "Beaches", visible: 1, blocked: 2, pending: 1 });
    expect(uniq(await thumbsOn(s.path))).toEqual([m.ok]);
    expect((await call(`${s.path}/img/original/${m.ok}`)).status).toBe(404);
    expect((await call(`${s.path}/img/web/${m.never}`)).status).toBe(404);
    // a new matching photo joins the live gallery
    const later = await photo({ caption: "beach later" });
    expect((await thumbsOn(s.path))).toContain(later);
  });

  it("a takedown removes the photo at once; a member can keep it out or put it back", async () => {
    const a = await photo({ caption: "picnic one" }), b = await photo({ caption: "picnic two" });
    const g = ((await (await send("POST", "/api/galleries", { title: "Picnics", filters: { q: "picnic" } })).json()) as any).gallery;
    const s = await share(`gallery:${g.id}`);
    const form = (path: string, body: Record<string, string>) => call(path, { method: "POST", body: new URLSearchParams(body) });
    const r = await form(`${s.path}/remove`, { photo_id: a, reason: "that's me" });
    expect(r.status).toBe(303);
    expect(uniq(await thumbsOn(s.path))).toEqual([b]);
    expect((await call(`${s.path}/img/web/${a}`)).status).toBe(404);
    const d = await getJ(`/api/galleries/${g.id}`);
    expect(d.takedowns).toMatchObject([{ status: "pending", reason: "that's me", photo: { id: a } }]);
    expect((await send("POST", `/api/galleries/${g.id}/takedowns/${d.takedowns[0].id}`, { decision: "restore" })).status).toBe(200);
    expect(uniq(await thumbsOn(s.path)).sort()).toEqual([a, b].sort());
    // a photo not in the gallery, or an album link, takes no form posts
    const other = await photo({ caption: "elsewhere" });
    expect((await form(`${s.path}/remove`, { photo_id: other })).status).toBe(404);
    const al = await share(await album([a]));
    expect((await form(`${al.path}/remove`, { photo_id: a })).status).toBe(404);
  });

  it("a viewer's suggestion becomes a note for members to review", async () => {
    const a = await photo({ caption: "reunion" });
    const g = ((await (await send("POST", "/api/galleries", { title: "Reunions", filters: { q: "reunion" } })).json()) as any).gallery;
    const s = await share(`gallery:${g.id}`);
    const page = await call(s.path);
    expect(page.headers.get("Content-Security-Policy")).toContain("form-action 'self'");
    await call(`${s.path}/suggest`, { method: "POST", body: new URLSearchParams({ photo_id: a, text: "That's 1987, not 1985" }) });
    const d = await getJ(`/api/galleries/${g.id}`);
    expect(d.suggestions).toMatchObject([{ text: "That's 1987, not 1985", photo: { id: a } }]);
    expect((await getJ("/api/galleries")).galleries[0]).toMatchObject({ open_suggestions: 1, photo_count: 1 });
    expect((await send("POST", `/api/galleries/${g.id}/suggestions/${d.suggestions[0].id}/done`, {})).status).toBe(200);
    expect((await getJ(`/api/galleries/${g.id}`)).suggestions).toEqual([]);
  });
});

describe("#8 details in downloads", () => {
  it("a JPEG download carries caption and allowed people; the original in R2 is unchanged", async () => {
    const id = await photo({ ext: "jpg", bytes: JPEG, caption: "Grandma's 80th", year: ["1985", "1985"] });
    await tag(id, await person("Ann"));
    await tag(id, await person("Sal"), "suggested"); // a guess is never written into the file
    const res = await get(`/img/original/${id}`);
    expect(res.status).toBe(200);
    const body = new Uint8Array(await res.arrayBuffer());
    expect(Number(res.headers.get("Content-Length"))).toBe(body.length);
    const text = new TextDecoder().decode(body);
    expect(text).toContain("http://ns.adobe.com/xap/1.0/");
    expect(text).toContain("Grandma&apos;s 80th");
    expect(text).toMatch(/PersonInImage><rdf:Bag><rdf:li>Ann<\/rdf:li><\/rdf:Bag>/);
    expect(text).not.toContain("Sal");
    expect([...body.slice(0, 2)]).toEqual([0xff, 0xd8]);
    expect(new Uint8Array(await (await E.BUCKET.get(`originals/${id}.jpg`)).arrayBuffer())).toEqual(JPEG);
    // the in-app view of the original stays untouched bytes
    expect(new Uint8Array(await (await get(`/img/original/${id}?view=1`)).arrayBuffer())).toEqual(JPEG);
  });
  it("a share-link download carries the details too; a never person blocks it", async () => {
    const id = await photo({ ext: "jpg", bytes: JPEG, caption: "Lake" });
    const s = await share(await album([id]), true);
    expect(new TextDecoder().decode(await (await call(`${s.path}/img/original/${id}`)).arrayBuffer())).toContain("Lake");
    await tag(id, await person("Nora", "never"));
    expect((await call(`${s.path}/img/original/${id}`)).status).toBe(404);
    expect((await get(`/img/original/${id}`)).status).toBe(403);
  });
});

describe("#14 timeline and map", () => {
  it("timeline: dated photos oldest first (a range by its middle), undated counted", async () => {
    const a = await photo({ year: ["1980", "1989"] }), b = await photo({ year: ["1982", "1982"] }), c = await photo({ year: ["1960", "1960"] });
    await photo();
    const r = await getJ("/api/timeline");
    expect(r.photos.map((p: any) => [p.id, p.year_lo, p.year_hi])).toEqual([[c, 1960, 1960], [b, 1982, 1982], [a, 1980, 1989]]);
    expect(r.undated).toBe(1);
  });
  it("map: a typed position is stored and listed; bad positions refused", async () => {
    const pl = (await (await send("POST", "/api/places", { name: "Grandma's house", city: "Thornton" })).json()) as any;
    expect((await send("PUT", `/api/places/${pl.id}/position`, { lat: 91, lon: 0 })).status).toBe(400);
    expect((await send("PUT", `/api/places/${pl.id}/position`, { lat: 30.55, lon: -88.17 })).status).toBe(200);
    expect((await getJ("/api/map")).places).toMatchObject([{ id: pl.id, lat: 30.55, lon: -88.17, photo_count: 0 }]);
    expect(await getJ(`/api/places/${pl.id}`)).toMatchObject({ lat: 30.55, lon: -88.17 }); // the place page edits it (#17)
    expect((await send("PUT", `/api/places/${pl.id}/position`, { lat: null, lon: null })).status).toBe(200);
    expect((await getJ("/api/map")).places).toEqual([]);
  });
});

describe("#40 map slider and person filter", () => {
  const at = (photoId: string, placeId: string) => E.DB.prepare(
    "INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at, ref_id) VALUES ('photo', ?, 'place', ?, 'user', 'accepted', 1, 0, ?)",
  ).bind(photoId, JSON.stringify("x"), placeId).run();
  const mkPlace = async (name: string) => ((await (await send("POST", "/api/places", { name })).json()) as any).id as string;
  it("narrows counts by overlapping years and a confirmed person; hidden photos never count", async () => {
    const home = await mkPlace("Home"), lake = await mkPlace("Lake");
    const ella = await person("Ella");
    const a = await photo({ year: ["1972", "1972"] }), b = await photo({ year: ["1985", "1995"] }), c = await photo({ year: ["1972", "1972"] }), u = await photo(), h = await photo({ year: ["1972", "1972"] });
    for (const id of [a, b, u, h]) await at(id, home);
    await at(c, lake);
    await tag(a, ella); await tag(c, ella, "suggested");
    await E.DB.prepare("UPDATE photos SET hidden_at = 1 WHERE id = ?").bind(h).run();
    const counts = (r: any) => Object.fromEntries(r.places.map((p: any) => [p.name, p.photo_count]));
    const all = await getJ("/api/map");
    expect(counts(all)).toEqual({ Home: 3, Lake: 1 });
    expect(all.years).toEqual({ min: 1972, max: 1995 }); // only photos linked to a place
    expect(counts(await getJ("/api/map?from=1990&to=1999"))).toEqual({ Home: 1 }); // b's range overlaps; undated left out
    expect(counts(await getJ(`/api/map?person=${ella}&from=1970&to=1979`))).toEqual({ Home: 1 }); // c is only suggested
    expect(counts(await getJ("/api/map?person=nope"))).toEqual({ Home: 3, Lake: 1 }); // a malformed id is ignored
  });
});

describe("lane J review fixes", () => {
  const mkGallery = async (q: string) => ((await (await send("POST", "/api/galleries", { title: q, filters: { q } })).json()) as any).gallery.id as string;
  const form = (path: string, body: Record<string, string>, ip = "1.2.3.4") =>
    call(path, { method: "POST", body: new URLSearchParams(body), headers: { "CF-Connecting-IP": ip } });

  it("one gallery image is checked without scanning the library", async () => {
    const a = await photo({ caption: "garden" });
    for (let i = 0; i < 3; i++) await photo({ caption: "garden more" });
    const s = await share(`gallery:${await mkGallery("garden")}`);
    const sql: string[] = [];
    const DB = new Proxy(E.DB, { get: (t, k) => (k === "prepare" ? (q: string) => { sql.push(q); return t.prepare(q); } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
    const res = await app.fetch(new Request(`https://x.test${s.path}/img/thumb/${a}`), { ...E, DB });
    expect(res.status).toBe(200);
    const scans = sql.filter((q) => q.includes("FROM photos p LEFT JOIN batches b"));
    expect(scans.length).toBe(1);
    expect(scans[0]).toContain("p.id IN (SELECT value FROM json_each(?))");
    expect(sql.filter((q) => q.includes("FROM faces f JOIN people pe")).every((q) => q.includes("json_each"))).toBe(true);
  });

  it("suggestions are capped per gallery, and form posts per IP", async () => {
    const a = await photo({ caption: "harbor" });
    const g = await mkGallery("harbor");
    const s = await share(`gallery:${g}`);
    await E.DB.batch(Array.from({ length: MAX_OPEN_SUGGESTIONS }, () =>
      E.DB.prepare("INSERT INTO viewer_suggestions (id, gallery_id, photo_id, text, status, created_at) VALUES (?, ?, ?, 'x', 'open', 0)").bind(newId(), g, a)));
    expect((await form(`${s.path}/suggest`, { photo_id: a, text: "one more" })).status).toBe(429);
    expect((await form(`${s.path}/remove`, { photo_id: a }, "5.5.5.5")).status).toBe(303);
    await E.DB.exec("DELETE FROM viewer_suggestions; DELETE FROM gallery_takedowns;");
    const statuses = [];
    for (let i = 0; i < POST_RATE_LIMIT + 1; i++) statuses.push((await form(`${s.path}/suggest`, { photo_id: a, text: "x" }, "9.9.9.9")).status);
    expect(statuses).toEqual([...Array(POST_RATE_LIMIT).fill(303), 429]);
  });

  it("a takedown request twice for the same photo makes one request and one audit entry", async () => {
    const a = await photo({ caption: "dock" });
    const s = await share(`gallery:${await mkGallery("dock")}`);
    const { requestTakedown } = await import("../src/galleries");
    const g = s.share.target_id.slice(8);
    await requestTakedown(E.DB, g, a, s.share.id, null);
    await requestTakedown(E.DB, g, a, s.share.id, null);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM gallery_takedowns").first()).n).toBe(1);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'takedown_request'").first()).n).toBe(1);
  });

  it("only the maker or an admin can change a gallery", async () => {
    const g = await mkGallery("lake");
    await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('m@example.com', 'member', 0)").run();
    const m = { "Cf-Access-Jwt-Assertion": await jwt({ email: "m@example.com" }), "Content-Type": "application/json" };
    expect((await call(`/api/galleries/${g}`, { method: "PATCH", headers: m, body: JSON.stringify({ title: "Mine now" }) })).status).toBe(403);
    expect((await send("PATCH", `/api/galleries/${g}`, { title: "Lakes" })).status).toBe(200);
  });

  it("details too big for one JPEG segment: the plain original is served, not an error", async () => {
    const id = await photo({ ext: "jpg", bytes: JPEG });
    await E.DB.prepare(
      "INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, 'description', ?, 'user', 'accepted', 1, 0)",
    ).bind(id, JSON.stringify("x".repeat(70_000))).run();
    const res = await get(`/img/original/${id}`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
  });
});

describe("hidden and sensitive photos (lane G flags)", () => {
  it("sensitive: shown blurred in the app, never in a published gallery, slideshow, export or export image; hidden: nowhere", async () => {
    const ok = await photo({ caption: "fair", year: ["1990", "1990"] });
    const sens = await photo({ caption: "fair sens", year: ["1991", "1991"] });
    const hid = await photo({ caption: "fair hid", year: ["1992", "1992"] });
    await E.DB.prepare("UPDATE photos SET sensitive_at = 1, sensitive_by = 'x' WHERE id = ?").bind(sens).run();
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = 'x' WHERE id = ?").bind(hid).run();
    const g = ((await (await send("POST", "/api/galleries", { title: "Fair", filters: { q: "fair" } })).json()) as any).gallery.id;
    const inApp = await getJ(`/api/galleries/${g}`);
    expect(inApp.photos.map((p: any) => [p.id, p.sensitive]).sort()).toEqual([[ok, false], [sens, true]].sort());
    const s = await share(`gallery:${g}`);
    expect(uniq(await thumbsOn(s.path))).toEqual([ok]);
    expect((await call(`${s.path}/img/thumb/${sens}`)).status).toBe(404);
    const al = await album([ok, sens]);
    expect((await getJ(`/api/slideshow?album=${al}`)).photos.map((p: any) => p.id)).toEqual([ok]);
    const ex = (await (await send("POST", "/api/exports", { album_id: al })).json()) as any;
    expect([ex.photos.map((p: any) => p.id), ex.blocked]).toEqual([[ok], 1]);
    for (const id of [sens, hid]) expect((await get(`/img/export/${id}`)).status).not.toBe(200);
    expect((await getJ("/api/timeline")).photos.map((p: any) => p.id)).toEqual([ok, sens]);
  });
});

describe("#23 album and selection zips", () => {
  /** The entries of a stored zip, read through its central directory; every entry's CRC-32 is checked. */
  function unzip(buf: Uint8Array) {
    const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const eocd = buf.length - 22;
    expect(v.getUint32(eocd, true)).toBe(0x06054b50);
    const n = v.getUint16(eocd + 10, true);
    let at = v.getUint32(eocd + 16, true);
    expect(at + v.getUint32(eocd + 12, true)).toBe(eocd);
    const crc = (b: Uint8Array) => { // bitwise, independent of the table in zip.ts
      let c = 0xffffffff;
      for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
      return (c ^ 0xffffffff) >>> 0;
    };
    const out: { name: string; data: Uint8Array }[] = [];
    for (let i = 0; i < n; i++) {
      expect(v.getUint32(at, true)).toBe(0x02014b50);
      expect(v.getUint16(at + 10, true)).toBe(0); // stored
      const sum = v.getUint32(at + 16, true), size = v.getUint32(at + 20, true), len = v.getUint16(at + 28, true), off = v.getUint32(at + 42, true);
      const name = new TextDecoder().decode(buf.subarray(at + 46, at + 46 + len));
      expect(v.getUint32(off, true)).toBe(0x04034b50);
      const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
      const data = buf.subarray(start, start + size);
      expect(crc(data)).toBe(sum);
      expect([v.getUint32(start + size, true), v.getUint32(start + size + 4, true), v.getUint32(start + size + 8, true)]).toEqual([0x08074b50, sum, size]);
      out.push({ name, data });
      at += 46 + len;
    }
    return out;
  }
  const zipOf = async (res: Response) => {
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="recollect-[a-z0-9-]+\.zip"$/);
    const files = unzip(new Uint8Array(await res.arrayBuffer()));
    const text = (name: string) => new TextDecoder().decode(files.find((f) => f.name === name)!.data);
    return { files, names: files.map((f) => f.name), readme: text("README.txt"), text };
  };

  it("an album: only photos that may leave, each the single-download copy with its details; never, deny, pending and sensitive left out", async () => {
    const m = await mixed();
    const jpg = await photo({ ext: "jpg", bytes: JPEG, caption: "Grandma's 80th", year: ["1985-06", "1985-06"] });
    await tag(jpg, await person("Ann"));
    const sens = await photo({ caption: "beach sens" });
    await E.DB.prepare("UPDATE photos SET sensitive_at = 1, sensitive_by = 'x' WHERE id = ?").bind(sens).run();
    await send("POST", `/api/albums/${m.album}/photos`, { photo_ids: [jpg, sens] });
    const z = await zipOf(await get(`/img/zip?album=${m.album}`));
    // album order: ok, never, denied, pending, jpg, sens; the file name is position_date_shortid
    expect(z.names).toEqual([`001_1990_${m.ok.slice(-8)}.png`, `005_1985-06_${jpg.slice(-8)}.jpg`, "README.txt"]);
    const single = new Uint8Array(await (await get(`/img/original/${jpg}`)).arrayBuffer());
    const inZip = z.files[1].data;
    const xmpless = (b: Uint8Array) => new TextDecoder().decode(b).replace(/<xmp:MetadataDate>[^<]*<\/xmp:MetadataDate>/, "");
    expect(xmpless(inZip)).toBe(xmpless(single)); // same bytes as a single download, but for the export time
    expect(xmpless(inZip)).toContain("Grandma&apos;s 80th");
    expect(z.readme).toContain("This zip holds 2 photos.");
    expect(z.readme).toContain("4 photos left out because of sharing settings. 1 of them waits for someone's OK");
    for (const name of ["Nora", "Dan", "Ash", "Ann"]) expect(z.readme).not.toContain(name);
    // the same check as a single download: the pending photo is asked for; the download is audited
    expect((await E.DB.prepare("SELECT photo_id, purpose FROM egress_requests").all()).results).toEqual([{ photo_id: m.pending, purpose: "download" }]);
    const a = (await E.DB.prepare("SELECT actor, action, target_type, target_id, detail FROM audit_log WHERE action = 'download' AND target_type = 'album'").all()).results;
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor: "neil@example.com", target_type: "album", target_id: m.album });
    expect(JSON.parse(a[0].detail)).toMatchObject({ zip: true, part: 1, parts: 1, photo_ids: [m.ok, jpg], left_out: 4 });
  });

  it("a TIFF gets its details as an .xmp beside it; a selection (form post) keeps its order and drops unknown ids", async () => {
    const t = await photo({ ext: "tif", bytes: new Uint8Array([0x49, 0x49, 42, 0, 9]), caption: "tiff cap" });
    const p = await photo();
    const nev = await photo();
    await tag(nev, await person("Nora", "never"));
    const res = await call("/img/zip", {
      method: "POST", headers: await user(), body: new URLSearchParams({ photo_ids: [p, newId(), nev, t].join(",") }),
    });
    expect(res.headers.get("Content-Disposition")).toContain("recollect-selection-");
    const z = await zipOf(res);
    expect(z.names).toEqual([`001_undated_${p.slice(-8)}.png`, `003_undated_${t.slice(-8)}.tif`, `003_undated_${t.slice(-8)}.xmp`, "README.txt"]);
    expect(z.text(z.names[2])).toContain("tiff cap");
    expect(z.readme).toContain("1 photo left out because of sharing settings.");
    expect(z.readme).toContain(".xmp file");
    const a = (await E.DB.prepare("SELECT target_type, target_id FROM audit_log WHERE action = 'download'").first());
    expect(a).toEqual({ target_type: "selection", target_id: "selection" });
    expect((await call("/img/zip", { method: "POST", headers: await user(), body: new URLSearchParams({ photo_ids: "nope" }) })).status).toBe(400);
    expect((await get(`/img/zip?photo_ids=${newId()}`)).status).toBe(404);
  });

  it("refuses non-members, signed-out callers, galleries and unknown albums", async () => {
    const id = await photo();
    const al = await album([id]);
    const stranger = { "Cf-Access-Jwt-Assertion": await jwt({ email: "stranger@example.com" }) };
    expect((await call(`/img/zip?album=${al}`, { headers: stranger })).status).toBe(403);
    expect((await call(`/img/zip?album=${al}`)).status).toBe(401);
    expect((await call("/api/zip", { method: "POST", headers: { ...stranger, "Content-Type": "application/json" }, body: JSON.stringify({ album_id: al }) })).status).toBe(403);
    expect((await get("/img/zip?album=gallery:x")).status).toBe(400);
    expect((await get(`/img/zip?album=${newId()}`)).status).toBe(404);
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'download'").first("n")).toBe(0);
  });

  it(`over ${MAX_ZIP_PHOTOS} photos or about 2 GiB: the album comes in parts, numbered on across them`, async () => {
    const ids = Array.from({ length: MAX_ZIP_PHOTOS + 1 }, () => newId());
    await E.DB.batch(ids.map((id, i) => E.DB.prepare(
      "INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq) VALUES (?, ?, 'ready', 'png', 5, 600, 400, 0, ?, 'unsorted', ?)",
    ).bind(id, id, 10_000 + i, 10_000 + i)));
    const last = ids[ids.length - 1];
    await E.BUCKET.put(`originals/${last}.png`, "last!");
    const al = await album(ids);
    expect(await (await send("POST", "/api/zip", { album_id: al })).json()).toEqual({ photos: MAX_ZIP_PHOTOS + 1, parts: [{ part: 1, photos: MAX_ZIP_PHOTOS }, { part: 2, photos: 1 }] });
    const res = await get(`/img/zip?album=${al}&part=2`);
    expect(res.headers.get("Content-Disposition")).toMatch(/-part2\.zip"$/);
    const z = await zipOf(res);
    expect(z.names).toEqual([`201_undated_${last.slice(-8)}.png`, "README.txt"]);
    expect(z.readme).toContain("This is part 2 of 2");
    expect((await get(`/img/zip?album=${al}&part=3`)).status).toBe(404);
    expect((await get(`/img/zip?album=${al}&part=0`)).status).toBe(404);
    // by size: a big original starts a new part
    const big = await photo(), small = await photo();
    await E.DB.prepare("UPDATE photos SET bytes = ? WHERE id = ?").bind(MAX_ZIP_BYTES, big).run();
    expect((await (await send("POST", "/api/zip", { photo_ids: [small, big, small] })).json() as any).parts).toEqual([{ part: 1, photos: 1 }, { part: 2, photos: 1 }]);
  });
});
