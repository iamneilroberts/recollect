// Phone notifications (Web Push). A device subscribes from Settings (one tap; on an iPhone only in the home-screen
// app) and its subscription is kept in push_subs. The scheduled run (every 10 minutes) pushes new activity to each
// subscribed user, read with activity.ts's rules: confirmed faces only, never their own actions, never hidden or
// sensitive photos. It runs from cron rather than after each write so that there is one place that coalesces, holds
// through quiet hours, and keeps to one push an hour, and no route needs to know about push.
//   - at most one push per user per hour; everything since the last one is summed up in it;
//   - none from 9 pm to 8 am in the device's time zone: held, and the first run after 8 am sends one summary;
//   - per-kind switches push_* (notify.ts), on once a device is subscribed;
//   - the message is text only (no photos), with a link and the unread count for the app badge.
// With no VAPID keys set, nothing is sent and GET /api/push/key answers null.
import { Hono } from "hono";
import { groupActivity, unreadCount, visibleEvents, who, type Ev, type Item } from "./activity";
import type { HEnv } from "./batches";
import type { Env } from "./env";
import { activityKinds, APP_URL, localTime, prefsOf, zoneOk } from "./notify";
import { b64u, sendPush, type Vapid } from "./webpush";

const HOUR = 3_600_000;
const QUIET_FROM = 21, QUIET_UNTIL = 8;
const MAX_DEVICES = 10;
/** Push services browsers use (Apple, Google, Mozilla, Microsoft); a subscription to anywhere else is refused. */
const PUSH_HOSTS = ["push.apple.com", "fcm.googleapis.com", "push.services.mozilla.com", "notify.windows.com"];

const vapidOf = (env: Env): Vapid | null =>
  env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY
    ? { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT || APP_URL }
    : null;

const uniq = <T>(xs: T[]) => [...new Set(xs)];
const VERB: Record<string, string> = { reaction: "reacted to", comment: "commented on", edit: "added details to" };

/** The words of one push: a single Activity line as the page words it, or one line summing up several. */
export function pushMessage(items: Item[], evs: Ev[]) {
  const ids = uniq(evs.map((e) => e.photo_id));
  const url = ids.length === 1 ? `${APP_URL}/#/photo/${ids[0]}` : `${APP_URL}/#/activity`;
  if (items.length === 1) return { title: "Recollect", body: items[0].text, url };
  const actors = who(uniq(evs.map((e) => e.actor_name)));
  const noun = ids.length === 1 ? "a photo" : `${ids.length} photos`;
  const mine = ids.filter((id) => evs.some((e) => e.photo_id === id && e.mine)).length;
  const of = mine === ids.length ? "of you" : mine === 0 ? "you commented on" : "you're in or commented on";
  const kinds = uniq(evs.map((e) => (e.kind === "answer" ? "comment" : e.kind)));
  const body = kinds.length > 1 ? `${actors}: ${items.length} new things on ${noun} ${of}`
    : kinds[0] === "face_confirmed" ? `${actors} tagged you in ${noun}`
    : `${actors} ${VERB[kinds[0]]} ${noun} ${of}`;
  return { title: "Recollect", body, url };
}

/** The scheduled run: one push (or none) per subscribed user. */
export async function runPush(env: Env, now: number) {
  const vapid = vapidOf(env);
  if (!vapid) return;
  const db = env.DB;
  await db.prepare("DELETE FROM push_subs WHERE email NOT IN (SELECT email FROM users)").run();
  const { results } = await db.prepare(
    `SELECT s.email, st.through, st.last_at, (SELECT x.tz FROM push_subs x WHERE x.email = s.email ORDER BY x.created_at DESC LIMIT 1) AS tz
     FROM (SELECT DISTINCT email FROM push_subs) s LEFT JOIN push_state st ON st.email = s.email ORDER BY s.email`,
  ).all<{ email: string; through: number | null; last_at: number | null; tz: string }>();
  for (const u of results) {
    try { await pushUser(db, vapid, u, now); } catch (e) { console.log(`[push] ${e}`); }
  }
}

