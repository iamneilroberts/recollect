// Scanner control from the app (#2), with the station's status (#1) and the flatbed (#3). The browser never talks to
// the homelab: a member's command becomes a 'scanner' job, recollectd claims it, applies it to the scan station
// (the scan-loop unit, its settings file, or a flatbed scan) and reports the station's status back.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { newId } from "./ulid";

const STATION = "main";
/** Commands one member may send in RATE_WINDOW_MS. */
export const RATE_MAX = 10;
const RATE_WINDOW_MS = 5 * 60_000;
/** A command the homelab has not picked up in this long is dropped, so the app does not wait for it forever. */
const EXPIRE_MS = 15 * 60_000;
const expire = (db: D1Database, now = Date.now()) =>
  db.prepare("UPDATE jobs SET status = 'failed', error = 'the homelab did not pick it up in time', updated_at = ? WHERE kind = 'scanner' AND status = 'queued' AND created_at < ?")
    .bind(now, now - EXPIRE_MS).run();
/** The station counts as online when it reported this recently (it reports every minute). */
const ONLINE_MS = 3 * 60_000;

/** Every command the app may send, and the only values each may carry. */
const SHEETFED_DPI = [300, 600]; // what the Z300 backend offers
const FLATBED_DPI = [300, 600, 1200, 2400];
type Cmd = { command: "start" | "stop" | "settings" | "flatbed" | "back"; args: Record<string, string | number | boolean> };

export function parseCommand(b: any): Cmd | string {
  if (!b || typeof b !== "object" || Array.isArray(b)) return "invalid body";
  const keys = Object.keys(b);
  const only = (...ok: string[]) => keys.every((k) => k === "command" || ok.includes(k));
  switch (b.command) {
    case "start":
    case "stop":
      return only() ? { command: b.command, args: {} } : "unexpected field";
    case "settings":
      if (!only("resolution")) return "unexpected field";
      return SHEETFED_DPI.includes(b.resolution) ? { command: "settings", args: { resolution: b.resolution } } : "resolution must be 300 or 600";
    case "back": // "next scan is the back of the last one" (#4): one scan, then it turns itself off
      if (!only("on")) return "unexpected field";
      return typeof b.on === "boolean" ? { command: "back", args: { on: b.on } } : "on must be true or false";
    case "flatbed": {
      if (!only("source", "resolution", "mode")) return "unexpected field";
      const source = b.source ?? "flatbed", mode = b.mode ?? "color", resolution = b.resolution ?? (source === "film" ? 2400 : 600);
      if (!["flatbed", "film"].includes(source)) return "source must be flatbed or film";
      if (!["color", "gray"].includes(mode)) return "mode must be color or gray";
      if (!FLATBED_DPI.includes(resolution)) return "resolution must be 300, 600, 1200 or 2400";
      return { command: "flatbed", args: { source, resolution, mode } };
    }
    default:
      return "unknown command";
  }
}

const LOOPS = ["running", "stopped", "failed", "unknown"];
const STATES = ["waiting", "scanning", "misfeed", "jam", "no_scanner", "error", "unknown"];
export type Status = {
  loop: string; state: string; resolution: number | null; last_scan_at: number | null; scans: number | null;
  error: string | null; error_at: number | null; flatbed: { configured: boolean; film: boolean }; next_back: boolean;
};

/** The station's report, cleaned, or null when it is not one. Only known values are kept. */
export function cleanStatus(s: any): Status | null {
  if (!s || typeof s !== "object" || !LOOPS.includes(s.loop) || !STATES.includes(s.state)) return null;
  const int = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null);
  return {
    loop: s.loop,
    state: s.state,
    resolution: SHEETFED_DPI.includes(s.resolution) ? s.resolution : null,
    last_scan_at: int(s.last_scan_at),
    scans: int(s.scans),
    error: typeof s.error === "string" && s.error.trim() ? s.error.trim().slice(0, 300) : null,
    error_at: int(s.error_at),
    flatbed: { configured: s.flatbed?.configured === true, film: s.flatbed?.configured === true && s.flatbed?.film === true },
    next_back: s.next_back === true,
  };
}

export const saveStatus = (db: D1Database, s: Status, now = Date.now()) =>
  db.prepare(
    `INSERT INTO scanner_status (station, status, reported_at) VALUES (?, ?, ?)
     ON CONFLICT (station) DO UPDATE SET status = excluded.status, reported_at = excluded.reported_at`,
  ).bind(STATION, JSON.stringify(s), now);

