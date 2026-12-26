// Email notifications (#18). Each user picks which kinds they want. The scheduled run (every 10 minutes) builds at most
// one digest email per user per day, between 8 am and 9 pm in their time zone, when something is new since their last
// one, and the weekly family recap (family_week) on Sunday morning there; it puts them in notify_outbox, then hands waiting rows to the sender. A new request to join (join.ts) queues one
// email to each admin who wants those, sent by the next run. The sender is Resend when RESEND_API_KEY is set, otherwise the
// log sender, which writes the email to the Worker log and marks the row sent_via 'log'.
// Emails are text only: no photos, no thumbnails, no image links (the bucket stays private). They link into the app.
import { Hono } from "hono";
import { groupActivity, visibleEvents, type ActivityKind } from "./activity";
import type { HEnv } from "./batches";
import type { Env } from "./env";
import { questionsFor } from "./help";
import { familyWeek, recapLines } from "./kudos";
import { notFlagged } from "./visibility";
import { myRequests } from "./egress";

// activity_*: which kinds of activity (activity.ts) show on the Activity page and the bell. In-app only.
// share_request, question, family_week and email_*: every email kind is off until the user turns it on (a saved
// choice, made before these defaults changed, still stands).
// email_*: activity in the daily digest. email_join_request: admins only, on for them.
// push_*: phone notifications (push.ts); on, because subscribing a device is itself the opt-in; except push_edit, which
// would come too often to be welcome.
// The old new_photo_of_me switch (0016) became email_new_photo_of_me: a saved new_photo_of_me row still counts until
// the new switch is saved, and PUT still takes the old name.
export const KINDS = ["share_request", "question", "family_week",
  "activity_reaction", "activity_comment", "activity_edit", "activity_face_confirmed", "activity_mention",
  "email_reaction", "email_comment", "email_edit", "email_new_photo_of_me", "email_join_request", "email_mention",
  "push_reaction", "push_comment", "push_edit", "push_new_photo_of_me", "push_mention"] as const;
type Kind = (typeof KINDS)[number];
const DEFAULTS: Record<Kind, boolean> = {
  share_request: false, question: false, family_week: false,
  activity_reaction: true, activity_comment: true, activity_edit: true, activity_face_confirmed: true, activity_mention: true,
  email_reaction: false, email_comment: false, email_edit: false, email_new_photo_of_me: false, email_join_request: false, email_mention: false,
  push_reaction: true, push_comment: true, push_edit: false, push_new_photo_of_me: true, push_mention: true,
};
const LEGACY: Record<string, Kind> = { new_photo_of_me: "email_new_photo_of_me" };
/** The activity kinds each email_ or push_ switch covers (an answer is a comment; a face confirmed is a new photo of you;
 *  a mention is about you, like a comment, so it pushes by default). */
const COVERS: [string, ActivityKind[]][] = [["reaction", ["reaction"]], ["comment", ["comment", "answer"]], ["edit", ["edit"]], ["new_photo_of_me", ["face_confirmed"]], ["mention", ["mention"]]];
export const activityKinds = (prefs: Record<Kind, boolean>, via: "email" | "push") =>
  COVERS.flatMap(([k, ks]) => (prefs[`${via}_${k}` as Kind] ? ks : []));

export const APP_URL = "https://recollect.family";
const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** The digest goes out between these local hours, at most once per local day. */
const DIGEST_FROM = 8, DIGEST_UNTIL = 21;
const DIGEST_LINES = 8;

export type Email = { to: string; subject: string; text: string; key?: string };
/** A send that failed with an HTTP status; a 4xx other than 429 won't succeed on retry. */
export class SendError extends Error { constructor(message: string, readonly status: number) { super(message); } }
export interface Sender { name: string; send(m: Email): Promise<void> }

export const logSender: Sender = {
  name: "log",
  async send(m) { console.log(`[notify] not sent (no email sender configured): to=${m.to} subject=${JSON.stringify(m.subject)}`); },
};

/** Resend (recollect.family is a verified domain there). `key` (the outbox id) keeps a retry from sending twice. */
export const resendSender = (apiKey: string, from: string): Sender => ({
  name: "resend",
  async send(m) {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...(m.key ? { "Idempotency-Key": m.key } : {}) },
      body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text }),
    });
    if (!r.ok) throw new SendError(`resend ${r.status}: ${(await r.text()).slice(0, 300)}`, r.status);
  },
});

/** The sender for this deployment: Resend when its key is set, otherwise the log sender. */
export const senderFor = (env: Env): Sender =>
  env.RESEND_API_KEY ? resendSender(env.RESEND_API_KEY, env.NOTIFY_FROM || "Recollect <notify@recollect.family>") : logSender;

