// Lane N: scanner control from the app (#2), the station's status (#1), flatbed scans (#3).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import app from "../src/index";
import { RATE_MAX } from "../src/scanner";

const TEAM = "https://test.cloudflareaccess.com";
const E = env as any;
let good: CryptoKeyPair;

beforeAll(async () => {
  good = (await generateKeyPair("RS256", { extractable: true })) as CryptoKeyPair;
  const jwk: JWK = { ...(await exportJWK(good.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    return realFetch(input as any, init);
  });
});

beforeEach(async () => {
  await E.DB.exec("DELETE FROM jobs; DELETE FROM scanner_status; DELETE FROM users;");
  await E.DB.prepare("INSERT INTO users (email, role, created_at) VALUES ('neil@example.com', 'admin', 0), ('kat@example.com', 'member', 0)").run();
});

const jwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("test-aud").setIssuedAt().setExpirationTime("5m").sign(good.privateKey);
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`https://x.test${path}`, init), E);
const asUser = async (email = "kat@example.com") => ({ "Cf-Access-Jwt-Assertion": await jwt({ email }) });
const asAgent = async () => ({ "Cf-Access-Jwt-Assertion": await jwt({ common_name: "agent-client.access" }), Authorization: "Bearer test-agent-key" });
const json = (h: Record<string, string>, body: unknown) => ({ method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify(body) });

const send = async (body: unknown, email?: string) => call("/api/scanner/commands", json(await asUser(email), body));
const view = async () => (await (await call("/api/scanner", { headers: await asUser() })).json()) as any;
const report = async (status: unknown) => call("/agent/scanner/status", json(await asAgent(), status));
const STATUS = { loop: "running", state: "waiting", resolution: 300, last_scan_at: 1_700_000_000_000, scans: 12, error: null, flatbed: { configured: false, film: false } };
async function claim() {
  const r = await call("/agent/jobs/next", json(await asAgent(), { kinds: ["scanner"] }));
  return ((await r.json()) as any).job as { id: string; payload: any; claim_token: string } | null;
}

describe("scanner commands", () => {
  it("a member's command is queued as a scanner job the homelab claims", async () => {
    expect((await send({ command: "start" })).status).toBe(200);
    expect((await view()).commands).toMatchObject([{ command: "start", state: "queued", by: "kat@example.com" }]);
    const j = (await claim())!;
    expect(j.payload).toMatchObject({ command: "start", args: {}, by: "kat@example.com" });
    const r = await call(`/agent/jobs/${j.id}/result`, json(await asAgent(), { claim_token: j.claim_token, result: { message: "started", status: STATUS } }));
    expect(r.status).toBe(200);
    const v = await view();
    expect(v.commands[0].state).toBe("done");
    expect(v.station).toMatchObject({ loop: "running", state: "waiting", scans: 12, online: true });
  });

  it("only allowlisted commands and values are accepted", async () => {
    for (const bad of [
      { command: "rm -rf /" },
      { command: "start", unit: "evil.service" },
      { command: "settings", resolution: 1200 },
      { command: "settings", resolution: "600; reboot" },
      { command: "flatbed", source: "adf" },
      { command: "flatbed", mode: "lineart" },
      { command: "back", on: "yes" },
      [],
      null,
    ]) expect((await send(bad)).status).toBe(400);
    expect((await view()).commands).toEqual([]);
  });

  it("needs a signed-in member", async () => {
    expect((await call("/api/scanner/commands", json({}, { command: "stop" }))).status).toBe(401);
    expect((await send({ command: "stop" }, "stranger@example.com")).status).toBe(403);
  });

  it(`a member may send ${RATE_MAX} commands in five minutes`, async () => {
    for (let i = 0; i < RATE_MAX; i++) expect((await send({ command: i % 2 ? "start" : "stop" })).status).toBe(200);
    expect((await send({ command: "start" })).status).toBe(429);
    expect((await send({ command: "start" }, "neil@example.com")).status).toBe(200); // per member
  });

  it("a newer start or stop replaces one still waiting; a running one is left alone", async () => {
    await send({ command: "start" });
    const running = (await claim())!;
    await send({ command: "stop" });
    await send({ command: "settings", resolution: 600 });
    await send({ command: "start" });
    const rows = (await E.DB.prepare("SELECT status, json_extract(payload, '$.command') AS c, error FROM jobs ORDER BY created_at, id").all()).results;
    expect(rows).toEqual([
      { status: "running", c: "start", error: null },
      { status: "failed", c: "stop", error: "replaced by a newer command" },
      { status: "queued", c: "settings", error: null },
      { status: "queued", c: "start", error: null },
    ]);
    expect(running.id).toBeTruthy();
  });

  it("a flatbed scan needs a flatbed on the homelab, and one at a time", async () => {
    expect((await send({ command: "flatbed" })).status).toBe(409);
    await report({ ...STATUS, flatbed: { configured: true, film: false } });
    expect((await send({ command: "flatbed", source: "film" })).status).toBe(409);
    expect((await send({ command: "flatbed", resolution: 1200, mode: "gray" })).status).toBe(200);
    expect((await send({ command: "flatbed" })).status).toBe(409);
    expect((await claim())!.payload.args).toEqual({ source: "flatbed", resolution: 1200, mode: "gray" });
  });

  it("an invalid result fails the job", async () => {
    await send({ command: "stop" });
    const j = (await claim())!;
    const r = await call(`/agent/jobs/${j.id}/result`, json(await asAgent(), { claim_token: j.claim_token, result: { status: { loop: "exploded" } } }));
    expect(r.status).toBe(400);
    expect((await view()).commands[0].state).toBe("failed");
  });
});

describe("scanner commands that wait", () => {
  it("a command not picked up in 15 minutes is dropped", async () => {
    await send({ command: "start" });
    await E.DB.prepare("UPDATE jobs SET created_at = created_at - 16 * 60000").run();
    expect((await view()).commands[0]).toMatchObject({ state: "failed", error: "the homelab did not pick it up in time" });
  });

  it("a scanner command whose heartbeat stopped fails instead of running again", async () => {
    await report({ ...STATUS, flatbed: { configured: true, film: false } });
    await send({ command: "flatbed" });
    await claim();
    await E.DB.prepare("UPDATE jobs SET heartbeat_at = heartbeat_at - 10 * 60000").run();
    expect(await claim()).toBeNull();
    expect((await view()).commands[0]).toMatchObject({ state: "failed", error: "heartbeat lost" });
  });
});

describe("station status", () => {
  it("only known values are stored; an error is trimmed and capped", async () => {
    expect((await report({ ...STATUS, loop: "rebooting" })).status).toBe(400);
    expect((await report({ ...STATUS, state: "jam", error: "  " + "x".repeat(400), extra: "dropped", resolution: 4800 })).status).toBe(200);
    const s = (await view()).station;
    expect(s.error).toHaveLength(300);
    expect(s.resolution).toBeNull();
    expect(s.extra).toBeUndefined();
  });

  it("is homelab only", async () => {
    expect((await call("/agent/scanner/status", json(await asUser(), STATUS))).status).toBe(401);
  });
});
