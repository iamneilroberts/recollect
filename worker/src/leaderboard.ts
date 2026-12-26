// The leaderboard: who helped most this week, this month or ever, per kind of help, plus badges and how close the next
// one is. Built on kudos' counts (tallies) and badge rules, but stricter than the family's week in kudos, so the two can
// differ: here work on discarded, hidden or sensitive photos does not count, a person named on a photo counts once
// however many boxes were drawn, and answering one's own question does not count.
// Friendly, not a contest: only people above zero are ranked, only the top 10 show, and you always see your own place.
// Only people's actions count: faces a person confirmed (never auto-tags), dates and places a person typed or said yes
// to, captions a person typed, answers, comments, reactions, and photos a person added (uploaded, or scanned into a batch
// they started). Machines and removed accounts never score: only current accounts are ranked.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { tzOf } from "./help";
import { BADGES, KNOW, NEED, TYPED, award, progress, shownPhoto, tallies, weekStart, type Tally } from "./kudos";
import { notFlagged } from "./visibility";

const MIN = 60_000;
/** Scores are cached per period this long (per Worker instance): the all-time board reads every confirmed face. */
const TTL = 3 * MIN;
const WEEK = 7 * 24 * 60 * MIN;
const TOP = 10;

export const CATEGORIES = [
  { id: "faces", title: "Faces named", about: "Every face you name helps everyone find photos of that person. A face you name from memory counts 3 points; a yes to a suggestion counts 1." },
  { id: "dates", title: "Dates and places", about: "Dates and places put photos on the family's timeline and map. One for a photo that had none counts 3 points; anything else you add or say yes to counts 1." },
  { id: "questions", title: "Questions answered", about: "Each answer settles something the family, or Recollect, wondered about a photo. One point per answer to someone else's question." },
  { id: "captions", title: "Captions", about: "A caption keeps the story behind a photo for everyone who sees it later. One point per photo you write a caption for." },
  { id: "talk", title: "Comments and reactions", about: "Comments and reactions keep the family talking about the photos. One point per photo you comment on, and one per photo you react to." },
  { id: "scans", title: "Photos added", about: "Every photo you upload or scan is one more the family can see and help with. One point per photo." },
] as const;
type CatId = (typeof CATEGORIES)[number]["id"];
type Entry = { score: number; detail?: string };
type Scores = Record<CatId, Map<string, Entry>>;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Per category, each person's points for [from, to). */
async function compute(db: D1Database, from: number, to: number): Promise<Scores> {
  const [{ by }, captions, talk, scans] = await Promise.all([
    tallies(db, from, to, true),
    db.prepare(
      `SELECT a.created_by AS email, COUNT(DISTINCT a.subject_id) AS n FROM assertions a
       WHERE ${TYPED} AND a.field = 'caption' AND trim(a.value, '" ') != '' AND a.created_at >= ?1 AND a.created_at < ?2 AND a.created_by IS NOT NULL
         AND ${shownPhoto("a.subject_id")}
       GROUP BY a.created_by`,
    ).bind(from, to).all<{ email: string; n: number }>(),
    db.prepare(
      `SELECT email, SUM(n) AS n, SUM(c) AS c FROM (
         SELECT author AS email, COUNT(DISTINCT photo_id) AS n, COUNT(DISTINCT photo_id) AS c FROM comments
         WHERE created_at >= ?1 AND created_at < ?2 AND ${shownPhoto("comments.photo_id")} GROUP BY author
         UNION ALL
         SELECT email, COUNT(DISTINCT photo_id), 0 FROM reactions
         WHERE created_at >= ?1 AND created_at < ?2 AND ${shownPhoto("reactions.photo_id")} GROUP BY email)
       GROUP BY email`,
    ).bind(from, to).all<{ email: string; n: number; c: number }>(),
    // added_by (0042): uploads, folder imports and homelab scans alike. A scan's front only (its back is part of the
    // same print). "+" keeps the planner on photos_added_at, not photos_status_ready_at.
    db.prepare(
      `SELECT p.added_by AS email, COUNT(*) AS n FROM photos p
       WHERE p.back_of IS NULL AND p.created_at >= ?1 AND p.created_at < ?2 AND p.added_by IS NOT NULL
         AND +p.status = 'ready' AND p.discarded = 0 AND ${notFlagged("p")}
       GROUP BY p.added_by`,
    ).bind(from, to).all<{ email: string; n: number }>(),
  ]);
  const s: Scores = { faces: new Map(), dates: new Map(), questions: new Map(), captions: new Map(), talk: new Map(), scans: new Map() };
  for (const [email, t] of by as Map<string, Tally>) {
    s.faces.set(email, { score: t.fresh_faces * KNOW + t.faces - t.fresh_faces, detail: `${plural(t.faces, "face")}${t.fresh_faces ? ` · ${t.fresh_faces} from memory` : ""}` });
    const fresh = t.fresh_dates + t.fresh_places;
    s.dates.set(email, { score: fresh * KNOW + t.dates + t.places - fresh, detail: [t.dates && plural(t.dates, "date"), t.places && plural(t.places, "place")].filter(Boolean).join(" · ") });
    s.questions.set(email, { score: t.questions });
  }
  for (const r of captions.results) s.captions.set(r.email, { score: r.n });
  for (const r of talk.results)
    s.talk.set(r.email, { score: r.n, detail: [r.c && `comments on ${plural(r.c, "photo")}`, r.n - r.c && `reactions on ${plural(r.n - r.c, "photo")}`].filter(Boolean).join(" · ") });
  for (const r of scans.results) s.scans.set(r.email, { score: r.n });
  return s;
}

