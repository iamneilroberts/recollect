// Activity (migration 0036): what family members did to photos of you, for the Activity page and the unread bell.
// Each route that does a person action writes one row per photo (logActivity, logEdits, logFaces) in the same batch
// as the write. Who sees a row is decided here, when it is read:
//   - the photo has a confirmed face of your linked person, or you commented on it before the event; a face_confirmed
//     row only ever goes to the person it confirmed (and only while that face is still confirmed as them);
//   - you are not the one who did it;
//   - the photo is ready, kept, and neither hidden nor sensitive (notFlagged): hidden and sensitive photos produce
//     nothing for anyone, not even a count, whoever hid them.
// The email digest and phone push (a later lane) can read the same rows with visibleEvents + groupActivity.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { MEMBER, NAME } from "./goals";
import { tzOf } from "./help";
import { prefsOf } from "./notify";
import { notFlagged } from "./visibility";
import { plainMentions } from "./mentions";

export const ACTIVITY_KINDS = ["reaction", "comment", "edit", "face_confirmed", "answer", "mention"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
/** Which notify_prefs switch turns each kind on or off (Settings, "Show in Activity"). */
const PREF: Record<ActivityKind, "activity_reaction" | "activity_comment" | "activity_edit" | "activity_face_confirmed" | "activity_mention"> = {
  reaction: "activity_reaction", comment: "activity_comment", answer: "activity_comment", edit: "activity_edit", face_confirmed: "activity_face_confirmed",
  mention: "activity_mention",
};
/** The fields whose edit by a person is an event, and the word the page uses for each. */
const EDIT_FIELD: Record<string, string> = { caption: "caption", date_earliest: "date", date_latest: "date", place: "place" };

const INSERT = "INSERT INTO activity (at, actor_email, kind, photo_id, person_id, detail)";

/** Statement: one person action on one photo. */
export const logActivity = (db: D1Database, email: string, kind: ActivityKind, photoId: string, detail: string | null = null, at = Date.now()) =>
  db.prepare(`${INSERT} VALUES (?, ?, ?, ?, NULL, ?)`).bind(at, email, kind, photoId, detail);

/** Statements (none or one): an edit event per photo when a person writes caption, a date or place; other fields are not events. */
export const logEdits = (db: D1Database, email: string, field: string, photoIds: string[], at = Date.now()) =>
  EDIT_FIELD[field] && photoIds.length
    ? [db.prepare(`${INSERT} SELECT ?1, ?2, 'edit', value, NULL, ?3 FROM json_each(?4)`).bind(at, email, EDIT_FIELD[field], JSON.stringify(photoIds))]
    : [];

/**
 * Statement: a face_confirmed event for each of these faces that this person confirmed at `at`. Put it after the
 * confirming write in the same batch; a face that was already confirmed (other confirmed_at) adds nothing.
 */
export const logFaces = (db: D1Database, email: string, faceIds: string[], at: number) =>
  db.prepare(
    `${INSERT} SELECT ?1, ?2, 'face_confirmed', photo_id, person_id, id FROM faces
     WHERE id IN (SELECT value FROM json_each(?3)) AND status = 'confirmed' AND person_id IS NOT NULL AND confirmed_by = ?2 AND confirmed_at = ?1`,
  ).bind(at, email, JSON.stringify(faceIds));

export type Ev = {
  id: number; at: number; actor_email: string; actor_name: string; kind: ActivityKind; photo_id: string; person_id: string | null;
  detail: string | null; copies_v: number; rotation: number; mine: number; quote: string | null;
};

/** ?2 (the user's person) is confirmed in the event's photo. */
const IN_PHOTO = "(?2 IS NOT NULL AND EXISTS (SELECT 1 FROM faces mf WHERE mf.photo_id = a.photo_id AND mf.person_id = ?2 AND mf.status = 'confirmed'))";

/** The comment a.detail mentions this user (comment_mentions, 0040: only the members the server checked). A mention row
 * goes only to them, whether or not they are in the photo or commented on it; the photo rules (ready, kept, not hidden
 * or sensitive) still apply. */
const MENTIONED = "EXISTS (SELECT 1 FROM comment_mentions cm JOIN users mu ON mu.id = cm.user_id WHERE cm.comment_id = a.detail AND mu.email = ?1)";

/** A place in the newest-first order: events strictly older than it come next. Ties on `at` (one bulk action stamps
 * every row with the same time) are broken by id. */
export type Cursor = { at: number; id: number };

/**
 * The events this user may see, newest first: after `after` (an at) and before `before`, at most `limit`, only the
 * kinds they keep on in Activity, or only `kinds` when given (email and push have their own switches, notify.ts).
 */
export async function visibleEvents(db: D1Database, email: string, o: { before?: Cursor; after?: number; limit: number; kinds?: readonly ActivityKind[] }): Promise<Ev[]> {
  const [me, prefs] = await Promise.all([
    db.prepare("SELECT person_id FROM users WHERE email = ?").bind(email).first<{ person_id: string | null }>(),
    o.kinds ? null : prefsOf(db, email),
  ]);
  const kinds = o.kinds ?? ACTIVITY_KINDS.filter((k) => prefs![PREF[k]]);
  if (!me || !kinds.length) return [];
  const { results } = await db.prepare(
    `SELECT a.id, a.at, a.actor_email, ${NAME} AS actor_name, a.kind, a.photo_id, a.person_id, a.detail, p.copies_v, p.rotation, ${IN_PHOTO} AS mine,
            CASE WHEN a.kind IN ('comment', 'mention') THEN (SELECT qc.text FROM comments qc WHERE qc.id = a.detail) END AS quote
     FROM activity a JOIN photos p ON p.id = a.photo_id ${MEMBER("a.actor_email")}
     WHERE a.actor_email != ?1 AND a.kind IN (SELECT value FROM json_each(?3)) AND (a.at < ?4 OR (a.at = ?4 AND a.id < ?7)) AND a.at > ?5
       AND p.status = 'ready' AND p.discarded = 0 AND ${notFlagged("p")}
       AND CASE WHEN a.kind = 'face_confirmed' THEN a.person_id IS ?2 AND ${IN_PHOTO}
           WHEN a.kind = 'mention' THEN ${MENTIONED}
           -- a comment that mentions you is one line ("mentioned you"), not two, while mentions are on for this list
           WHEN a.kind = 'comment' AND 'mention' IN (SELECT value FROM json_each(?3)) AND ${MENTIONED} THEN 0
           ELSE ${IN_PHOTO} OR EXISTS (SELECT 1 FROM comments mc WHERE mc.photo_id = a.photo_id AND mc.author = ?1 AND mc.created_at <= a.at) END
     ORDER BY a.at DESC, a.id DESC LIMIT ?6`,
  ).bind(email, me.person_id, JSON.stringify(kinds), o.before?.at ?? Number.MAX_SAFE_INTEGER, o.after ?? -1, o.limit, o.before?.id ?? Number.MAX_SAFE_INTEGER).all<Ev>();
  return results.map((e) => (e.quote ? { ...e, quote: plainMentions(e.quote) } : e)); // no mention tokens leave here
}

export type Item = {
  key: string; kind: ActivityKind; at: number; unread: boolean; text: string;
  quote: string | null; emojis: string[]; actors: string[]; person_id: string | null;
  photos: { id: string; copies_v: number; rotation: number }[]; photo_count: number;
};

const DAY = 86_400_000;
const uniq = <T>(xs: T[]) => [...new Set(xs)];
export const who = (n: string[]) => (n.length === 1 ? n[0] : n.length === 2 ? `${n[0]} and ${n[1]}` : `${n[0]} and ${n.length - 1} others`);
const and = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/**
 * Coalesce events (newest first) into lines, per day in the user's time zone (`tz`: getTimezoneOffset minutes):
 * reactions and comments on one photo by several people; one person's reactions or comments on several photos; one
 * person's edits; every new photo of you. Each line is newer than `seen` or not. A group cut by a page boundary shows
 * as two lines, one on each page.
 */
export function groupActivity(evs: Ev[], seen: number, tz = 0): Item[] {
  const day = (at: number) => Math.floor((at - tz * 60_000) / DAY);
  const perPhoto = (k: ActivityKind) => k === "reaction" || k === "comment";
  const push = (m: Map<string, Ev[]>, k: string, e: Ev[]) => m.set(k, [...(m.get(k) ?? []), ...e]);
  const first = new Map<string, Ev[]>();
  for (const e of evs)
    push(first, `${e.kind}|${day(e.at)}|${perPhoto(e.kind) ? `p${e.photo_id}` : e.kind === "face_confirmed" ? "" : `a${e.actor_email}`}`, [e]);
  // one person on several photos the same day reads as one line ("Kat commented on 2 photos of you")
  const groups = new Map<string, Ev[]>();
  for (const [k, g] of first) {
    const solo = perPhoto(g[0].kind) && uniq(g.map((e) => e.actor_email)).length === 1;
    push(groups, solo ? `${g[0].kind}|${day(g[0].at)}|a${g[0].actor_email}` : k, g);
  }
  const items: Item[] = [];
  for (const g0 of groups.values()) {
    const g = [...g0].sort((a, b) => b.at - a.at || b.id - a.id);
    const kind = g[0].kind;
    const actors = uniq(g.map((e) => e.actor_name));
    const ids = uniq(g.map((e) => e.photo_id));
    const mine = ids.filter((id) => g.some((e) => e.photo_id === id && e.mine)).length;
    const noun = ids.length === 1 ? "a photo" : `${ids.length} photos`;
    const of = mine === ids.length ? `${noun} of you` : mine === 0 ? `${noun} you commented on` : `${noun} you're in or commented on`;
    const fields = ["caption", "date", "place"].filter((f) => g.some((e) => e.detail === f));
    const looks = ([["adjust", "adjusted"], ["crop", "cropped"], ["revert", "undid edits to"]] as const).filter(([d]) => g.some((e) => e.detail === d)).map(([, w]) => w);
    const text =
      kind === "reaction" ? `${who(actors)} reacted to ${of}`
      : kind === "comment" ? `${who(actors)} commented on ${of}`
      : kind === "edit" ? (fields.length ? `${who(actors)} updated the ${and(fields)} of ${of}${looks.length ? ` and ${and(looks)} it` : ""}` : `${who(actors)} ${and(looks)} ${of}`)
      : kind === "answer" ? `${who(actors)} answered a question about ${of}`
      : kind === "mention" ? `${who(actors)} mentioned you on ${noun}`
      : ids.length === 1 ? `${who(actors)} tagged you in a photo` : `${ids.length} new photos of you, tagged by ${who(actors)}`;
    items.push({
      key: `${kind}:${g[0].id}`, // the group's newest event: unique across pages, and no email leaves the server
      kind, at: g[0].at, unread: g[0].at > seen, text,
      quote: (kind === "comment" || kind === "mention") && g.length === 1 && g[0].quote ? g[0].quote.slice(0, 200) : null,
      emojis: kind === "reaction" ? uniq(g.map((e) => e.detail ?? "")).filter(Boolean) : [],
      actors, person_id: kind === "face_confirmed" ? g[0].person_id : null,
      photos: ids.slice(0, 12).map((id) => { const e = g.find((x) => x.photo_id === id)!; return { id, copies_v: e.copies_v, rotation: e.rotation }; }),
      photo_count: ids.length,
    });
  }
  return items.sort((a, b) => b.at - a.at);
}

const seenKey = (email: string) => `activity_seen:${email}`;
const seenOf = async (db: D1Database, email: string) =>
  Number((await db.prepare("SELECT value FROM settings WHERE key = ?").bind(seenKey(email)).first<{ value: string }>())?.value ?? 0);

const COUNT_WINDOW = 30 * 86_400_000;

/** How many lines of the Activity page are newer than the user's last look, counting the last 30 days at most (and at
 * most 500 events), so someone who never opened Activity doesn't read the whole table. The bell shows 99+ past 99. */
export async function unreadCount(db: D1Database, email: string, tz = 0, now = Date.now()) {
  const seen = await seenOf(db, email);
  return groupActivity(await visibleEvents(db, email, { after: Math.max(seen, now - COUNT_WINDOW), limit: 500 }), seen, tz).length;
}

// ---- routes (/api/activity) ----

export const activityApi = new Hono<HEnv>();
const PAGE = 200;

/** ?before=<at>:<id>&tz=<minutes>: grouped lines, newest first; `next` is the before= for the page after, or null. */
activityApi.get("/", async (c) => {
  const db = c.env.DB, email = c.get("email"), tz = tzOf(c.req.query("tz"));
  const b = c.req.query("before"), m = b === undefined ? null : /^(\d{1,16}):(\d{1,16})$/.exec(b);
  if (tz === null || (b !== undefined && !m)) return c.json({ error: "invalid query" }, 400);
  const before = m ? { at: Number(m[1]), id: Number(m[2]) } : undefined;
  const [seen, evs] = await Promise.all([seenOf(db, email), visibleEvents(db, email, { before, limit: PAGE })]);
  const last = evs[evs.length - 1];
  return c.json({ seen, items: groupActivity(evs, seen, tz), next: evs.length === PAGE ? `${last.at}:${last.id}` : null });
});

activityApi.get("/count", async (c) => {
  const tz = tzOf(c.req.query("tz"));
  if (tz === null) return c.json({ error: "invalid query" }, 400);
  return c.json({ unread: await unreadCount(c.env.DB, c.get("email"), tz) });
});

/** {at}: the newest event time the user has seen. Never moves back, never past now (as home_seen does). */
activityApi.post("/seen", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!Number.isInteger(b?.at) || b.at < 0) return c.json({ error: "invalid body" }, 400);
  const email = c.get("email"), now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (key) DO UPDATE SET value = CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT), updated_at = excluded.updated_at`,
  ).bind(seenKey(email), String(Math.min(b.at, now)), email, now).run();
  return c.json({ ok: true });
});