async function loadStatus(db: D1Database) {
  const r = await db.prepare("SELECT status, reported_at FROM scanner_status WHERE station = ?").bind(STATION).first<{ status: string; reported_at: number }>();
  return r ? { ...(JSON.parse(r.status) as Status), reported_at: r.reported_at, online: Date.now() - r.reported_at < ONLINE_MS } : null;
}

// ---- browser (/api), members only (every /api route needs a signed-in member) ----

export const scannerApi = new Hono<HEnv>();

/** The station's last report and the latest commands with where each one is. */
scannerApi.get("/scanner", async (c) => {
  await expire(c.env.DB);
  const { results } = await c.env.DB.prepare(
    "SELECT id, status, payload, error, created_at FROM jobs WHERE kind = 'scanner' ORDER BY created_at DESC, id DESC LIMIT 5",
  ).all<{ id: string; status: string; payload: string; error: string | null; created_at: number }>();
  return c.json({
    station: await loadStatus(c.env.DB),
    commands: results.map((r) => {
      const p = JSON.parse(r.payload);
      return { id: r.id, command: p.command, args: p.args, by: p.by, state: r.status, error: r.status === "failed" ? r.error : null, created_at: r.created_at };
    }),
  });
});

scannerApi.post("/scanner/commands", async (c) => {
  const cmd = parseCommand(await c.req.json().catch(() => null));
  if (typeof cmd === "string") return c.json({ error: cmd }, 400);
  const db = c.env.DB, email = c.get("email"), now = Date.now();
  await expire(db, now);
  const used = await db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'scanner' AND json_extract(payload, '$.by') = ? AND created_at > ?")
    .bind(email, now - RATE_WINDOW_MS).first<{ n: number }>();
  if ((used?.n ?? 0) >= RATE_MAX) return c.json({ error: "too many scanner commands just now; wait a few minutes" }, 429);

  if (cmd.command === "flatbed") {
    const st = await loadStatus(db);
    if (!st?.flatbed.configured) return c.json({ error: "no flatbed scanner is set up on the homelab" }, 409);
    if (cmd.args.source === "film" && !st.flatbed.film) return c.json({ error: "the flatbed has no film unit set up" }, 409);
    const busy = await db.prepare("SELECT 1 FROM jobs WHERE kind = 'scanner' AND status IN ('queued','running') AND json_extract(payload, '$.command') = 'flatbed'").first();
    if (busy) return c.json({ error: "a flatbed scan is already waiting or running" }, 409);
  }
  // the newest start/stop or settings wins: an older one still waiting is dropped, so a homelab that was off does not
  // replay a string of stale commands when it comes back
  const group = cmd.command === "start" || cmd.command === "stop" ? ["start", "stop"] : cmd.command === "flatbed" ? [] : [cmd.command];
  const id = newId();
  await db.batch([
    ...(group.length
      ? [db.prepare(
          `UPDATE jobs SET status = 'failed', error = 'replaced by a newer command', updated_at = ?
           WHERE kind = 'scanner' AND status = 'queued' AND json_extract(payload, '$.command') IN (SELECT value FROM json_each(?))`,
        ).bind(now, JSON.stringify(group))]
      : []),
    db.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'scanner', 'queued', ?, ?, ?)")
      .bind(id, JSON.stringify({ command: cmd.command, args: cmd.args, by: email, at: now }), now, now),
  ]);
  return c.json({ id, state: "queued" });
});

// ---- homelab (/agent) ----

export const scannerAgent = new Hono<HEnv>();

scannerAgent.post("/scanner/status", async (c) => {
  const s = cleanStatus(await c.req.json().catch(() => null));
  if (!s) return c.json({ error: "invalid status" }, 400);
  await saveStatus(c.env.DB, s).run();
  return c.json({ ok: true });
});

/** A 'scanner' job's result: {message?, status?}. The status, when valid, is stored as the station's report. */
export function scannerResult(r: any): { message: string | null; status: Status | null } | null {
  if (!r || typeof r !== "object") return null;
  if (r.message !== undefined && typeof r.message !== "string") return null;
  const status = r.status === undefined ? null : cleanStatus(r.status);
  if (r.status !== undefined && !status) return null;
  return { message: r.message ? r.message.slice(0, 300) : null, status };
}
