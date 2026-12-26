// Kudos: the family's week (who named faces, dated and placed photos, answered questions), badges for milestones, and
// the weekly recap in the email digest. A family app, so it rewards helping, not beating each other: only people who
// did something show, at most three per category, and knowing something (a face nobody suggested, a date for an
// undated photo, an answer) counts for more than saying yes to a suggestion.
//
// Counts come from the records themselves, not help_log: help_log only sees answers given in the help feed and trusts
// the browser's count, while faces.confirmed_by, typed (source user, locked) assertions' created_by, accepted ones'
// accepted_by, questions.answered_by and ai_answers cover every route (photo view, People, Details, bulk, the feed) and say who did what.
// Nothing here shows a photo, a caption or a question's text, so hidden and sensitive photos can count.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { stats, tzOf } from "./help";
import { notFlagged } from "./visibility";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** A face named, or a photo dated or placed, from memory counts this many times a yes to a suggestion. */
export const KNOW = 3;
const DETECTIVE_WAIT = 30 * DAY;

/** Monday 00:00 of the week holding `now`, `tz` minutes behind UTC (the browser's getTimezoneOffset, as help.ts uses). */
export function weekStart(now: number, tz: number) {
  const shift = tz * 60_000;
  const today = Math.floor((now - shift) / DAY); // day 0, 1 Jan 1970, was a Thursday
  return (today - ((today + 3) % 7)) * DAY + shift;
}

export type Tally = { faces: number; fresh_faces: number; dates: number; fresh_dates: number; places: number; fresh_places: number; questions: number; wait: number };
const ZERO: Tally = { faces: 0, fresh_faces: 0, dates: 0, fresh_dates: 0, places: 0, fresh_places: 0, questions: 0, wait: 0 };

/** A typed date or place for a photo that had none before (no earlier live value from anyone, AI included). */
const FIRST = `NOT EXISTS (SELECT 1 FROM assertions b WHERE b.subject_type = 'photo' AND b.subject_id = a.subject_id AND b.id < a.id
  AND b.status != 'rejected' AND b.pending = 0 AND (b.field = a.field OR (a.field != 'place' AND b.field IN ('date_earliest','date_latest'))))`;
/** A date or place a person typed or picked: not a look-alike photo's value copied with a yes, nor a date shift (both
 * carry evidence). */
// "+" keeps the planner off assertions_subject, so it uses 0031's typed-row indexes (D1 has no ANALYZE statistics)
export const TYPED = "+a.subject_type = 'photo' AND a.source = 'user' AND a.locked = 1 AND a.evidence = '[]'";
/** A suggested date or place a member said yes to (0033): a yes, not knowledge. Not one they typed, counted above. */
const ACCEPTED = `a.accepted_by IS NOT NULL AND a.field IN ('date_earliest','date_latest','place') AND a.accepted_at >= ?1 AND a.accepted_at < ?2
  AND NOT (a.source = 'user' AND a.evidence = '[]')`;

/** Display names: the linked person's name, else the part of the email before @. Never the whole email. */
async function namesOf(db: D1Database) {
  const { results } = await db.prepare("SELECT u.email, pe.display_name AS name FROM users u LEFT JOIN people pe ON pe.id = u.person_id")
    .all<{ email: string; name: string | null }>();
  const m = new Map(results.map((r) => [r.email, r.name]));
  return (email: string) => m.get(email) || email.split("@")[0];
}

/** SQL: photo id `col` is kept and neither hidden nor sensitive (the leaderboard counts only work on those). */
export const shownPhoto = (col: string) => `EXISTS (SELECT 1 FROM photos sp WHERE sp.id = ${col} AND sp.discarded = 0 AND ${notFlagged("sp")})`;

/** Per person, what they did in [from, to). onlyShown (the leaderboard's stricter count): leave out work on discarded,
 * hidden and sensitive photos, count a person named on a photo once however many boxes were drawn, and leave out
 * answers to one's own questions. */
