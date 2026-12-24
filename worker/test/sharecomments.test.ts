// Lane Q: comments by visitors on shared albums. The public route's limits, toggle, plain text and hidden photos;
// facts read from a comment (proposed, linked to it, never over a confirmed field); one-click removal and Undo;
// who may do what. Names are made up.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";
import { POST_RATE_LIMIT } from "../src/sharepage";
import { MAX_LIVE_COMMENTS, MAX_VISITOR_TEXT, PARSE_CAP_ALL, PARSE_CAP_SHARE, PURGE_AFTER, purgeRemoved, removeComments, VISITOR_CONFIDENCE } from "../src/sharecomments";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const ADMIN = "admin@example.com", MAKER = "maker@example.com", OTHER = "other@example.com";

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
  await E.DB.exec("DELETE FROM faces; DELETE FROM album_photos; DELETE FROM albums; DELETE FROM shares; DELETE FROM egress_overrides; DELETE FROM egress_requests; DELETE FROM audit_log; DELETE FROM share_hits; DELETE FROM photos; DELETE FROM users; DELETE FROM people; DELETE FROM assertions; DELETE FROM places; DELETE FROM jobs; DELETE FROM share_comments; DELETE FROM share_comment_facts;");
  await E.DB.batch([
    E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'admin', 0)").bind(ADMIN),
    E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'member', 0)").bind(MAKER),
    E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'member', 0)").bind(OTHER),
  ]);
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const as = async (email: string) => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const agent = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key" });
const send = async (method: string, path: string, body: unknown, email = MAKER) =>
  call(path, { method, headers: { ...(await as(email)), "Content-Type": "application/json" }, body: JSON.stringify(body) });
const getJ = async (path: string, email = MAKER) => (await call(path, { headers: await as(email) })).json() as Promise<any>;
const form = (path: string, fields: Record<string, string>, ip = "1.2.3.4") =>
  call(path, { method: "POST", headers: { "CF-Connecting-IP": ip }, body: new URLSearchParams(fields), redirect: "manual" });

let seq = 0;
async function photo() {
  const id = newId();
  await E.DB.prepare(
    `INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, batch_id, seq, source_name, scanned_at)
     VALUES (?, ?, 'ready', 'png', 1, 600, 400, 0, 0, 'unsorted', ?, 'scan.png', 0)`,
  ).bind(id, id, ++seq).run();
  return id;
}
const fact = (id: string, field: string, value: unknown, o: { source?: string; locked?: number } = {}) => E.DB.prepare(
  "INSERT INTO assertions (subject_type, subject_id, field, value, source, status, locked, created_at) VALUES ('photo', ?, ?, ?, ?, ?, ?, 0)",
).bind(id, field, JSON.stringify(value), o.source ?? "user", o.locked ? "accepted" : "proposed", o.locked ?? 0).run();

/** An album of these photos shared by MAKER; allow_comments as given (default: what a new link gets). */
async function share(ids: string[], body: Record<string, unknown> = {}) {
  const album = ((await (await send("POST", "/api/albums", { title: "Lake trip", photo_ids: ids })).json()) as any).album.id;
  const r = (await (await send("POST", "/api/shares", { target_type: "album", target_id: album, ...body })).json()) as any;
  return { id: r.share.id as string, path: new URL(r.url).pathname, share: r.share };
}
const comments = async () => (await E.DB.prepare("SELECT * FROM share_comments ORDER BY created_at, id").all()).results as any[];

const PRIORS = {
  people: [{ name: "Jane Example", relation: "aunt" }, { name: "me", relation: "self" }],
  place: { name: "Millbrook Fairgrounds", city: "Millbrook", state: "Ohio", country: "US" },
  date_earliest: "1974-06-01", date_latest: "1974-08-31", event: "county fair",
  evidence: { people: "my aunt Jane Example", place: "Millbrook fair", dates: "summer 1974", event: "the county fair" },
};
/** Claims the comment's parse job and posts these facts as its result. */
const claim = async () =>
  ((await (await call("/agent/jobs/next", { method: "POST", headers: { ...(await agent()), "Content-Type": "application/json" }, body: JSON.stringify({ kinds: ["parse_priors"] }) })).json()) as any).job;
async function parse(priors: unknown = PRIORS, job?: any) {
  job ??= await claim();
  const r = await call(`/agent/jobs/${job.id}/result`, { method: "POST", headers: { ...(await agent()), "Content-Type": "application/json" }, body: JSON.stringify({ claim_token: job.claim_token, result: priors }) });
  return { job, status: r.status, res: (await r.json()) as any };
}
/** A shared photo with one parsed visitor comment. */
async function parsed() {
  const p = await photo();
  const s = await share([p]);
  await form(`${s.path}/comment`, { photo_id: p, name: "Pat Visitor", text: "That's my aunt Jane Example and me at the Millbrook fair, summer 1974" });
  await parse();
  const [cm] = await comments();
  return { p, s, cm };
}

