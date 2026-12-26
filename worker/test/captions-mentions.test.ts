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
    "DELETE FROM activity; DELETE FROM comments; DELETE FROM assertions; DELETE FROM settings; DELETE FROM notify_prefs; DELETE FROM faces; DELETE FROM photos; DELETE FROM users; DELETE FROM people;",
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

  it("restores only a caption of the same photo", async () => {
    const [a, b] = [await photo(), await photo()];
    await ok("PATCH", `/api/photos/${a}`, KAT, { caption: "Picnic" });
    const id = (await ok("GET", `/api/photos/${a}/caption/history`, ELLA)).history[0].id;
    expect((await call("POST", `/api/photos/${b}/caption/restore`, ELLA, { assertion_id: id })).status).toBe(400);
    expect((await call("POST", `/api/photos/${b}/caption/restore`, ELLA, { assertion_id: "x" })).status).toBe(400);
  });
});

describe("@mentions", () => {
  it("stores the token, tells the mentioned member even when they are not in the photo, never the author or others", async () => {
    const p = await photo();
    const c = await ok("POST", `/api/photos/${p}/comments`, KAT, { text: "Ask @[Sal](SAL@example.com), not @[Kat](kat@example.com)" });
    expect(c.text).toBe("Ask @[Sal](sal@example.com), not @[Kat](kat@example.com)");
    expect(await activityRows()).toEqual([{ kind: "comment", actor_email: KAT, detail: c.id }, { kind: "mention", actor_email: KAT, detail: c.id }]);
    expect(await feed(SAL)).toMatchObject([{ kind: "mention", text: "Kat mentioned you on a photo", quote: c.text }]);
    expect(await feed(KAT)).toEqual([]);
    expect(await feed(OTTO)).toEqual([]);
    expect(await feed(ELLA)).toEqual([]);
    // deleting the comment takes the mention away
    await ok("DELETE", `/api/photos/${p}/comments/${c.id}`, KAT);
    expect(await feed(SAL)).toEqual([]);
  });

  it("only users can be mentioned; mentioning only yourself tells nobody", async () => {
    const p = await photo();
    const c = await ok("POST", `/api/photos/${p}/comments`, KAT, { text: "Hi @[Zed](zed@example.com) and @[Kat](kat@example.com)" });
    expect(c.text).toBe("Hi @Zed and @[Kat](kat@example.com)");
    expect((await activityRows()).map((r) => r.kind)).toEqual(["comment"]);
  });

  it("keeps at most 10 members per comment", async () => {
    const p = await photo();
    const many = Array.from({ length: 12 }, (_, i) => `m${i}@example.com`);
    for (const m of many) await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES (?, 'member', 0)").bind(m).run();
    const c = await ok("POST", `/api/photos/${p}/comments`, KAT, { text: many.map((m, i) => `@[M${i}](${m})`).join(" ") });
    expect(c.text.match(/@\[/g)).toHaveLength(10);
    expect(c.text.endsWith("@M10 @M11")).toBe(true);
    expect((await feed("m9@example.com")).map((i) => i.kind)).toEqual(["mention"]);
    expect(await feed("m10@example.com")).toEqual([]);
  });

  it("hidden and sensitive photos tell nobody", async () => {
    for (const o of [{ hidden: true }, { sensitive: true }]) {
      const p = await photo(o);
      await ok("POST", `/api/photos/${p}/comments`, ELLA, { text: "@[Sal](sal@example.com) look" }); // an admin can open a hidden photo
    }
    expect((await activityRows()).filter((r) => r.kind === "mention")).toHaveLength(2);
    expect(await feed(SAL)).toEqual([]);
  });

  it("turning a comment into a note writes names, not emails; members lists everyone by name", async () => {
    const p = await photo();
    const c = await ok("POST", `/api/photos/${p}/comments`, KAT, { text: "That is @[Sal](sal@example.com)" });
    expect((await ok("POST", `/api/photos/${p}/comments/${c.id}/note`, KAT)).note).toBe("Kat said: That is @Sal");
    expect((await ok("GET", "/api/members", SAL)).members.map((m: any) => [m.email, m.name])).toEqual([
      [ELLA, "Ella"], [KAT, "Kat"], [OTTO, "otto"], [SAL, "Sal"],
    ]);
  });
});