export async function tallies(db: D1Database, from: number, to: number, onlyShown = false) {
  const v = (col: string) => (onlyShown ? ` AND ${shownPhoto(col)}` : "");
  const pair = "photo_id || ':' || person_id";
  const [faces, typed, photos, asked, ai] = await Promise.all([
    db.prepare(
      `SELECT confirmed_by AS email, ${onlyShown ? `COUNT(DISTINCT ${pair}) AS n, COUNT(DISTINCT CASE WHEN unprompted THEN ${pair} END)` : "COUNT(*) AS n, SUM(unprompted)"} AS fresh FROM faces
       WHERE likely(status = 'confirmed') AND confirmed_at >= ?1 AND confirmed_at < ?2 AND confirmed_by IS NOT NULL${v("faces.photo_id")} GROUP BY confirmed_by`, // likely(): faces_confirmed_at, not faces_status
    ).bind(from, to).all<{ email: string; n: number; fresh: number }>(),
    // one action is one item, however many photos it covered: the rows of one bulk apply (or one "Accept all shown")
    // share who and when, and stand for one photo of theirs (rep), so later edits of that photo, typed or accepted
    // (both ends of a date accepted one at a time, one end typed and the other accepted), don't count again
    db.prepare(
      `SELECT email, place, COUNT(DISTINCT rep) AS n, COUNT(DISTINCT CASE WHEN fresh THEN rep END) AS fresh FROM (
         SELECT a.created_by AS email, a.field = 'place' AS place, MIN(a.subject_id) AS rep, MAX(${FIRST}) AS fresh
         FROM assertions a WHERE ${TYPED} AND a.field IN ('date_earliest','date_latest','place')
           AND a.created_at >= ?1 AND a.created_at < ?2 AND a.created_by IS NOT NULL${v("a.subject_id")}
         GROUP BY a.created_by, a.field = 'place', a.created_at
         UNION ALL
         SELECT a.accepted_by, a.field = 'place', MIN(a.subject_id), 0 FROM assertions a WHERE ${ACCEPTED}${v("a.subject_id")}
         GROUP BY a.accepted_by, a.field = 'place', a.accepted_at)
       GROUP BY email, place`,
    ).bind(from, to).all<{ email: string; place: number; n: number; fresh: number }>(),
    // the family's totals count photos
    db.prepare(
      `SELECT place, COUNT(DISTINCT photo) AS n FROM (
         SELECT a.field = 'place' AS place, a.subject_id AS photo FROM assertions a
         WHERE ${TYPED} AND a.field IN ('date_earliest','date_latest','place') AND a.created_at >= ?1 AND a.created_at < ?2${v("a.subject_id")}
         UNION ALL
         SELECT a.field = 'place', a.subject_id FROM assertions a WHERE ${ACCEPTED}${v("a.subject_id")})
       GROUP BY place`,
    ).bind(from, to).all<{ place: number; n: number }>(),
    db.prepare(
      `SELECT answered_by AS email, COUNT(*) AS n, MAX(answered_at - created_at) AS wait FROM questions
       WHERE status = 'answered' AND answered_at >= ?1 AND answered_at < ?2 AND answered_by IS NOT NULL${v("questions.photo_id")}${onlyShown ? " AND answered_by != asked_by" : ""} GROUP BY answered_by`,
    ).bind(from, to).all<{ email: string; n: number; wait: number }>(),
    db.prepare(
      `SELECT answered_by AS email, COUNT(*) AS n, MAX(COALESCE(answered_at - asked_at, 0)) AS wait FROM ai_answers
       WHERE answered_at >= ?1 AND answered_at < ?2${v("ai_answers.photo_id")} GROUP BY answered_by`,
    ).bind(from, to).all<{ email: string; n: number; wait: number }>(),
  ]);
  const by = new Map<string, Tally>();
  const t = (email: string) => { if (!by.has(email)) by.set(email, { ...ZERO }); return by.get(email)!; };
  for (const r of faces.results) Object.assign(t(r.email), { faces: r.n, fresh_faces: r.fresh });
  for (const r of typed.results) Object.assign(t(r.email), r.place ? { places: r.n, fresh_places: r.fresh } : { dates: r.n, fresh_dates: r.fresh });
  for (const r of [...asked.results, ...ai.results]) { const x = t(r.email); x.questions += r.n; x.wait = Math.max(x.wait, r.wait ?? 0); }
  const photosOf = (place: number) => photos.results.find((r) => r.place === place)?.n ?? 0;
  return { by, dated: photosOf(0), placed: photosOf(1) };
}