describe("visitor comments on a share page", () => {
  it("new links take comments, older ones do not, and the maker can turn them off", async () => {
    const p = await photo();
    const s = await share([p]);
    expect(s.share.allow_comments).toBe(true);
    expect(await (await call(s.path)).text()).toContain(`action="${s.path}/comment"`);
    expect((await form(`${s.path}/comment`, { photo_id: p, name: "Pat", text: "Lovely day" })).status).toBe(303);
    expect((await comments()).map((c) => [c.name, c.text, c.status])).toEqual([["Pat", "Lovely day", "parsing"]]);

    expect((await send("PATCH", `/api/shares/${s.id}/comments`, { allow_comments: false })).status).toBe(200);
    expect(await (await call(s.path)).text()).not.toContain("/comment");
    expect((await form(`${s.path}/comment`, { photo_id: p, name: "Pat", text: "Again" })).status).toBe(404);

    // a link made before comments existed (the column's default) has them off
    await E.DB.prepare("INSERT INTO shares (id, token_hash, target_type, target_id, allow_download, expires_at, created_by, created_at) VALUES ('old', 'h', 'photo', ?, 0, 9e15, ?, 0)")
      .bind(p, MAKER).run();
    expect((await E.DB.prepare("SELECT allow_comments FROM shares WHERE id = 'old'").first()).allow_comments).toBe(0);
    const off = await share([p], { allow_comments: false });
    expect((await form(`${off.path}/comment`, { photo_id: p, name: "Pat", text: "x" })).status).toBe(404);
  });

  it("limits: name and length, the honeypot, a cap per link, and posts per IP", async () => {
    const p = await photo();
    const s = await share([p]);
    expect((await form(`${s.path}/comment`, { photo_id: p, name: "", text: "hi" })).status).toBe(400);
    expect((await form(`${s.path}/comment`, { photo_id: p, name: "Pat", text: "x".repeat(MAX_VISITOR_TEXT + 1) }, "2.2.2.2")).status).toBe(400);
    expect((await form(`${s.path}/comment`, { photo_id: p, name: "Bot", text: "buy now", website: "http://spam.example" }, "3.3.3.3")).status).toBe(303);
    expect(await comments()).toEqual([]);

    await E.DB.batch(Array.from({ length: MAX_LIVE_COMMENTS }, () =>
      E.DB.prepare("INSERT INTO share_comments (id, share_id, photo_id, name, text, status, created_at) VALUES (?, ?, ?, 'x', 'x', 'stored', 0)").bind(newId(), s.id, p)));
    expect((await form(`${s.path}/comment`, { photo_id: p, name: "Pat", text: "one more" }, "4.4.4.4")).status).toBe(429);
    await E.DB.exec("DELETE FROM share_comments;");

    // the limit counts per calendar minute: hold the clock mid-minute so the posts cannot straddle a minute edge
    vi.setSystemTime(Math.floor(Date.now() / 60_000) * 60_000 + 30_000);
    onTestFinished(() => { vi.useRealTimers(); });
    const statuses = [];
    for (let i = 0; i < POST_RATE_LIMIT + 1; i++) statuses.push((await form(`${s.path}/comment`, { photo_id: p, name: "Pat", text: `n${i}` }, "9.9.9.9")).status);
    expect(statuses).toEqual([...Array(POST_RATE_LIMIT).fill(303), 429]);
  });

  it("stores plain text as typed and never shows it on the page", async () => {
    const p = await photo();
    const s = await share([p]);
    await form(`${s.path}/comment`, { photo_id: p, name: "<b>Pat</b>\u202e", text: "<script>alert(1)</script>\r\nhi\u0007" });
    const [c] = await comments();
    expect([c.name, c.text]).toEqual(["<b>Pat</b>", "<script>alert(1)</script>\nhi"]);
    const html = await (await call(`${s.path}?done=commented`)).text();
    expect(html).not.toContain("alert(1)");
    expect(html).not.toContain("<b>Pat");
    expect(html).toContain("The family will see your comment");
  });

  it("an album comment is stored, not read; a hidden or sensitive photo takes no comment", async () => {
    const [a, hid, sen] = [await photo(), await photo(), await photo()];
    const s = await share([a, hid, sen]);
    expect((await form(`${s.path}/comment`, { name: "Pat", text: "What a summer" })).status).toBe(303);
    expect((await comments()).map((c) => [c.photo_id, c.status])).toEqual([[null, "stored"]]);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs").first()).n).toBe(0);
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = ? WHERE id = ?").bind(ADMIN, hid).run();
    await E.DB.prepare("UPDATE photos SET sensitive_at = 1, sensitive_by = ? WHERE id = ?").bind(ADMIN, sen).run();
    expect((await form(`${s.path}/comment`, { photo_id: hid, name: "Pat", text: "x" }, "5.5.5.5")).status).toBe(404);
    expect((await form(`${s.path}/comment`, { photo_id: sen, name: "Pat", text: "x" }, "5.5.5.5")).status).toBe(404);
    // a photo not in the link
    expect((await form(`${s.path}/comment`, { photo_id: await photo(), name: "Pat", text: "x" }, "5.5.5.5")).status).toBe(404);
    expect(await comments()).toHaveLength(1);
  });
});

