// Phone notifications (Web Push). A device subscribes from Settings (one tap; on an iPhone only in the home-screen
// app) and its subscription is kept in push_subs. The scheduled run (every 10 minutes) pushes new activity to each
// subscribed user, read with activity.ts's rules: confirmed faces only, never their own actions, never hidden or
// sensitive photos. It runs from cron rather than after each write so that there is one place that coalesces, holds
// through quiet hours, and keeps to one push an hour, and no route needs to know about push.
//   - at most one push per user per hour, and at most 3 per local day; everything since the last one is summed up in
//     the next; once the day's 3 are used, the rest waits for the next day;
//   - none from 9 pm to 8 am in the device's time zone: held, and the first run after 8 am sends one summary;
//   - reactions never push on their own: one evening roundup per day, at the first run from 7 pm (before 9 pm), sums
//     up the reactions since the last one ("5 people loved photos of you"); none when there were none;
//   - per-kind switches push_* (notify.ts), on once a device is subscribed (push_edit off);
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
const ROUNDUP_FROM = 19;
const PER_DAY = 3;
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
    : kinds[0] === "mention" ? `${actors} mentioned you on ${noun}`
    : `${actors} ${VERB[kinds[0]]} ${noun} ${of}`;
  return { title: "Recollect", body, url };
}

/** The evening roundup's words: one Activity line as the page words it, or how many people reacted. */
export function roundupMessage(items: Item[], evs: Ev[]) {
  const ids = uniq(evs.map((e) => e.photo_id));
  const url = ids.length === 1 ? `${APP_URL}/#/photo/${ids[0]}` : `${APP_URL}/#/activity`;
  if (items.length === 1) return { title: "Recollect", body: items[0].text, url };
  const actors = uniq(evs.map((e) => e.actor_name));
  const mine = ids.filter((id) => evs.some((e) => e.photo_id === id && e.mine)).length;
  const body = actors.length === 1 ? `${actors[0]} reacted to ${ids.length} photos ${mine === ids.length ? "of you" : "you're in or commented on"}`
    : mine === ids.length ? `${actors.length} people loved photos of you`
    : `${actors.length} people reacted to photos you're in or commented on`;
  return { title: "Recollect", body, url };
}

/** The scheduled run: one push (or none) per subscribed user. */
export async function runPush(env: Env, now: number) {
  const vapid = vapidOf(env);
  if (!vapid) return;
  const db = env.DB;
  await db.prepare("DELETE FROM push_subs WHERE email NOT IN (SELECT email FROM users)").run();
  const { results } = await db.prepare(
    `SELECT s.email, st.through, st.reacted_through, st.last_at, st.day, st.day_count, st.roundup_day,
            (SELECT x.tz FROM push_subs x WHERE x.email = s.email ORDER BY x.created_at DESC LIMIT 1) AS tz
     FROM (SELECT DISTINCT email FROM push_subs) s LEFT JOIN push_state st ON st.email = s.email ORDER BY s.email`,
  ).all<State>();
  for (const u of results) {
    try { await pushUser(db, vapid, u, now); } catch (e) { console.log(`[push] ${e}`); }
  }
}

type State = {
  email: string; tz: string; through: number | null; reacted_through: number | null; last_at: number | null;
  day: string | null; day_count: number | null; roundup_day: string | null;
};

async function pushUser(db: D1Database, vapid: Vapid, u: State, now: number) {
  if (u.last_at !== null && now - u.last_at < HOUR) return;
  const here = localTime(now, zoneOk(u.tz) ? u.tz : "UTC");
  if (here.hour >= QUIET_FROM || here.hour < QUIET_UNTIL) return; // held, not dropped: `through` stays put
  const today = u.day === here.day ? u.day_count ?? 0 : 0;
  if (today >= PER_DAY) return; // held until tomorrow
  const prefs = await prefsOf(db, u.email);
  const send = async (msg: object, set: string, args: unknown[]) => {
    if (!(await deliver(db, vapid, u.email, { ...msg, badge: await unreadCount(db, u.email, here.offset, now) }, now))) return false;
    await db.prepare(
      `INSERT INTO push_state (email, through, reacted_through, last_at, day, day_count) VALUES (?1, ?2, ?2, ?2, ?3, 1)
       ON CONFLICT (email) DO UPDATE SET last_at = ?2, day = ?3, day_count = ?4, ${set}`,
    ).bind(u.email, now, here.day, today + 1, ...args).run();
    return true;
  };

  // the evening roundup of reactions: looked at once a day, from 7 pm
  if (here.hour >= ROUNDUP_FROM && u.roundup_day !== here.day) {
    const evs = prefs.push_reaction ? await visibleEvents(db, u.email, { after: u.reacted_through ?? now, limit: 500, kinds: ["reaction"] }) : [];
    if (evs.length) {
      await send(roundupMessage(groupActivity(evs, now, here.offset), evs), "reacted_through = ?5, roundup_day = ?3", [evs[0].at]);
      return; // sent or not, one push at most per run; a failed send is tried again on the next run
    }
    await db.prepare("UPDATE push_state SET roundup_day = ? WHERE email = ?").bind(here.day, u.email).run();
  }

  const kinds = activityKinds(prefs, "push").filter((k) => k !== "reaction");
  if (!kinds.length) return;
  const evs = await visibleEvents(db, u.email, { after: u.through ?? now, limit: 200, kinds });
  if (evs.length) await send(pushMessage(groupActivity(evs, now, here.offset), evs), "through = ?5", [evs[0].at]);
}

/** One message to each of this user's devices; true when at least one push service took it. */
async function deliver(db: D1Database, vapid: Vapid, email: string, msg: object, now: number) {
  const { results: subs } = await db.prepare("SELECT endpoint, p256dh, auth FROM push_subs WHERE email = ?").bind(email).all<{ endpoint: string; p256dh: string; auth: string }>();
  let sent = false;
  for (const s of subs) {
    const status = await sendPush(s, msg, vapid, now).catch((e) => { console.log(`[push] send failed: ${e}`); return 0; });
    if (status === 404 || status === 410) await db.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(s.endpoint).run(); // gone for good
    else if (status >= 200 && status < 300) {
      sent = true;
      await db.prepare("UPDATE push_subs SET last_push_at = ? WHERE endpoint = ?").bind(now, s.endpoint).run();
    } else if (status) console.log(`[push] ${new URL(s.endpoint).host} answered ${status}`);
  }
  return sent;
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
      `INSERT INTO push_state (email, through, reacted_through) VALUES (?1, ?2, ?2)
       ON CONFLICT (email) DO UPDATE SET through = excluded.through, reacted_through = excluded.reacted_through
       WHERE NOT EXISTS (SELECT 1 FROM push_subs WHERE email = ?1)`,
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