const keeper = (t: Tally) => t.fresh_faces + t.fresh_dates + t.fresh_places + t.questions;

export type Week = {
  from: number; to: number;
  totals: { faces: number; dates: number; places: number; questions: number };
  categories: { id: string; title: string; people: { name: string; n: number; fresh?: number }[] }[];
  solved: { name: string; days: number } | null;
};

/** The family's week [from, to): totals, and per category the people who did the most (only people above zero). */
export async function familyWeek(db: D1Database, from: number, to = from + WEEK): Promise<Week> {
  const [{ by, dated, placed }, name] = await Promise.all([tallies(db, from, to), namesOf(db)]);
  const all = [...by].map(([email, t]) => ({ name: name(email), t }));
  const top = (score: (t: Tally) => number, show: (t: Tally) => { n: number; fresh?: number }, max = 3) => {
    const ranked = all.filter((p) => score(p.t) > 0).sort((a, b) => score(b.t) - score(a.t) || a.name.localeCompare(b.name));
    // a tie for the last place shown is shown too
    const cut = ranked.length > max ? score(ranked[max - 1].t) : 0;
    return ranked.filter((p, i) => i < max || score(p.t) === cut).map((p) => ({ name: p.name, ...show(p.t) }));
  };
  const sum = (k: keyof Tally) => all.reduce((s, p) => s + p.t[k], 0);
  const solver = all.filter((p) => p.t.wait >= DAY).sort((a, b) => b.t.wait - a.t.wait)[0];
  return {
    from, to,
    totals: { faces: sum("faces"), dates: dated, places: placed, questions: sum("questions") },
    categories: [
      { id: "keeper", title: "Memory keeper", people: top(keeper, (t) => ({ n: keeper(t) }), 1) },
      { id: "faces", title: "Faces named", people: top((t) => t.fresh_faces * KNOW + t.faces - t.fresh_faces, (t) => ({ n: t.faces, fresh: t.fresh_faces })) },
      { id: "dates", title: "Dates added", people: top((t) => t.fresh_dates * KNOW + t.dates - t.fresh_dates, (t) => ({ n: t.dates, fresh: t.fresh_dates })) },
      { id: "places", title: "Places added", people: top((t) => t.fresh_places * KNOW + t.places - t.fresh_places, (t) => ({ n: t.places, fresh: t.fresh_places })) },
      { id: "questions", title: "Questions answered", people: top((t) => t.questions, (t) => ({ n: t.questions })) },
    ].filter((c) => c.people.length),
    solved: solver ? { name: solver.name, days: Math.floor(solver.t.wait / DAY) } : null,
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The week in a few plain lines, for the email recap. Empty when the family did nothing that week. */
export function recapLines(w: Week, when = "This week"): string[] {
  const t = w.totals;
  const parts = [
    t.faces && `named ${plural(t.faces, "face")}`, t.dates && `dated ${plural(t.dates, "photo")}`,
    t.places && `added places to ${plural(t.places, "photo")}`, t.questions && `answered ${plural(t.questions, "question")}`,
  ].filter(Boolean) as string[];
  if (!parts.length) return [];
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  const lines = [`${when} the family ${list}.`];
  const k = w.categories.find((c) => c.id === "keeper");
  if (k) lines.push(`Memory keeper: ${k.people.map((p) => p.name).join(" and ")}.`);
  if (w.solved) lines.push(`${w.solved.name} answered a question that had waited ${plural(w.solved.days, "day")}.`);
  return lines;
}

// ---- badges ----

export const BADGES = [
  { id: "first_face", title: "First face", about: "Named a face for the first time" },
  { id: "faces_100", title: "100 faces", about: "Named or confirmed 100 faces" },
  { id: "streak_7", title: "Seven days", about: "Helped out 7 days in a row" },
  { id: "detective", title: "Detective", about: "Answered a question that had waited more than 30 days" },
  { id: "time_traveller", title: "Time traveler", about: "Dated photos from 5 different decades" },
] as const;

/** How far this person is toward each badge. tz: for the streak. */
export async function progress(db: D1Database, email: string, tz: number) {
  const [faces, decades, detective, st] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM faces WHERE status = 'confirmed' AND confirmed_by = ?").bind(email).first<{ n: number }>(),
    // a date is stored as a JSON string, "1962-07-04": characters 2 to 4 are the decade
    db.prepare(`SELECT COUNT(DISTINCT substr(a.value, 2, 3)) AS n FROM assertions a WHERE ${TYPED} AND a.created_by = ? AND a.field = 'date_earliest' AND a.status != 'rejected'`)
      .bind(email).first<{ n: number }>(),
    db.prepare(
      `SELECT EXISTS (SELECT 1 FROM questions WHERE answered_by = ?1 AND answered_at - created_at > ?2)
           OR EXISTS (SELECT 1 FROM ai_answers WHERE answered_by = ?1 AND answered_at - asked_at > ?2) AS yes`,
    ).bind(email, DETECTIVE_WAIT).first<{ yes: number }>(),
    stats(db, email, tz), // the streak the help feed shows
  ]);
  const n = faces?.n ?? 0;
  return { first_face: n, faces_100: n, streak_7: st.streak, detective: detective?.yes ? 1 : 0, time_traveller: decades?.n ?? 0 };
}