describe("facts read from a visitor's comment", () => {
  it("are proposals linked to the comment, ranked as AI at low confidence, and skip a confirmed field", async () => {
    const p = await photo();
    await fact(p, "event", "Family reunion", { locked: 1 }); // a person confirmed it
    const s = await share([p]);
    await form(`${s.path}/comment`, { photo_id: p, name: "Pat Visitor", text: "my aunt Jane Example and me, Millbrook fair, summer 1974" });
    const { job, res } = await parse();
    expect(job.payload.share_comment_id ?? JSON.parse(job.payload).share_comment_id).toBeTruthy();
    expect(res.applied).toBe(true);
    const { results } = await E.DB.prepare(
      `SELECT a.field, a.source, a.confidence, a.status, a.pending, a.locked, a.value FROM assertions a JOIN share_comment_facts f ON f.assertion_id = a.id ORDER BY a.field`,
    ).all();
    expect(results.map((r: any) => r.field)).toEqual(["date_earliest", "date_latest", "people", "place"]); // not the confirmed event
    for (const r of results as any[]) expect([r.source, r.confidence, r.status, r.pending, r.locked]).toEqual(["claude", VISITOR_CONFIDENCE, "proposed", 1, 0]);
    // "me" is the visitor
    expect(JSON.parse((results as any[]).find((r) => r.field === "people").value)).toEqual([{ name: "Jane Example", relation: "aunt" }, { name: "Pat Visitor", relation: "the visitor" }]);
    // a visitor's words never make a new place record
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM places").first()).n).toBe(0);

    const ch = await getJ("/api/changes?from=shared", OTHER);
    expect(ch.changes).toHaveLength(4);
    expect(ch.changes[0].origin).toMatchObject({ visitor: "Pat Visitor", share_id: s.id, share_title: "Lake trip" });
    const detail = await getJ(`/api/photos/${p}`, OTHER);
    expect(detail.shown.event.value).toBe("Family reunion"); // nothing shows until a member accepts
    expect(detail.pending.every((x: any) => x.origin?.visitor === "Pat Visitor")).toBe(true);
  });

  it("members see the comment on the photo with its facts and a link to a matching person", async () => {
    await send("POST", "/api/people", { display_name: "Jane Example" });
    const { p } = await parsed();
    const r = await getJ(`/api/photos/${p}/comments`, OTHER);
    expect(r.visitor_comments).toHaveLength(1);
    const v = r.visitor_comments[0];
    expect(v).toMatchObject({ name: "Pat Visitor", share_title: "Lake trip", status: "parsed", can_manage: false, share_open: true });
    expect(v.facts.map((f: any) => f.state)).toEqual(["waiting", "waiting", "waiting", "waiting", "waiting"]);
    expect(v.people.find((x: any) => x.name === "Jane Example").person_id).toBeTruthy();
    expect((await getJ(`/api/photos/${p}/comments`, MAKER)).visitor_comments[0].can_manage).toBe(true);
  });

  it("a photo hidden or a comment removed before the result arrives gets no facts", async () => {
    const p = await photo();
    const s = await share([p]);
    await form(`${s.path}/comment`, { photo_id: p, name: "Pat", text: "summer 1974" });
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = ? WHERE id = ?").bind(ADMIN, p).run();
    expect((await parse()).res.applied).toBe(false);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM share_comment_facts").first()).n).toBe(0);
    expect((await comments())[0].status).toBe("stored");
  });
});

