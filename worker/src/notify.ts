// Email notifications (#18). Each user picks which kinds they want. A scheduled run builds one digest email per user
// with something new since their last one, puts it in notify_outbox, then hands waiting rows to the sender.
// No email sending is configured for this Worker yet, so the sender is the log sender: it writes the email to the
// Worker log and marks the row sent_via 'log'. To send real email, add a sender here and return it from senderFor.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import type { Env } from "./env";
import { questionsFor } from "./help";
import { familyWeek, recapLines, weekStart } from "./kudos";
import { myRequests } from "./egress";
import { notHidden } from "./visibility";

// activity_*: which kinds of activity (activity.ts) show on the Activity page and the bell; no email uses them yet
export const KINDS = ["share_request", "question", "new_photo_of_me", "family_week",
  "activity_reaction", "activity_comment", "activity_edit", "activity_face_confirmed", "activity_mention"] as const;
type Kind = (typeof KINDS)[number];
const DEFAULTS: Record<Kind, boolean> = {
  share_request: true, question: true, new_photo_of_me: false, family_week: false,
  activity_reaction: true, activity_comment: true, activity_edit: true, activity_face_confirmed: true, activity_mention: true,
};
const APP_URL = "https://recollect.family";
const WEEK = 7 * 86_400_000;

export type Email = { to: string; subject: string; text: string };
export interface Sender { name: string; send(m: Email): Promise<void> }

export const logSender: Sender = {
  name: "log",
  async send(m) { console.log(`[notify] not sent (no email sender configured): to=${m.to} subject=${JSON.stringify(m.subject)}`); },
};

/** The sender for this deployment. Only the log sender exists until Cloudflare email sending is set up. */
export const senderFor = (_env: Env): Sender => logSender;

export async function prefsOf(db: D1Database, email: string): Promise<Record<Kind, boolean>> {
  const { results } = await db.prepare("SELECT kind, enabled FROM notify_prefs WHERE email = ?").bind(email).all<{ kind: Kind; enabled: number }>();
  const out = { ...DEFAULTS };
  for (const r of results) if (r.kind in out) out[r.kind] = !!r.enabled;
  return out;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the next email to this user would say: everything new since `since` for the kinds they want; null when nothing. */
export async function buildDigest(db: D1Database, email: string, since: number, now = Date.now()): Promise<{ subject: string; text: string; items: number } | null> {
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
  if (prefs.new_photo_of_me) {
    const r = await db.prepare(
      `SELECT COUNT(DISTINCT f.photo_id) AS n FROM users u JOIN faces f ON f.person_id = u.person_id JOIN photos p ON p.id = f.photo_id
       WHERE u.email = ? AND f.status IN ('confirmed','auto') AND f.updated_at > ?
         AND p.status = 'ready' AND p.discarded = 0 AND ${notHidden("p")}`,
    ).bind(email, since).first<{ n: number }>();
    if (r?.n) {
      items += r.n;
      const me = await db.prepare("SELECT person_id FROM users WHERE email = ?").bind(email).first<{ person_id: string }>();
      lines.push(`${plural(r.n, "new photo", "new photos")} of you: ${APP_URL}/#/people/${me!.person_id}`);
    }
  }
  // the family's last week (Monday to Monday, UTC: the server has no family time zone), in the first email after it ends
  const monday = weekStart(now, 0);
  let recap = false;
  if (prefs.family_week && since < monday) {
    const r = recapLines(await familyWeek(db, monday - WEEK, monday), "Last week");
    if (r.length) { recap = true; items += 1; lines.push(`${r.join(" ")}\nLend a hand: ${APP_URL}/#/feed/all`); }
  }
  if (!items) return null;
  const text = `${lines.join("\n\n")}\n\nChoose what Recollect emails you about: ${APP_URL}/#/settings\n`;
  const subject = recap && items === 1 ? "Recollect: the family's week" : items === 1 ? "Recollect: 1 new thing for you" : `Recollect: ${items} new things for you`;
  return { subject, text, items };
}

/** Since when a user's next digest counts: their last digest, at most a week back. */
async function sinceFor(db: D1Database, email: string, now: number) {
  const last = await db.prepare("SELECT MAX(created_at) AS at FROM notify_outbox WHERE email = ?").bind(email).first<{ at: number | null }>();
  return Math.max(last?.at ?? 0, now - WEEK);
}

/** The scheduled run: queue a digest for each user with something new, then send what waits in the outbox. */
export async function runNotifications(env: Env, now: number, sender: Sender = senderFor(env)) {
  const db = env.DB;
  const { results: users } = await db.prepare("SELECT email FROM users ORDER BY email").all<{ email: string }>();
  for (const { email } of users) {
    const d = await buildDigest(db, email, await sinceFor(db, email, now), now);
    if (d) await db.prepare("INSERT INTO notify_outbox (email, subject, body, items, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(email, d.subject, d.text, d.items, now).run();
  }
  const { results: waiting } = await db.prepare("SELECT id, email, subject, body FROM notify_outbox WHERE sent_at IS NULL ORDER BY id LIMIT 200")
    .all<{ id: number; email: string; subject: string; body: string }>();
  for (const m of waiting) {
    try {
      await sender.send({ to: m.email, subject: m.subject, text: m.body });
      await db.prepare("UPDATE notify_outbox SET sent_at = ?, sent_via = ?, error = NULL WHERE id = ?").bind(Date.now(), sender.name, m.id).run();
    } catch (e) {
      await db.prepare("UPDATE notify_outbox SET error = ? WHERE id = ?").bind(String(e).slice(0, 500), m.id).run();
    }
  }
}

// ---- routes (/api/notify) ----

export const notifyApi = new Hono<HEnv>();

const prefsOut = async (c: any) => c.json({ sending: senderFor(c.env).name !== "log", prefs: await prefsOf(c.env.DB, c.get("email")) });

notifyApi.get("/", prefsOut);

notifyApi.put("/", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!b || typeof b !== "object" || !Object.keys(b).length || !Object.entries(b).every(([k, v]) => (KINDS as readonly string[]).includes(k) && typeof v === "boolean"))
    return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB;
  await db.batch(Object.entries(b).map(([k, v]) => db.prepare(
    "INSERT INTO notify_prefs (email, kind, enabled) VALUES (?, ?, ?) ON CONFLICT (email, kind) DO UPDATE SET enabled = excluded.enabled",
  ).bind(c.get("email"), k, v ? 1 : 0)));
  return prefsOut(c);
});

notifyApi.get("/preview", async (c) => {
  const email = c.get("email");
  const d = await buildDigest(c.env.DB, email, await sinceFor(c.env.DB, email, Date.now()));
  return c.json(d ? { subject: d.subject, text: d.text } : { subject: null });
});
