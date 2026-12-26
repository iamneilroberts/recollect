// Help queues (lane I): #28 photos missing basics, grouped so one answer helps many; #33 the help feed, one photo and
// one quick question per card; #10 ask-the-family questions; GET /api/attention, the cards on Home.
// Every answer goes through an existing route (faces, face groups, changes, bulk apply) or, for a question, through
// the photo's note and its reader. Nothing here names a face: face cards come from the matcher's suggestions and
// the homelab's groups only.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { myRequests } from "./egress";
import { duplicateCount } from "./hygiene";
import { samePrintCount } from "./duplicates";
import { MAX_NOTE, noteStatements } from "./notes";
import { originsOf } from "./sharecomments";
import { shownValues } from "./shown";
import { FACES_TO_NAME, notFlagged, notHidden } from "./visibility";
import { newId } from "./ulid";

const ID_RE = /^[0-9A-Z]{26}$/;
const DAY = 86_400_000;
const SKIP_MS = 3 * DAY;
const MAX_QUESTION = 300;
const MAX_ANSWER = 500;

export const FRONT = "p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL";
/** Photos the help feed and Home's counts show: never hidden (#17) or sensitive (#20) ones. */
export const VISIBLE = `${FRONT} AND ${notFlagged("p")}`;
/** Photos a question can be asked or answered about (the photo page): not hidden. */
const SEEN = `${FRONT} AND ${notHidden("p")}`;
export const LIVE = "a.status NOT IN ('superseded','rejected') AND a.pending = 0";
const lacks = (fields: string) =>
  `NOT EXISTS (SELECT 1 FROM assertions a WHERE a.subject_type = 'photo' AND a.subject_id = p.id AND a.field IN (${fields}) AND ${LIVE})`;
export const NO_DATE = lacks("'date_earliest','date_latest'");
export const NO_PLACE = lacks("'place'");
const PHOTO = "p.copies_v, p.rotation, p.width, p.height";
const photoOf = (r: any) => ({ id: r.photo_id ?? r.id, copies_v: r.copies_v, rotation: r.rotation, width: r.width, height: r.height });

/** Family questions waiting on ?1: asked of them, or of everyone by someone else. */
const FOR_ME = "q.status = 'open' AND (q.ask_to = ?1 OR (q.ask_to IS NULL AND q.asked_by != ?1))";
/** The AI's open questions about each photo, minus the ones the photo's note already answers ("Q: <question>"). */
const AI_QUESTIONS = `SELECT DISTINCT p.id AS photo_id, q.value AS text, p.batch_id, p.seq, ${PHOTO}
  FROM photos p JOIN assertions a ON a.subject_type = 'photo' AND a.subject_id = p.id AND a.field = 'open_questions' AND ${LIVE},
       json_each(CASE WHEN json_valid(a.value) AND json_type(a.value) = 'array' THEN a.value ELSE '[]' END) q
  WHERE ${VISIBLE} AND q.type = 'text' AND instr(COALESCE(p.note, ''), 'Q: ' || q.value) = 0`;