describe("one-click removal", () => {
  const live = async () => (await E.DB.prepare(
    "SELECT a.field, a.status, a.pending, a.locked FROM assertions a JOIN share_comment_facts f ON f.assertion_id = a.id ORDER BY a.id",
  ).all()).results as any[];

  it("removes the comment and its waiting facts, keeps what a member confirmed, and Undo puts it back", async () => {
    const { p, cm } = await parsed();
    const ch = (await getJ("/api/changes?from=shared")).changes;
    const place = ch.find((x: any) => x.field === "place").assertion_id;
    await send("POST", "/api/changes", { assertion_ids: [place], action: "accept" }, OTHER); // a member confirmed the place

    const r = (await (await send("POST", `/api/share-comments/${cm.id}/remove`, {}, OTHER)).json()) as any;
    expect(r).toMatchObject({ removed: 1, withdrawn: 4, kept_confirmed: 1 });
    expect((await live()).filter((a) => a.status !== "superseded").map((a) => a.field)).toEqual(["place"]);
    expect((await getJ(`/api/photos/${p}/comments`)).visitor_comments).toEqual([]);
    expect((await getJ("/api/changes?from=shared")).changes).toEqual([]);
    const log = await E.DB.prepare("SELECT actor, action, target_id, detail FROM audit_log WHERE action LIKE 'visitor_comment%'").all();
    expect(log.results).toMatchObject([{ actor: OTHER, action: "visitor_comment_remove", target_id: cm.id }]);

    expect((await send("POST", "/api/share-comments/undo", { removal_id: r.removal_id }, MAKER)).status).toBe(403); // not who removed it
    expect((await send("POST", "/api/share-comments/undo", { removal_id: r.removal_id }, OTHER)).status).toBe(200);
    expect((await getJ("/api/changes?from=shared")).changes).toHaveLength(4);
    expect((await getJ(`/api/photos/${p}/comments`)).visitor_comments).toHaveLength(1);
  });

  it("dropping confirmed facts too is for the link's maker or an admin", async () => {
    const { cm } = await parsed();
    const ch = (await getJ("/api/changes?from=shared")).changes;
    await send("POST", "/api/changes", { assertion_ids: ch.map((x: any) => x.assertion_id), action: "accept" }, OTHER);
    expect((await send("POST", `/api/share-comments/${cm.id}/remove`, { drop_confirmed: true }, OTHER)).status).toBe(403);
    const r = (await (await send("POST", `/api/share-comments/${cm.id}/remove`, { drop_confirmed: true }, MAKER)).json()) as any;
    expect(r).toMatchObject({ withdrawn: 5, kept_confirmed: 0 });
    expect((await live()).every((a) => a.status === "superseded")).toBe(true);
  });

  it("removing all of a share's comments, and turning comments on, are for its maker or an admin; any member can turn them off", async () => {
    const { s } = await parsed();
    await form(`${s.path}/comment`, { name: "Robin Guest", text: "Great album" });
    expect((await send("POST", `/api/shares/${s.id}/visitor-comments/remove`, {}, OTHER)).status).toBe(403);
    const r = (await (await send("POST", `/api/shares/${s.id}/visitor-comments/remove`, {}, ADMIN)).json()) as any;
    expect(r).toMatchObject({ removed: 2, withdrawn: 5 });
    expect((await getJ(`/api/shares/${s.id}/visitor-comments`, ADMIN)).comments).toEqual([]);

    expect((await send("PATCH", `/api/shares/${s.id}/comments`, { allow_comments: false }, OTHER)).status).toBe(200);
    expect((await send("PATCH", `/api/shares/${s.id}/comments`, { allow_comments: true }, OTHER)).status).toBe(403);
    expect((await send("PATCH", `/api/shares/${s.id}/comments`, { allow_comments: true }, MAKER)).status).toBe(200);
  });

  it("a member who cannot see a hidden photo cannot remove its comments", async () => {
    const { p, cm } = await parsed();
    await E.DB.prepare("UPDATE photos SET hidden_at = 1, hidden_by = ? WHERE id = ?").bind(ADMIN, p).run();
    expect((await send("POST", `/api/share-comments/${cm.id}/remove`, {}, OTHER)).status).toBe(404);
    expect((await getJ(`/api/shares/${(await comments())[0].share_id}/visitor-comments`, MAKER)).comments).toEqual([]);
  });
});