/** What each badge needs, in progress()'s units. */
export const NEED = { first_face: 1, faces_100: 100, streak_7: 7, detective: 1, time_traveller: 5 } as const;

/** Give this person any badge they have reached, then list theirs. A badge, once earned, stays. tz: for the streak. */
export async function award(db: D1Database, email: string, tz: number, known?: Awaited<ReturnType<typeof progress>>) {
  const have = known ?? (await progress(db, email, tz));
  const now = Date.now();
  const won = BADGES.filter((b) => have[b.id] >= NEED[b.id]);
  if (won.length) await db.batch(won.map((b) => db.prepare("INSERT OR IGNORE INTO badges (email, badge, earned_at) VALUES (?, ?, ?)").bind(email, b.id, now)));
  const { results } = await db.prepare("SELECT badge, earned_at, seen_at FROM badges WHERE email = ?").bind(email).all<{ badge: string; earned_at: number; seen_at: number | null }>();
  return BADGES.flatMap((b) => {
    const r = results.find((x) => x.badge === b.id);
    return r ? [{ ...b, earned_at: r.earned_at, new: r.seen_at === null }] : [];
  });
}

// ---- routes ----

export const kudosApi = new Hono<HEnv>();

/** GET /api/kudos?tz=: this week so far for the family, and my badges (new: not yet shown to me). */
kudosApi.get("/kudos", async (c) => {
  const tz = tzOf(c.req.query("tz"));
  if (tz === null) return c.json({ error: "bad tz" }, 400);
  const [week, badges] = await Promise.all([familyWeek(c.env.DB, weekStart(Date.now(), tz)), award(c.env.DB, c.get("email"), tz)]);
  return c.json({ week, badges });
});

/** {badges: [id]}: the "you earned it" moment showed these, so they are new no more. */
kudosApi.post("/kudos/seen", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!Array.isArray(b?.badges) || !b.badges.length || b.badges.length > BADGES.length || !b.badges.every((x: unknown) => typeof x === "string"))
    return c.json({ error: "invalid body" }, 400);
  await c.env.DB.prepare("UPDATE badges SET seen_at = ?1 WHERE email = ?2 AND seen_at IS NULL AND badge IN (SELECT value FROM json_each(?3))")
    .bind(Date.now(), c.get("email"), JSON.stringify(b.badges)).run();
  return c.json({ ok: true });
});

/** The badges of the accounts linked to a person, for their page. */
kudosApi.get("/people/:id/badges", async (c) => {
  const tz = tzOf(c.req.query("tz"));
  if (tz === null) return c.json({ error: "bad tz" }, 400);
  const { results } = await c.env.DB.prepare("SELECT email FROM users WHERE person_id = ?").bind(c.req.param("id")).all<{ email: string }>();
  const out = new Map<string, { id: string; title: string; about: string; earned_at: number }>();
  for (const { email } of results)
    for (const { new: _, ...b } of await award(c.env.DB, email, tz)) if (!out.has(b.id) || out.get(b.id)!.earned_at > b.earned_at) out.set(b.id, b);
  return c.json({ badges: BADGES.flatMap((b) => (out.has(b.id) ? [out.get(b.id)!] : [])) });
});