/** How many family questions wait on this person (asked after `since`, if given): for Home and the email digest (#18). */
export const questionsFor = async (db: D1Database, email: string, since = 0) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM questions q JOIN photos p ON p.id = q.photo_id WHERE ${FOR_ME} AND q.created_at > ?2 AND ${VISIBLE}`)
    .bind(email, since).first<{ n: number }>())?.n ?? 0;

/** The family questions waiting on this person, minus the ones they skipped lately ("q:<id>"): Home's notices. */
export const questionList = async (db: D1Database, email: string) =>
  (await db.prepare(
    `SELECT q.id, q.photo_id, q.text, q.created_at, p.copies_v, p.rotation, COALESCE(pe.display_name, q.asked_by) AS asker
     FROM questions q JOIN photos p ON p.id = q.photo_id LEFT JOIN users u ON u.email = q.asked_by LEFT JOIN people pe ON pe.id = u.person_id
     WHERE ${FOR_ME} AND ${VISIBLE} AND NOT EXISTS (SELECT 1 FROM feed_skips s WHERE s.email = ?1 AND s.key = 'q:' || q.id AND s.until > ?2)
     ORDER BY q.created_at DESC, q.id LIMIT 200`,
  ).bind(email, Date.now()).all<any>()).results;

export const helpApi = new Hono<HEnv>();

// ---- Home: what needs attention ----

// Home calls this on every load. Counts are kept for a minute in this isolate: the photo-wide ones once for everyone,
// the personal ones per person. A person's own answers through the help routes clear them.
const TTL = 60_000;
const memo = new Map<string, { at: number; value: Promise<unknown> }>();
function cached<T>(key: string, make: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value as Promise<T>;
  const value = make();
  memo.set(key, { at: Date.now(), value });
  value.catch(() => memo.delete(key));
  return value;
}
/** Forget the cached counts (the shared ones and this person's). Exported for tests. */
export const forgetCounts = (email?: string) => { if (email === undefined) memo.clear(); else { memo.delete("all"); memo.delete(`me:${email}`); } };

helpApi.get("/attention", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const [[n, dups, prints], [asked, requests]] = await Promise.all([
    cached("all", () => Promise.all([db.prepare(
      `SELECT ${FACES_TO_NAME} AS faces,
              (SELECT COUNT(DISTINCT a.subject_id || ':' || CASE WHEN a.field IN ('date_earliest','date_latest') THEN 'date' ELSE a.field END)
                 FROM assertions a JOIN photos p ON p.id = a.subject_id
                 WHERE a.subject_type = 'photo' AND a.pending = 1 AND a.status = 'proposed' AND ${VISIBLE}) AS changes,
              (SELECT COUNT(*) FROM (${AI_QUESTIONS})) AS questions,
              (SELECT COUNT(*) FROM photos p WHERE ${VISIBLE} AND (${NO_DATE} OR ${NO_PLACE})) AS basics`,
    ).first<{ faces: number; changes: number; questions: number; basics: number }>(), duplicateCount(db), samePrintCount(db)])),
    cached(`me:${email}`, () => Promise.all([questionsFor(db, email), myRequests(db, email, c.get("role"))])),
  ]);
  // titles and the line under them follow Home's and Review's to-do rows (web/src/todo.ts)
  const cards = [
    { kind: "asked", title: "Answer family questions", count: asked, href: "#/feed/questions", sub: "Someone asked you about a photo" },
    { kind: "requests", title: "Allow sharing", count: requests.length, href: "#/review/requests", sub: "Someone asked to share a photo" },
    { kind: "faces", title: "Name faces", count: n?.faces ?? 0, href: "#/feed/faces", sub: "Who is in these photos?" },
    { kind: "changes", title: "Check AI guesses", count: n?.changes ?? 0, href: "#/feed/changes", sub: "Recollect thinks it found a better answer" },
    { kind: "basics", title: "Add dates and places", count: n?.basics ?? 0, href: "#/feed/basics", sub: "Photos with no date or place yet" },
    { kind: "questions", title: "Answer photo questions", count: n?.questions ?? 0, href: "#/feed/questions", sub: "Things Recollect wondered about" },
    { kind: "duplicates", title: "Possible duplicates", count: dups.total, href: "#/tidy", sub: "Places or people that may be the same" },
    { kind: "same_print", title: "Same print scanned twice?", count: prints, href: "#/review/duplicates", sub: "Two scans that look alike" },
  ];
  return c.json({ cards: cards.filter((x) => x.count > 0) });
});

// ---- the help feed ----

type Card = { kind: string; key: string; photo: ReturnType<typeof photoOf> } & Record<string, unknown>;
/** batch: only that batch's photos (faces and basics only; a goal's link into the feed). */
type Builder = (db: D1Database, email: string, want: number, batch?: string) => Promise<Card[]>;

/** Round-robin across lists, so a feed does not ask the same kind of thing many times in a row. */
function mix<T>(lists: T[][], max: number): T[] {
  const out: T[] = [];
  for (let i = 0; out.length < max && lists.some((l) => i < l.length); i++)
    for (const l of lists) if (i < l.length && out.length < max) out.push(l[i]);
  return out;
}

const crop = (r: any) => ({ face_id: r.face_id, photo_id: r.photo_id, copies_v: r.copies_v, rotation: r.rotation, x: r.x, y: r.y, w: r.w, h: r.h });

/** Faces: a suggestion to say yes or no to, a group of look-alikes to name at once, or a lone unknown face. */
const faceCards: Builder = async (db, _email, want, batch) => {
  const inBatch = batch === undefined ? "" : " AND p.batch_id = ?", b = batch === undefined ? [] : [batch];
  const [sugg, unknown] = await Promise.all([
    db.prepare(
      `SELECT f.id AS face_id, f.photo_id, f.x, f.y, f.w, f.h, f.match_score, pe.id AS person_id, pe.display_name, ${PHOTO}
       FROM faces f JOIN photos p ON p.id = f.photo_id JOIN people pe ON pe.id = f.person_id
       WHERE f.status = 'suggested' AND ${VISIBLE}${inBatch} ORDER BY f.match_score DESC, f.id LIMIT ?`,
    ).bind(...b, want).all<any>(),
    db.prepare(
      `SELECT f.id AS face_id, f.photo_id, f.x, f.y, f.w, f.h, g.group_id, ${PHOTO}
       FROM faces f JOIN photos p ON p.id = f.photo_id LEFT JOIN face_groups g ON g.face_id = f.id
       WHERE f.status = 'unknown' AND f.manual = 0 AND ${VISIBLE}${inBatch} ORDER BY g.group_id IS NULL, g.group_id, f.id LIMIT 3000`,
    ).bind(...b).all<any>(),
  ]);
  const groups = new Map<string, any[]>();
  for (const r of unknown.results) if (r.group_id) groups.set(r.group_id, [...(groups.get(r.group_id) ?? []), r]);
  const big = [...groups].filter(([, fs]) => fs.length >= 2).sort(([, a], [, b]) => b.length - a.length).slice(0, want);
  return mix<Card>([
    sugg.results.map((r) => ({
      kind: "face", mode: "suggested", key: `face:${r.face_id}`, photo: photoOf(r), face: crop(r),
      person: { id: r.person_id, name: r.display_name },
    })),
    big.map(([gid, fs]) => ({
      kind: "face", mode: "group", key: `group:${gid}`, photo: photoOf(fs[0]), face: crop(fs[0]),
      group: { id: gid, size: fs.length, faces: fs.slice(0, 12).map(crop) },
    })),
    // a face whose group shrank to one (the rest were named) is asked about on its own
    unknown.results.filter((r) => !(r.group_id && groups.get(r.group_id)!.length >= 2)).slice(0, want)
      .map((r) => ({ kind: "face", mode: "single", key: `face:${r.face_id}`, photo: photoOf(r), face: crop(r) })),
  ], want);
};

/** AI changes: one card per photo and field (the two ends of a date are one card). */
const changeCards: Builder = async (db, _email, want) => {
  const { results } = await db.prepare(
    `SELECT a.id AS assertion_id, a.subject_id AS photo_id, a.field, a.value, a.evidence, a.confidence, ${PHOTO}
     FROM assertions a JOIN photos p ON p.id = a.subject_id
     WHERE a.subject_type = 'photo' AND a.pending = 1 AND a.status = 'proposed' AND ${VISIBLE}
     ORDER BY p.batch_id, p.seq, a.field, a.id LIMIT ?`,
  ).bind(want * 3).all<any>();
  const shown = await shownValues(db, [...new Set(results.map((r) => r.photo_id as string))]);
  const cards = new Map<string, Card>();
  for (const r of results) {
    const key = `change:${r.photo_id}:${r.field.startsWith("date_") ? "date" : r.field}`;
    if (!cards.has(key)) cards.set(key, { kind: "change", key, photo: photoOf(r), changes: [] });
    const cur = shown.get(r.photo_id)?.[r.field];
    (cards.get(key)!.changes as unknown[]).push({
      assertion_id: r.assertion_id, photo_id: r.photo_id, field: r.field, value: JSON.parse(r.value),
      evidence: r.evidence ? JSON.parse(r.evidence) : [], confidence: r.confidence, current: cur ? { value: cur.value, source: cur.source } : null,
    });
  }
  // a fact read from a visitor's comment on a shared album says so (lane Q)
  const origins = await originsOf(db, results.map((r) => r.assertion_id));
  for (const card of cards.values()) for (const ch of card.changes as { assertion_id: number; origin?: unknown }[]) ch.origin = origins.get(ch.assertion_id) ?? null;
  return [...cards.values()].slice(0, want);
};

/** A short, stable key part for a question's text (FNV-1a, 32 bits). */
const hash = (t: string) => { let h = 0x811c9dc5; for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193); return (h >>> 0).toString(36); };

/** Questions: the family's to this person first, then the AI's. */
const questionCards: Builder = async (db, email, want) => {
  const [fam, ai] = await Promise.all([
    db.prepare(
      `SELECT q.id, q.photo_id, q.text, q.asked_by, q.ask_to, pe.display_name AS asker, ${PHOTO}
       FROM questions q JOIN photos p ON p.id = q.photo_id LEFT JOIN users u ON u.email = q.asked_by LEFT JOIN people pe ON pe.id = u.person_id
       WHERE ${FOR_ME} AND ${VISIBLE} ORDER BY q.ask_to IS NULL, q.created_at DESC, q.id LIMIT ?2`,
    ).bind(email, want).all<any>(),
    db.prepare(`${AI_QUESTIONS} ORDER BY p.batch_id, p.seq, p.id LIMIT ?`).bind(want).all<any>(),
  ]);
  return [
    ...fam.results.map((r) => ({
      kind: "question", key: `q:${r.id}`, photo: photoOf(r),
      question: { id: r.id, text: r.text, from: r.asker ?? r.asked_by, to_me: r.ask_to === email },
    })),
    ...ai.results.map((r) => ({ kind: "question", key: `aiq:${r.photo_id}:${hash(r.text)}`, photo: photoOf(r), question: { id: null, text: r.text, from: null, to_me: false } })),
  ].slice(0, want);
};

const RUN = 12; // photos per basics card
const GAP = 3; // a run of scans continues across up to this many scans that already have the field

/**
 * #28: photos missing a date or a place, in runs of neighbouring scans from one batch (likely one event), so one
 * answer fills many. Batches with the most photos missing the field come first.
 */
const basicsCards: Builder = async (db, _email, want, batch) => {
  const { results } = await db.prepare(
    `SELECT p.id, p.batch_id, p.seq, ${PHOTO}, b.title AS batch_title, ${NO_DATE} AS no_date, ${NO_PLACE} AS no_place
     FROM photos p JOIN batches b ON b.id = p.batch_id
     WHERE ${VISIBLE} AND (${NO_DATE} OR ${NO_PLACE})${batch === undefined ? "" : " AND p.batch_id = ?"} ORDER BY p.batch_id, p.seq LIMIT 5000`,
  ).bind(...(batch === undefined ? [] : [batch])).all<any>();
  const cards: (Card & { impact: number })[] = [];
  for (const field of ["date", "place"] as const) {
    const byBatch = new Map<string, any[]>();
    for (const r of results) if (r[field === "date" ? "no_date" : "no_place"]) byBatch.set(r.batch_id, [...(byBatch.get(r.batch_id) ?? []), r]);
    for (const rows of byBatch.values()) {
      let run: any[] = [];
      const flush = () => {
        if (run.length)
          cards.push({
            kind: "basics", key: `basics:${field}:${run[0].id}`, field, photo: photoOf(run[0]), impact: rows.length,
            batch: { id: run[0].batch_id, title: run[0].batch_title, missing: rows.length }, photos: run.map(photoOf),
          });
        run = [];
      };
      for (const r of rows) {
        if (run.length && (r.seq - run[run.length - 1].seq > GAP + 1 || run.length >= RUN)) flush();
        run.push(r);
      }
      flush();
    }
  }
  return cards.sort((a, b) => b.impact - a.impact || (b.photos as unknown[]).length - (a.photos as unknown[]).length)
    .slice(0, want).map(({ impact: _, ...c }) => c);
};

const BUILDERS: Record<string, Builder> = { questions: questionCards, faces: faceCards, changes: changeCards, basics: basicsCards };

/** GET /api/feed?kind=faces|changes|questions|basics|all[&batch=id]: up to 30 cards, minus the ones this person skipped
 *  lately. batch (faces and basics only): just that batch's photos. */
helpApi.get("/feed", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const kind = c.req.query("kind") ?? "all", batch = c.req.query("batch");
  if (kind !== "all" && !BUILDERS[kind]) return c.json({ error: "unknown kind" }, 400);
  if (batch !== undefined && kind !== "faces" && kind !== "basics") return c.json({ error: "batch works with faces or basics" }, 400);
  const { results } = await db.prepare("SELECT key FROM feed_skips WHERE email = ? AND until > ?").bind(email, Date.now()).all<{ key: string }>();
  const skipped = new Set(results.map((r) => r.key));
  const kinds = kind === "all" ? Object.keys(BUILDERS) : [kind];
  const want = 30 + Math.min(skipped.size, 200);
  const lists = await Promise.all(kinds.map((k) => BUILDERS[k](db, email, want, batch)));
  return c.json({ cards: mix(lists.map((l) => l.filter((x) => !skipped.has(x.key))), 30) });
});

/** "Skip": the card stays away from this person for a few days. */
helpApi.post("/feed/skip", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (typeof b?.key !== "string" || !b.key || b.key.length > 400) return c.json({ error: "invalid body" }, 400);
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM feed_skips WHERE email = ? AND until <= ?").bind(c.get("email"), now),
    c.env.DB.prepare("INSERT OR REPLACE INTO feed_skips (email, key, until) VALUES (?, ?, ?)").bind(c.get("email"), b.key, now + SKIP_MS),
  ]);
  return c.json({ ok: true });
});

// ---- a gentle tally: today, a streak of days, and the family's week ----

const KINDS = ["face", "change", "question", "date", "place"];
const PER_ANSWER = 50, PER_DAY = 2000;

export async function stats(db: D1Database, email: string, tz: number) {
  const now = Date.now(), shift = tz * 60_000; // tz = the browser's getTimezoneOffset(): minutes behind UTC
  const today = Math.floor((now - shift) / DAY);
  const [mine, days, family] = await Promise.all([
    db.prepare("SELECT kind, SUM(n) AS n FROM help_log WHERE email = ? AND at >= ? GROUP BY kind").bind(email, today * DAY + shift).all<{ kind: string; n: number }>(),
    db.prepare("SELECT DISTINCT CAST((at - ?2) / ?3 AS INTEGER) AS d FROM help_log WHERE email = ?1 AND at >= ?4 ORDER BY d DESC")
      .bind(email, shift, DAY, now - 400 * DAY).all<{ d: number }>(),
    db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM help_log WHERE at >= ?").bind(now - 7 * DAY).first<{ n: number }>(),
  ]);
  const by = Object.fromEntries(KINDS.map((k) => [k, mine.results.find((r) => r.kind === k)?.n ?? 0]));
  // a streak counts back from today, or from yesterday when today has nothing yet (it is still alive)
  let streak = 0, d = days.results[0]?.d === today ? today : today - 1;
  for (const r of days.results) { if (r.d > d) continue; if (r.d !== d) break; streak++; d--; }
  return { today: { total: KINDS.reduce((s, k) => s + by[k], 0), ...by }, streak, family_week: family?.n ?? 0 };
}

export const tzOf = (v: unknown) => { const n = Number(v ?? 0); return Number.isInteger(n) && Math.abs(n) <= 900 ? n : null; };

helpApi.get("/help/stats", async (c) => {
  const tz = tzOf(c.req.query("tz"));
  if (tz === null) return c.json({ error: "bad tz" }, 400);
  return c.json(await stats(c.env.DB, c.get("email"), tz));
});

/** After an answer in the feed: {kind, n, tz}. n is how many photos or faces the answer covered. */
helpApi.post("/help/log", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const tz = tzOf(b?.tz);
  if (!b || !KINDS.includes(b.kind) || !Number.isInteger(b.n) || b.n < 1 || b.n > 500 || tz === null) return c.json({ error: "invalid body" }, 400);
  // a tally, not a ledger: at most PER_ANSWER per answer and PER_DAY in any 24 hours per person
  const now = Date.now(), email = c.get("email");
  await c.env.DB.prepare(
    `INSERT INTO help_log (email, kind, n, at)
     SELECT ?1, ?2, MIN(?3, ?5 - s), ?4 FROM (SELECT COALESCE(SUM(n), 0) AS s FROM help_log WHERE email = ?1 AND at > ?4 - ?6) WHERE s < ?5`,
  ).bind(email, b.kind, Math.min(b.n, PER_ANSWER), now, PER_DAY, DAY).run();
  forgetCounts(email);
  return c.json(await stats(c.env.DB, email, tz));
});

// ---- #10 ask the family ----

const visiblePhoto = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare(`SELECT p.id, p.note FROM photos p WHERE p.id = ? AND ${SEEN}`).bind(id).first<{ id: string; note: string | null }>() : null;

/** The people a question can go to: every other account, by the name of the person it is linked to. */
helpApi.get("/questions/recipients", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT u.email, pe.display_name AS name FROM users u LEFT JOIN people pe ON pe.id = u.person_id
     WHERE u.email != ? ORDER BY COALESCE(pe.display_name, u.email) COLLATE NOCASE`,
  ).bind(c.get("email")).all();
  return c.json({ recipients: results });
});

