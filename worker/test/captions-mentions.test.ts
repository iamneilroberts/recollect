// Caption history and restore (admins only), and @mentions in comments: stored as tokens, an activity line for each
// mentioned member and nobody else.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { newId } from "../src/ulid";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let key: CryptoKeyPair;
const ELLA = "ella@example.com", KAT = "kat@example.com", SAL = "sal@example.com", OTTO = "otto@example.com";
const pid: Record<string, string> = {};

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
  await E.DB.exec(
    "DELETE FROM activity; DELETE FROM comment_mentions; DELETE FROM comments; DELETE FROM assertions; DELETE FROM settings; DELETE FROM notify_prefs; DELETE FROM faces; DELETE FROM photos; DELETE FROM users; DELETE FROM people;",
  );
  for (const [email, role, name] of [[ELLA, "admin", "Ella"], [KAT, "member", "Kat"], [SAL, "member", "Sal"], [OTTO, "member", null]] as const) {
    let p: string | null = null;
    if (name) {
      p = pid[email] = newId();
      await E.DB.prepare("INSERT INTO people (id, display_name, created_by, created_at, updated_at) VALUES (?, ?, 'x', 0, 0)").bind(p, name).run();
    }
    await E.DB.prepare("INSERT INTO users (email, role, created_at, person_id) VALUES (?, ?, 0, ?)").bind(email, role, p).run();
  }
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
const call = async (method: string, path: string, email: string, body?: unknown) =>
  app.fetch(new Request(`https://x.test${path}`, {
    method, headers: { "Cf-Access-Jwt-Assertion": await jwt({ email }), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  }), E);
const ok = async (method: string, path: string, email: string, body?: unknown) => {
  const r = await call(method, path, email, body);
  expect(r.status, `${method} ${path}: ${await r.clone().text()}`).toBe(200);
  return r.json() as Promise<any>;
};

async function photo(o: { hidden?: boolean; sensitive?: boolean } = {}) {
  const id = newId();
  await E.DB.prepare("INSERT INTO photos (id, sha256, status, ext, bytes, width, height, created_at, ready_at, hidden_by, hidden_at, sensitive_by, sensitive_at) VALUES (?, ?, 'ready', 'png', 1, 1, 1, 0, 0, ?, ?, ?, ?)")
    .bind(id, id, o.hidden ? ELLA : null, o.hidden ? 1 : null, o.sensitive ? ELLA : null, o.sensitive ? 1 : null).run();
  return id;
}
const activityRows = async () => (await E.DB.prepare("SELECT kind, actor_email, detail FROM activity ORDER BY id").all()).results as any[];
const feed = async (email: string) => (await ok("GET", "/api/activity", email)).items as any[];

describe("caption history and restore", () => {
  it("members write captions; only an admin sees the history and restores, as a new locked entry", async () => {
    const p = await photo();
    await ok("PATCH", `/api/photos/${p}`, KAT, { caption: "Lake Morton, 1994" });
    await ok("PATCH", `/api/photos/${p}`, SAL, { caption: "wrong lake" });
    // the server checks the role; a member gets nothing
    expect((await call("GET", `/api/photos/${p}/caption/history`, KAT)).status).toBe(403);
    expect((await call("POST", `/api/photos/${p}/caption/restore`, KAT, { assertion_id: 1 })).status).toBe(403);

    const h1 = (await ok("GET", `/api/photos/${p}/caption/history`, ELLA)).history;
    expect(h1.map((x: any) => [x.caption, x.by, x.current])).toEqual([["wrong lake", "Sal", true], ["Lake Morton, 1994", "Kat", false]]);
    await ok("POST", `/api/photos/${p}/caption/restore`, ELLA, { assertion_id: h1[1].id });

    const h2 = (await ok("GET", `/api/photos/${p}/caption/history`, ELLA)).history;
    expect(h2.map((x: any) => [x.caption, x.by, x.current])).toEqual([["Lake Morton, 1994", "Ella", true], ["wrong lake", "Sal", false], ["Lake Morton, 1994", "Kat", false]]);
    expect(h2[0].id).not.toBe(h1[1].id); // a new row; the old ones are kept
    const row = await E.DB.prepare("SELECT source, locked, created_by FROM assertions WHERE id = ?").bind(h2[0].id).first();
    expect(row).toEqual({ source: "user", locked: 1, created_by: ELLA }); // a person's edit: the AI never writes over it
    expect((await ok("GET", `/api/photos/${p}`, KAT)).shown.caption.value).toBe("Lake Morton, 1994");
    expect((await activityRows()).filter((r) => r.kind === "edit").map((r) => r.actor_email)).toEqual([KAT, SAL, ELLA]);
  });

  it("restoring the caption already showing changes nothing", async () => {
    const p = await photo();
    await ok("PATCH", `/api/photos/${p}`, KAT, { caption: "Picnic" });
    const h = (await ok("GET", `/api/photos/${p}/caption/history`, ELLA)).history;
    expect(await ok("POST", `/api/photos/${p}/caption/restore`, ELLA, { assertion_id: h[0].id })).toMatchObject({ unchanged: true });
    expect((await ok("GET", `/api/photos/${p}/caption/history`, ELLA)).history).toHaveLength(1);
    expect((await activityRows()).filter((r) => r.kind === "edit")).toHaveLength(1);
  });

  it("restores only a caption of the same photo", async () => {
    const [a, b] = [await photo(), await photo()];
    await ok("PATCH", `/api/photos/${a}`, KAT, { caption: "Picnic" });
    const id = (await ok("GET", `/api/photos/${a}/caption/history`, ELLA)).history[0].id;
    expect((await call("POST", `/api/photos/${b}/caption/restore`, ELLA, { assertion_id: id })).status).toBe(400);
    expect((await call("POST", `/api/photos/${b}/caption/restore`, ELLA, { assertion_id: "x" })).status).toBe(400);
  });
});

const uid = async (email: string) => (await E.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first()).id as number;
const tok = async (name: string, email: string) => `@[${name}](u:${await uid(email)})`;
const mentionRows = async () => (await E.DB.prepare("SELECT comment_id, user_id FROM comment_mentions ORDER BY user_id").all()).results as any[];

describe("@mentions", () => {
  it("stores the token and the member, tells them even when not in the photo, never the author or others", async () => {
    const p = await photo();
    const text = `Ask ${await tok("Sal", SAL)}, not ${await tok("Kat", KAT)}`;
    const c = await ok("POST", `/api/photos/${p}/comments`, KAT, { text });
    expect(c.text).toBe(text);
    expect(await mentionRows()).toEqual([{ comment_id: c.id, user_id: await uid(KAT) }, { comment_id: c.id, user_id: await uid(SAL) }].sort((a, b) => a.user_id - b.user_id));
    expect((await activityRows()).map((r) => r.kind)).toEqual(["comment", "mention"]);
    // the quote reaches Activity as plain text, no tokens
    expect(await feed(SAL)).toMatchObject([{ kind: "mention", text: "Kat mentioned you on a photo", quote: "Ask @Sal, not @Kat" }]);
    expect(await feed(KAT)).toEqual([]);
    expect(await feed(OTTO)).toEqual([]);
    expect(await feed(ELLA)).toEqual([]);
    await ok("DELETE", `/api/photos/${p}/comments/${c.id}`, KAT); // deleting the comment takes the mention away
    expect(await feed(SAL)).toEqual([]);
    expect(await mentionRows()).toEqual([]);
  });

  it("only users can be mentioned; raw '](u:N)' text reaches nobody", async () => {
    const p = await photo();
    const c = await ok("POST", `/api/photos/${p}/comments`, KAT, { text: `Hi @[Zed](u:99999) ](u:${await uid(OTTO)}) ${await tok("Sal", SAL)}` });
    expect(c.text).toBe(`Hi @Zed ](u:${await uid(OTTO)}) ${await tok("Sal", SAL)}`);
    expect((await mentionRows()).map((r) => r.user_id)).toEqual([await uid(SAL)]);
    expect(await feed(OTTO)).toEqual([]);
    expect((await feed(SAL)).map((i) => i.kind)).toEqual(["mention"]);
  });

  it("keeps at most 10 members per comment; the length limit counts names, not tokens", async () => {
    const p = await photo();
    const many = Array.from({ length: 12 }, (_, i) => `m${i}@example.com`);
    for (const m of many) await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'member', 0)").bind(m).run();
    const toks = await Promise.all(many.map((m, i) => tok(`M${i}`, m)));
    const c = await ok("POST", `/api/photos/${p}/comments`, KAT, { text: toks.join(" ") });
    expect(c.text.match(/@\[/g)).toHaveLength(10);
    expect(c.text.endsWith("@M10 @M11")).toBe(true);
    expect(await mentionRows()).toHaveLength(10);
    expect((await feed("m9@example.com")).map((i) => i.kind)).toEqual(["mention"]);
    expect(await feed("m10@example.com")).toEqual([]);
    // 995 letters plus a mention reads as 1000 characters: allowed, though the stored text is longer
    const long = "x".repeat(995) + " " + (await tok("Sal", SAL));
    expect((await call("POST", `/api/photos/${p}/comments`, KAT, { text: long })).status).toBe(200);
    expect((await call("POST", `/api/photos/${p}/comments`, KAT, { text: "x".repeat(1001) })).status).toBe(400);
  });

  it("someone in the photo who is mentioned gets one line, not two", async () => {
    const p = await photo();
    const f = newId();
    await E.DB.prepare("INSERT INTO faces (id, photo_id, x, y, w, h, det_score, status, person_id, created_at, updated_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.9, 'confirmed', ?, 0, 0)").bind(f, p, pid[SAL]).run();
    await ok("POST", `/api/photos/${p}/comments`, KAT, { text: `${await tok("Sal", SAL)} that's you` });
    expect((await feed(SAL)).map((i) => i.text)).toEqual(["Kat mentioned you on a photo"]);
  });

  it("hidden and sensitive photos tell nobody", async () => {
    for (const o of [{ hidden: true }, { sensitive: true }]) {
      const p = await photo(o);
      await ok("POST", `/api/photos/${p}/comments`, ELLA, { text: `${await tok("Sal", SAL)} look` }); // an admin can open a hidden photo
    }
    expect((await activityRows()).filter((r) => r.kind === "mention")).toHaveLength(2);
    expect(await feed(SAL)).toEqual([]);
  });

  it("turning a comment into a note writes names; members lists everyone by id and name, no emails", async () => {
    const p = await photo();
    const c = await ok("POST", `/api/photos/${p}/comments`, KAT, { text: `That is ${await tok("Sal", SAL)}` });
    expect((await ok("POST", `/api/photos/${p}/comments/${c.id}/note`, KAT)).note).toBe("Kat said: That is @Sal");
    const members = (await ok("GET", "/api/members", SAL)).members;
    expect(members.map((m: any) => [m.id, m.name, m.me])).toEqual([
      [await uid(ELLA), "Ella", false], [await uid(KAT), "Kat", false], [await uid(OTTO), "otto", false], [await uid(SAL), "Sal", true],
    ]);
    expect(JSON.stringify(members)).not.toContain("@example.com");
  });
});