/** Finished scores only (never a pending read another request could share), each kept until `until`. */
const cache = new Map<string, { until: number; v: Scores }>();
/** For tests: start with no cached scores. */
export const forgetBoards = () => cache.clear();

/** Scores for [from, now), kept for TTL; or for a fixed [from, to), kept until `until`. */
async function scores(db: D1Database, from: number, fixed?: { to: number; until: number }) {
  const now = Date.now(), key = `${from}:${fixed?.to ?? "now"}`;
  for (const [k, e] of cache) if (now > e.until) cache.delete(k);
  const hit = cache.get(key);
  if (hit) return hit.v;
  const v = await compute(db, from, fixed?.to ?? now);
  cache.set(key, { until: fixed?.until ?? now + TTL, v });
  return v;
}

type Person = { email: string; name: string; person_id: string | null };
/** Current accounts and what to call them: the linked person's name, else the part of the email before @. */
async function accounts(db: D1Database): Promise<Map<string, Person>> {
  const { results } = await db.prepare("SELECT u.email, u.person_id, pe.display_name AS name FROM users u LEFT JOIN people pe ON pe.id = u.person_id")
    .all<{ email: string; person_id: string | null; name: string | null }>();
  return new Map(results.map((r) => [r.email, { email: r.email, name: r.name || r.email.split("@")[0], person_id: r.name ? r.person_id : null }]));
}

type Ranked = Person & Entry & { rank: number };
/** Everyone above zero, best first; people with the same points share a rank (1, 2, 2, 4). People no longer on the
 * family list are left out. */