/** Ask about a photo: {photo_id, text, to: email | null (everyone)}. */
helpApi.post("/questions", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const b: any = await c.req.json().catch(() => null);
  const text = typeof b?.text === "string" ? b.text.replace(/\s+/g, " ").trim() : "";
  if (!b || typeof b.photo_id !== "string" || !text || text.length > MAX_QUESTION || !(b.to === null || b.to === undefined || typeof b.to === "string"))
    return c.json({ error: "invalid body" }, 400);
  if (!(await visiblePhoto(db, b.photo_id))) return c.json({ error: "not found" }, 404);
  const to = b.to ? String(b.to).toLowerCase() : null;
  if (to && (to === email || !(await db.prepare("SELECT 1 AS x FROM users WHERE email = ?").bind(to).first())))
    return c.json({ error: "ask someone else in the family" }, 400);
  const id = newId();
  await db.prepare("INSERT INTO questions (id, photo_id, text, asked_by, ask_to, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)")
    .bind(id, b.photo_id, text, email, to, Date.now()).run();
  forgetCounts(); // the person asked sees it on their next Home load
  return c.json({ id, photo_id: b.photo_id, text, asked_by: email, ask_to: to, status: "open" });
});

/** The family's questions about a photo, open ones first, with who asked and who answered. */
helpApi.get("/photos/:id/questions", async (c) => {
  const id = c.req.param("id");
  if (!(await visiblePhoto(c.env.DB, id))) return c.json({ error: "not found" }, 404);
  const name = (col: string) => `(SELECT pe.display_name FROM users u JOIN people pe ON pe.id = u.person_id WHERE u.email = q.${col})`;
  const { results } = await c.env.DB.prepare(
    `SELECT q.id, q.text, q.status, q.asked_by, ${name("asked_by")} AS asked_by_name, q.ask_to, ${name("ask_to")} AS ask_to_name,
            q.answer, q.answered_by, ${name("answered_by")} AS answered_by_name, q.created_at, q.answered_at
     FROM questions q WHERE q.photo_id = ? ORDER BY q.status = 'answered', q.created_at DESC LIMIT 50`,
  ).bind(id).all();
  return c.json({ questions: results });
});