export async function prefsOf(db: D1Database, email: string): Promise<Record<Kind, boolean>> {
  const { results } = await db.prepare(
    "SELECT kind, enabled FROM notify_prefs WHERE email = ?1 UNION ALL SELECT ':admin', 1 FROM users WHERE email = ?1 AND role = 'admin'",
  ).bind(email).all<{ kind: string; enabled: number }>();
  const saved = new Map(results.map((r) => [r.kind, !!r.enabled]));
  const out = { ...DEFAULTS, email_join_request: saved.has(":admin") };
  if (saved.has("new_photo_of_me")) out.email_new_photo_of_me = saved.get("new_photo_of_me")!;
  for (const [k, v] of saved) if (k in out) out[k as Kind] = v;
  return out;
}

/** True when `tz` is an IANA time zone this runtime knows. */
export const zoneOk = (tz: string) => {
  if (tz.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
};

/**
 * The local day ("2026-12-26"), weekday ("Sun"), hour, and offset in getTimezoneOffset minutes (UTC minus local) at
 * `at` in `tz`.
 */
export function localTime(at: number, tz: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(at).map((p) => [p.type, p.value]));
  const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return { day: `${parts.year}-${parts.month}-${parts.day}`, weekday: parts.weekday, hour: +parts.hour, offset: Math.round((at - (at % 1000) - wall) / 60_000) };
}

/** The time zone for this user's digest: the one Settings last saved, else their newest phone's, else the family's. */
async function userTz(db: D1Database, email: string, env: Env) {
  const r = await db.prepare(
    `SELECT COALESCE((SELECT value FROM settings WHERE key = 'notify_tz:' || ?1),
                     (SELECT tz FROM push_subs WHERE email = ?1 ORDER BY created_at DESC LIMIT 1)) AS tz`,
  ).bind(email).first<{ tz: string | null }>();
  return pickTz(r?.tz, env);
}
const pickTz = (tz: string | null | undefined, env: Env) => (tz && zoneOk(tz) ? tz : env.NOTIFY_TZ && zoneOk(env.NOTIFY_TZ) ? env.NOTIFY_TZ : "UTC");

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What the next email to this user would say: everything new since `since` for the kinds they want; null when nothing.
 * `tz` (getTimezoneOffset minutes) groups activity by the user's day.
 */
export async function buildDigest(db: D1Database, email: string, since: number, now = Date.now(), tz = 0): Promise<{ subject: string; text: string; items: number } | null> {
  const prefs = await prefsOf(db, email);
  const lines: string[] = [];
  let items = 0;
  if (prefs.share_request) {
    // only the people this user decides for (linked or steward), not every request an admin could answer
    const n = (await myRequests(db, email, "member")).filter((r) => r.created_at > since).length;
    if (n) { items += n; lines.push(`${plural(n, "photo is", "photos are")} waiting for you to say whether it can be shared: ${APP_URL}/#/review/requests`); }
  }
  if (prefs.question) {
    const n = await questionsFor(db, email, since);
    if (n) { items += n; lines.push(`${plural(n, "family question is", "family questions are")} waiting for you: ${APP_URL}/#/feed/questions`); }
  }
  // activity the user asked to be emailed about, grouped and worded as the Activity page does (activity.ts decides who
  // sees what: confirmed faces only, never their own actions, never hidden or sensitive photos)
  const kinds = activityKinds(prefs, "email");
  if (kinds.length) {
    const groups = groupActivity(await visibleEvents(db, email, { after: since, limit: 200, kinds }), now, tz);
    if (groups.length) {
      items += groups.length;
      const shown = groups.slice(0, DIGEST_LINES).map((g) =>
        `- ${g.text}${g.emojis.length ? ` ${g.emojis.join(" ")}` : ""}: ${g.photo_count === 1 ? `${APP_URL}/#/photo/${g.photos[0].id}` : `${APP_URL}/#/activity`}`);
      const more = groups.length - shown.length;
      lines.push(`New on Recollect:\n${shown.join("\n")}${more > 0 ? `\n...and ${more} more` : ""}\nSee it all: ${APP_URL}/#/activity`);
    }
  }
  if (!items) return null;
  const text = `${lines.join("\n\n")}\n\nChange what you get: ${APP_URL}/#/settings\n`;
  const subject = items === 1 ? "Recollect: 1 new thing for you" : `Recollect: ${items} new things for you`;
  return { subject, text, items };
}

/**
 * The weekly family recap (family_week) for the 7 days before `now`: new photos in the album, new photos of you,
 * comments and reactions on photos of you, and what the family did (kudos.ts). Counts and words only. Null when off or
 * when there is nothing to tell.
 */
export async function buildWeekly(db: D1Database, email: string, now = Date.now()): Promise<{ subject: string; text: string; items: number } | null> {
  if (!(await prefsOf(db, email)).family_week) return null;
  const from = now - WEEK;
  const [photos, evs, week] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n FROM photos p WHERE p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notFlagged("p")}
                AND p.ready_at > ? AND p.ready_at <= ?`).bind(from, now).first<{ n: number }>(),
    visibleEvents(db, email, { after: from, before: { at: now, id: Number.MAX_SAFE_INTEGER }, limit: 2000, kinds: ["face_confirmed", "comment", "answer", "reaction"] }),
    familyWeek(db, from, now),
  ]);
  const ofMe = evs.filter((e) => e.mine);
  const tagged = new Set(ofMe.filter((e) => e.kind === "face_confirmed").map((e) => e.photo_id)).size;
  const comments = ofMe.filter((e) => e.kind === "comment" || e.kind === "answer").length;
  const reactions = ofMe.filter((e) => e.kind === "reaction").length;
  const counts = [
    photos?.n ? `- ${plural(photos.n, "new photo", "new photos")} in the family album` : "",
    tagged ? `- ${plural(tagged, "new photo", "new photos")} of you` : "",
    comments || reactions ? `- ${[comments && plural(comments, "comment", "comments"), reactions && plural(reactions, "reaction", "reactions")].filter(Boolean).join(" and ")} on photos of you` : "",
  ].filter(Boolean);
  const recap = recapLines(week, "This past week");
  if (!counts.length && !recap.length) return null;
  const text = [
    counts.length ? `Your family's week on Recollect:\n${counts.join("\n")}` : "",
    recap.join(" "),
    `Have a look: ${APP_URL}/#/feed${tagged || comments || reactions ? `\nWhat happened on photos of you: ${APP_URL}/#/activity` : ""}`,
  ].filter(Boolean).join("\n\n") + `\n\nChange what you get: ${APP_URL}/#/settings\n`;
  return { subject: "Recollect: your family's week", text, items: counts.length + (recap.length ? 1 : 0) };
}