async function pushUser(db: D1Database, vapid: Vapid, u: { email: string; through: number | null; last_at: number | null; tz: string }, now: number) {
  if (u.last_at !== null && now - u.last_at < HOUR) return;
  const here = localTime(now, zoneOk(u.tz) ? u.tz : "UTC");
  if (here.hour >= QUIET_FROM || here.hour < QUIET_UNTIL) return; // held, not dropped: `through` stays put
  const kinds = activityKinds(await prefsOf(db, u.email), "push");
  if (!kinds.length) return;
  const evs = await visibleEvents(db, u.email, { after: u.through ?? now, limit: 200, kinds });
  if (!evs.length) return;
  const msg = { ...pushMessage(groupActivity(evs, now, here.offset), evs), badge: await unreadCount(db, u.email, here.offset, now) };
  const { results: subs } = await db.prepare("SELECT endpoint, p256dh, auth FROM push_subs WHERE email = ?").bind(u.email).all<{ endpoint: string; p256dh: string; auth: string }>();
  let sent = false;
  for (const s of subs) {
    const status = await sendPush(s, msg, vapid, now).catch((e) => { console.log(`[push] send failed: ${e}`); return 0; });
    if (status === 404 || status === 410) await db.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(s.endpoint).run(); // gone for good
    else if (status >= 200 && status < 300) {
      sent = true;
      await db.prepare("UPDATE push_subs SET last_push_at = ? WHERE endpoint = ?").bind(now, s.endpoint).run();
    } else if (status) console.log(`[push] ${new URL(s.endpoint).host} answered ${status}`);
  }
  if (sent) await db.prepare(
    "INSERT INTO push_state (email, through, last_at) VALUES (?1, ?2, ?3) ON CONFLICT (email) DO UPDATE SET through = excluded.through, last_at = excluded.last_at",
  ).bind(u.email, evs[0].at, now).run();
}

// ---- routes (/api/push) ----

export const pushApi = new Hono<HEnv>();

const okEndpoint = (v: unknown): v is string => {
  if (typeof v !== "string" || v.length > 1024) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && PUSH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch { return false; }
};
const okKey = (v: unknown, bytes: number) => {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(v)) return false;
  try { return b64u.dec(v.replace(/=+$/, "")).length === bytes; } catch { return false; }
};

/** The VAPID public key the browser subscribes with; null while push isn't set up. */
pushApi.get("/key", (c) => c.json({ key: vapidOf(c.env)?.publicKey ?? null }));

/** {endpoint, keys: {p256dh, auth}, tz}: this device, for the signed-in user. Asking again refreshes it (and makes it
 * the newest). */
pushApi.post("/subscribe", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!okEndpoint(b?.endpoint) || !okKey(b?.keys?.p256dh, 65) || !okKey(b?.keys?.auth, 16) || typeof b?.tz !== "string" || !zoneOk(b.tz))
    return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB, email = c.get("email"), now = Date.now();
  await db.batch([
    // a user's first device starts from now: nothing from before it is pushed
    db.prepare(
      `INSERT INTO push_state (email, through) VALUES (?1, ?2)
       ON CONFLICT (email) DO UPDATE SET through = excluded.through WHERE NOT EXISTS (SELECT 1 FROM push_subs WHERE email = ?1)`,
    ).bind(email, now),
    db.prepare(
      `INSERT INTO push_subs (endpoint, email, p256dh, auth, tz, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET email = excluded.email, p256dh = excluded.p256dh, auth = excluded.auth, tz = excluded.tz,
         created_at = excluded.created_at`,
    ).bind(b.endpoint, email, b.keys.p256dh, b.keys.auth, b.tz, now),
    // at most MAX_DEVICES per person: the newest (most recently subscribed or refreshed) stay
    db.prepare(
      `DELETE FROM push_subs WHERE email = ?1 AND endpoint NOT IN
         (SELECT endpoint FROM push_subs WHERE email = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2)`,
    ).bind(email, MAX_DEVICES),
  ]);
  return c.json({ ok: true });
});

/** {endpoint}: stop pushing to this device. */
pushApi.post("/unsubscribe", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (typeof b?.endpoint !== "string") return c.json({ error: "invalid body" }, 400);
  await c.env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ? AND email = ?").bind(b.endpoint, c.get("email")).run();
  return c.json({ ok: true });
});