/**
 * Answer a question about a photo: {question_id, answer} for a family question, {question, answer} for one of the
 * AI's. The answer is added to the photo's note as "Q: … A: …", and the note reader proposes facts from it, as for
 * any note: no field is written here.
 */
helpApi.post("/photos/:id/answer", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const b: any = await c.req.json().catch(() => null);
  const answer = typeof b?.answer === "string" ? b.answer.replace(/\s+/g, " ").trim() : "";
  if (!answer || answer.length > MAX_ANSWER || !(typeof b.question_id === "string" || typeof b.question === "string")) return c.json({ error: "invalid body" }, 400);
  const photo = await visiblePhoto(db, c.req.param("id"));
  if (!photo) return c.json({ error: "not found" }, 404);
  let text: string = typeof b.question === "string" ? b.question.replace(/\s+/g, " ").trim() : "";
  const qid: string | null = typeof b.question_id === "string" ? b.question_id : null;
  if (qid) {
    const q = await db.prepare("SELECT text FROM questions WHERE id = ? AND photo_id = ?").bind(qid, photo.id).first<{ text: string }>();
    if (!q) return c.json({ error: "not found" }, 404);
    text = q.text;
  }
  if (!text || text.length > MAX_QUESTION) return c.json({ error: "invalid body" }, 400);
  const line = `Q: ${text} A: ${answer}`;
  const join = (prev: string | null) => (prev ? `${prev}\n${line}` : line);
  if (join(photo.note).length > MAX_NOTE) return c.json({ error: "the photo's note is full" }, 409);
  // the first answer closes the question; a later one (two people answering "everyone" at once) still goes into the note
  const first = qid
    ? (await db.prepare("UPDATE questions SET status = 'answered', answer = ?, answered_by = ?, answered_at = ? WHERE id = ? AND status = 'open'")
        .bind(answer, email, Date.now(), qid).run()).meta.changes === 1
    : true;
  // compare-and-set on the note, so two answers at once both land
  let prev = photo.note;
  for (let attempt = 0; attempt < 5; attempt++) {
    const note = join(prev);
    if (note.length > MAX_NOTE) break;
    const [w] = await db.batch([
      ...(await noteStatements(db, photo.id, note, email, prev)),
      // the answer's activity row, only if this note write landed (same batch, so never one without the other)
      db.prepare("INSERT INTO activity (at, actor_email, kind, photo_id) SELECT ?1, ?2, 'answer', ?3 WHERE EXISTS (SELECT 1 FROM photos WHERE id = ?3 AND note = ?4)")
        .bind(Date.now(), email, photo.id, note),
    ]);
    if (w.meta.changes === 1) {
      // an answer to the AI's question has no row in `questions`: kept here for the family's week and badges (kudos)
      // only for a question the AI really asked, and only the first answer, as for a family question
      if (!qid) await db.prepare(
        `INSERT OR IGNORE INTO ai_answers (photo_id, question, answered_by, asked_at, answered_at)
         SELECT ?1, ?3, ?2, MIN(a.created_at), ?4
         FROM assertions a, json_each(CASE WHEN json_valid(a.value) AND json_type(a.value) = 'array' THEN a.value ELSE '[]' END) q
         WHERE a.subject_type = 'photo' AND a.subject_id = ?1 AND a.field = 'open_questions' AND q.type = 'text' AND q.value = ?3
         HAVING MAX(a.status NOT IN ('superseded','rejected') AND a.pending = 0) = 1`,
      ).bind(photo.id, email, text, Date.now()).run();
      forgetCounts(email);
      return c.json({ ok: true, note, first });
    }
    prev = (await db.prepare("SELECT note FROM photos WHERE id = ?").bind(photo.id).first<{ note: string | null }>())?.note ?? null;
  }
  return c.json({ error: "the photo's note is full or busy; try again" }, 409);
});