/** Since when a user's next digest counts: their last digest, at most a week back. */
async function sinceFor(db: D1Database, email: string, now: number) {
  const last = await db.prepare("SELECT MAX(created_at) AS at FROM notify_outbox WHERE email = ? AND kind = 'digest'").bind(email).first<{ at: number | null }>();
  return Math.max(last?.at ?? 0, now - WEEK);
}

/**
 * Queue today's digest for each user who is between 8 am and 9 pm, has had none today, and has something new; and on
 * Sunday, the weekly recap for those who want it (at most one in 6 days). Only on the first run of each hour (the cron
 * runs every 10 minutes, for push): building emails is the costly part.
 */
async function queueDigests(env: Env, now: number) {
  if (new Date(now).getUTCMinutes() >= 10) return;
  const db = env.DB;
  const { results: users } = await db.prepare(
    `SELECT u.email,
            COALESCE((SELECT value FROM settings WHERE key = 'notify_tz:' || u.email),
                     (SELECT tz FROM push_subs s WHERE s.email = u.email ORDER BY s.created_at DESC LIMIT 1)) AS tz,
            (SELECT MAX(o.created_at) FROM notify_outbox o WHERE o.email = u.email AND o.kind = 'digest') AS last,
            (SELECT MAX(o.created_at) FROM notify_outbox o WHERE o.email = u.email AND o.kind = 'week') AS last_week
     FROM users u ORDER BY u.email`,
  ).all<{ email: string; tz: string | null; last: number | null; last_week: number | null }>();
  for (const u of users) {
    try { // one user's failure doesn't hold up everyone else's digest
      const tz = pickTz(u.tz, env), here = localTime(now, tz);
      if (here.hour < DIGEST_FROM || here.hour >= DIGEST_UNTIL) continue;
      if (here.weekday === "Sun" && (u.last_week === null || now - u.last_week > 6 * DAY)) {
        const w = await buildWeekly(db, u.email, now);
        if (w) await db.prepare("INSERT INTO notify_outbox (email, subject, body, items, created_at, kind) VALUES (?, ?, ?, ?, ?, 'week')")
          .bind(u.email, w.subject, w.text, w.items, now).run();
      }
      if (u.last !== null && localTime(u.last, tz).day === here.day) continue;
      const d = await buildDigest(db, u.email, Math.max(u.last ?? 0, now - WEEK), now, here.offset);
      if (d) await db.prepare("INSERT INTO notify_outbox (email, subject, body, items, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(u.email, d.subject, d.text, d.items, now).run();
    } catch (e) {
      console.log(`[notify] digest failed: ${e}`);
    }
  }
}

const clip = (s: unknown, n = 120) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
/** Text a stranger typed (a request to join), made safe to mail: no word in it can be read as a link. */
export const noLinks = (s: string) => s.split(" ").map((w) => (/:\/\/|www\.|[\w-]\.[a-z]{2,}\b/i.test(w) ? "[link removed]" : w)).join(" ");
/**
 * A new request to join (join.ts, when one is made, not when a waiting one is edited): one email to each admin who wants
 * them (email_join_request), queued now and sent by the next scheduled run. The requester's email is not in it, and
 * nothing they wrote is in the subject.
 */
export async function queueJoinEmail(db: D1Database, r: { name: string; relation: string; detail: string | null }, now = Date.now()) {
  const { results: admins } = await db.prepare("SELECT email FROM users WHERE role = 'admin' ORDER BY email").all<{ email: string }>();
  const to: string[] = [];
  for (const a of admins) if ((await prefsOf(db, a.email)).email_join_request) to.push(a.email);
  if (!to.length) return;
  // the subject carries nothing a stranger wrote; the body carries their words with anything link-like taken out
  const subject = "Someone asked to join Recollect";
  const text = `${noLinks(clip(r.name, 80))} asked to join Recollect (${noLinks(clip(r.relation, 60))}${r.detail ? `: ${noLinks(clip(r.detail))}` : ""}).\n\n` +
    `Say yes or no on the admin page: ${APP_URL}/#/admin\n\nChange what you get: ${APP_URL}/#/settings\n`;
  await db.batch(to.map((e) => db.prepare("INSERT INTO notify_outbox (email, subject, body, items, created_at, kind) VALUES (?, ?, ?, 1, ?, 'join')").bind(e, subject, text, now)));
}

/** The scheduled run: queue digests, then send what waits in the outbox (for up to two days), join emails included. */
export async function runNotifications(env: Env, now: number, sender: Sender = senderFor(env)) {
  const db = env.DB;
  await queueDigests(env, now);
  // waiting: not sent and not failed for good (sent_via 'failed:<status>')
  const { results: waiting } = await db.prepare("SELECT id, email, subject, body FROM notify_outbox WHERE sent_at IS NULL AND sent_via IS NULL AND created_at > ? ORDER BY id LIMIT 200")
    .bind(now - 2 * DAY).all<{ id: number; email: string; subject: string; body: string }>();
  for (const m of waiting) {
    try {
      try {
        await sender.send({ to: m.email, subject: m.subject, text: m.body, key: `recollect-outbox-${m.id}` });
      } catch (e) {
        // a 4xx other than 429 (bad address, rejected content) fails the same way every time: stop trying
        const permanent = e instanceof SendError && e.status >= 400 && e.status < 500 && e.status !== 429;
        await db.prepare("UPDATE notify_outbox SET error = ?, sent_via = ? WHERE id = ?")
          .bind(String(e).slice(0, 500), permanent ? `failed:${(e as SendError).status}` : null, m.id).run();
        continue;
      }
      await db.prepare("UPDATE notify_outbox SET sent_at = ?, sent_via = ?, error = NULL WHERE id = ?").bind(Date.now(), sender.name, m.id).run();
    } catch (e) {
      console.log(`[notify] outbox ${m.id}: ${e}`); // one row's failure doesn't stop the rest
    }
  }
}

// ---- routes (/api/notify) ----

export const notifyApi = new Hono<HEnv>();

const prefsOut = async (c: any) => c.json({ sending: senderFor(c.env).name !== "log", prefs: await prefsOf(c.env.DB, c.get("email")) });

notifyApi.get("/", prefsOut);

/** {kind: boolean, ...} and optionally tz: the browser's IANA time zone, for when the daily digest goes out. */
notifyApi.put("/", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!b || typeof b !== "object" || Array.isArray(b)) return c.json({ error: "invalid body" }, 400);
  const { tz, ...rest } = b;
  const prefs = Object.entries(rest).map(([k, v]) => [LEGACY[k] ?? k, v] as const);
  if ((!prefs.length && tz === undefined) || (tz !== undefined && !(typeof tz === "string" && zoneOk(tz))) ||
      !prefs.every(([k, v]) => (KINDS as readonly string[]).includes(k) && typeof v === "boolean"))
    return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB, email = c.get("email");
  await db.batch([
    ...prefs.map(([k, v]) => db.prepare(
      "INSERT INTO notify_prefs (email, kind, enabled) VALUES (?, ?, ?) ON CONFLICT (email, kind) DO UPDATE SET enabled = excluded.enabled",
    ).bind(email, k, v ? 1 : 0)),
    ...(tz === undefined ? [] : [db.prepare(
      "INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).bind(`notify_tz:${email}`, tz, email, Date.now())]),
  ]);
  return prefsOut(c);
});

notifyApi.get("/preview", async (c) => {
  const email = c.get("email"), now = Date.now();
  const d = await buildDigest(c.env.DB, email, await sinceFor(c.env.DB, email, now), now, localTime(now, await userTz(c.env.DB, email, c.env)).offset);
  return c.json(d ? { subject: d.subject, text: d.text } : { subject: null });
});