function ranked(m: Map<string, Entry>, who: Map<string, Person>): Ranked[] {
  const list = [...m].filter(([email, e]) => e.score > 0 && who.has(email)).map(([email, e]) => ({ ...who.get(email)!, ...e }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return list.map((e) => ({ ...e, rank: 1 + list.findIndex((x) => x.score === e.score) }));
}

/** What the app gets for one person on the board: never an email. */
const out = (e: Ranked, email: string) => ({ rank: e.rank, name: e.name, person_id: e.person_id, score: e.score, detail: e.detail ?? null, you: e.email === email });

export function monthStart(now: number, tz: number) {
  const d = new Date(now - tz * MIN);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) + tz * MIN;
}
const PERIODS = { week: weekStart, month: monthStart, all: () => 0 } as const;

// ---- routes ----

export const leaderboardApi = new Hono<HEnv>();

/** GET /api/leaderboard?period=week|month|all&tz=: each category's top 10 and my place, and my badges with the next ones. */
leaderboardApi.get("/leaderboard", async (c) => {
  const tz = tzOf(c.req.query("tz")), period = c.req.query("period") ?? "week";
  if (tz === null) return c.json({ error: "bad tz" }, 400);
  if (!(period in PERIODS)) return c.json({ error: "bad period" }, 400);
  const db = c.env.DB, email = c.get("email"), from = PERIODS[period as keyof typeof PERIODS](Date.now(), tz);
  const [s, who, have] = await Promise.all([scores(db, from), accounts(db), progress(db, email, tz)]);
  const earned = await award(db, email, tz, have);
  return c.json({
    period, from,
    categories: CATEGORIES.map((k) => {
      const list = ranked(s[k.id], who), me = list.find((e) => e.email === email);
      return { ...k, people: list.length, top: list.filter((e) => e.rank <= TOP).map((e) => out(e, email)), you: me ? out(me, email) : null };
    }),
    badges: {
      earned: earned.map(({ new: _, ...b }) => b),
      next: BADGES.filter((b) => !earned.some((x) => x.id === b.id))
        .map((b) => ({ ...b, have: Math.min(have[b.id], NEED[b.id]), need: NEED[b.id] }))
        .sort((a, b) => b.have / b.need - a.have / a.need),
    },
  });
});

/**
 * GET /api/leaderboard/strip?tz=: the feed's one-line score and its occasional leaderboard cards.
 * best: my best place this week. ever: I have done anything that counts. next: the badge I am closest to (only when I
 * have no place this week). card: this week's busiest category, its top 3 and me. moved: an all-time category where I
 * moved up since the week began.
 */
leaderboardApi.get("/leaderboard/strip", async (c) => {
  const tz = tzOf(c.req.query("tz"));
  if (tz === null) return c.json({ error: "bad tz" }, 400);
  const db = c.env.DB, email = c.get("email"), ws = weekStart(Date.now(), tz);
  const [week, all, before, who] = await Promise.all([scores(db, ws), scores(db, 0), scores(db, 0, { to: ws, until: ws + WEEK }), accounts(db)]);
  const weekly = CATEGORIES.map((k) => ({ k, list: ranked(week[k.id], who) }));
  const mine = weekly.flatMap(({ k, list }) => list.filter((e) => e.email === email).map((e) => ({ id: k.id, title: k.title, rank: e.rank, score: e.score })))
    .sort((a, b) => a.rank - b.rank || b.score - a.score);
  const ever = CATEGORIES.some((k) => (all[k.id].get(email)?.score ?? 0) > 0);
  let next = null;
  if (!mine.length && ever) {
    const have = await progress(db, email, tz);
    const close = BADGES.filter((b) => have[b.id] > 0 && have[b.id] < NEED[b.id]).sort((a, b) => have[b.id] / NEED[b.id] - have[a.id] / NEED[a.id])[0];
    if (close) next = { id: close.id, title: close.title, left: NEED[close.id] - have[close.id] };
  }
  const busy = weekly.filter((w) => w.list.length >= 2).sort((a, b) => b.list.length - a.list.length)[0];
  const card = busy && {
    id: busy.k.id, title: busy.k.title,
    top: busy.list.filter((e, i) => i < 3 || e.email === email).map((e) => out(e, email)),
  };
  const moved = CATEGORIES.flatMap((k) => {
    const now = ranked(all[k.id], who).find((e) => e.email === email), was = ranked(before[k.id], who).find((e) => e.email === email);
    return now && was && now.rank < was.rank ? [{ id: k.id, title: k.title, rank: now.rank, was: was.rank }] : [];
  }).sort((a, b) => b.was - b.rank - (a.was - a.rank))[0] ?? null;
  return c.json({ best: mine[0] ?? null, ever, next, card: card ?? null, moved });
});