describe("review fixes", () => {
  const facts = async () => (await E.DB.prepare(
    "SELECT a.status, f.withdrawn_by FROM assertions a JOIN share_comment_facts f ON f.assertion_id = a.id ORDER BY a.id",
  ).all()).results as any[];

  it("two removals at once: each fact goes with one of them, and Undo puts back only its own", async () => {
    const { cm } = await parsed();
    const [a, b] = await Promise.all([removeComments(E.DB, [cm.id], OTHER, false, ["share_comment", cm.id]), removeComments(E.DB, [cm.id], OTHER, false, ["share_comment", cm.id])]);
    expect([a.removed + b.removed, a.withdrawn + b.withdrawn]).toEqual([1, 5]);
    const won = a.removed ? a : b, lost = a.removed ? b : a;
    expect((await facts()).every((f) => f.withdrawn_by === won.removal_id)).toBe(true);
    expect((await send("POST", "/api/share-comments/undo", { removal_id: lost.removal_id }, OTHER)).status).toBe(404);
    expect((await send("POST", "/api/share-comments/undo", { removal_id: won.removal_id }, OTHER)).status).toBe(200);
    expect((await facts()).map((f) => f.status)).toEqual(Array(5).fill("proposed"));
  });

  it("a removal calls off the read under way; its late result is refused; Undo reads it again", async () => {
    const p = await photo();
    const s = await share([p]);
    await form(`${s.path}/comment`, { photo_id: p, name: "Pat Visitor", text: "summer 1974" });
    const job = await claim();
    const [cm] = await comments();
    const r = (await (await send("POST", `/api/share-comments/${cm.id}/remove`, {}, OTHER)).json()) as any;
    expect((await E.DB.prepare("SELECT status FROM jobs WHERE id = ?").bind(job.id).first()).status).toBe("failed");
    expect((await parse(PRIORS, job)).status).toBe(409);
    expect((await comments())[0].status).toBe("parsing");
    expect(await facts()).toEqual([]);
    await send("POST", "/api/share-comments/undo", { removal_id: r.removal_id }, OTHER);
    expect((await parse()).res.applied).toBe(true);
    expect(await facts()).toHaveLength(5);
  });

  it("daily caps: past them a comment is stored, not read, until a member asks", async () => {
    const p = await photo();
    const s = await share([p]);
    const fill = (n: number, share: string) => E.DB.batch(Array.from({ length: n }, () =>
      E.DB.prepare("INSERT INTO share_comments (id, share_id, photo_id, name, text, status, created_at, queued_at) VALUES (?, ?, ?, 'x', 'x', 'parsed', 0, ?)").bind(newId(), share, p, Date.now())));
    await fill(PARSE_CAP_SHARE, s.id);
    await form(`${s.path}/comment`, { photo_id: p, name: "Pat", text: "summer 1974" });
    const cm = (await E.DB.prepare("SELECT * FROM share_comments WHERE name = 'Pat'").first()) as any;
    expect(cm.status).toBe("stored");
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs").first()).n).toBe(0);
    const v = (await getJ(`/api/photos/${p}/comments`, OTHER)).visitor_comments.find((x: any) => x.id === cm.id);
    expect(v.can_parse).toBe(true);
    expect((await send("POST", `/api/share-comments/${cm.id}/parse`, {}, OTHER)).status).toBe(200);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'parse_priors' AND status = 'queued'").first()).n).toBe(1);

    // the cap over all links
    await E.DB.exec("DELETE FROM share_comments; DELETE FROM jobs;");
    await fill(PARSE_CAP_ALL, "another-share");
    await form(`${s.path}/comment`, { photo_id: p, name: "Pat", text: "again" }, "7.7.7.7");
    expect((await E.DB.prepare("SELECT status FROM share_comments WHERE name = 'Pat'").first()).status).toBe("stored");
  });

  it("30 days after a removal the visitor's words are cleared everywhere, and Undo is over", async () => {
    const { cm } = await parsed();
    const r = (await (await send("POST", `/api/share-comments/${cm.id}/remove`, {}, OTHER)).json()) as any;
    const now = Date.now();
    expect(await purgeRemoved(E.DB, now, true)).toBe(0); // too soon
    await E.DB.prepare("UPDATE share_comments SET removed_at = ? WHERE id = ?").bind(now - PURGE_AFTER - 1, cm.id).run();
    expect(await purgeRemoved(E.DB, now, true)).toBe(1);
    const c = (await comments())[0];
    expect([c.name, c.text, c.parsed, !!c.purged_at]).toEqual(["", "", null, true]);
    const job = (await E.DB.prepare("SELECT payload, result FROM jobs").first()) as any;
    expect(job.payload).not.toContain("Jane");
    expect(job.result).toBeNull();
    const ev = (await E.DB.prepare("SELECT a.evidence FROM assertions a JOIN share_comment_facts f ON f.assertion_id = a.id").all()).results as any[];
    expect(ev.every((e) => e.evidence === "[]")).toBe(true);
    expect((await send("POST", "/api/share-comments/undo", { removal_id: r.removal_id }, OTHER)).status).toBe(404);
  });
});
