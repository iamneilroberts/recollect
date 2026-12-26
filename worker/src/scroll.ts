// The scroll feed (#/feed): one photo per card, newest-feed style, with reactions, the newest comment and at most one
// quick question. Ranked for the person scrolling: photos they are confirmed in first, then their close family (parents,
// children, spouses, siblings), then those people's close family, then everyone else. Within a circle, recent activity,
// photos that need help and photos not seen lately rank higher. Every answer on a card goes through an existing route
// (faces, bulk apply, comments, reactions, feed skips); nothing here writes a field or names a face.
//
// Seen: the app reports each card once it is on screen (POST /scroll/seen) and the feed leaves those photos out for
// SEEN_MS. Paging: a cursor holds the time the scroll started, the last score and the last key. Activity and "seen
// before" are counted as of that time and photos added later wait for the next scroll, so pages do not shift under
// the reader. A photo whose score changes because the reader answered on it was already reported seen, so it is left
// out of later pages either way.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { EMOJIS } from "./comments";
import { plainMentions } from "./mentions";
import { NO_DATE } from "./help";
import { withListFields } from "./shown";
import { isSensitive, notHidden } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
const DAY = 86_400_000;
/** A photo scrolled past stays out of the feed this long. */
export const SEEN_MS = 3 * DAY;
/** Seen rows are kept this long; a photo seen in this time (but not in SEEN_MS) ranks a little lower. */
const KEEP_MS = 30 * DAY;
/** Comments, reactions, faces named and typed details this recent count as activity. */
const ACTIVE_MS = 14 * DAY;
export const PAGE = 10;
const MAX_SEEN = 50;

/** Listed photos: ready fronts, kept, not hidden (#17). Sensitive ones are listed and blurred in the app. */
const FRONT = `p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL AND ${notHidden("p")}`;

type Circles = { me: string | null; close: string[]; wider: string[] };

/** The person linked to this account, their close family, and their close family's close family. */
export async function circles(db: D1Database, email: string): Promise<Circles> {
  const me = (await db.prepare("SELECT person_id FROM users WHERE email = ?").bind(email).first<{ person_id: string | null }>())?.person_id ?? null;
  if (!me) return { me: null, close: [], wider: [] };
  const { results } = await db.prepare("SELECT person_a, person_b, type FROM relationships").all<{ person_a: string; person_b: string; type: string }>();
  const parents = new Map<string, string[]>(), children = new Map<string, string[]>(), spouses = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, k: string, v: string) => m.set(k, [...(m.get(k) ?? []), v]);
  for (const r of results) {
    if (r.type === "parent") { add(children, r.person_a, r.person_b); add(parents, r.person_b, r.person_a); }
    else { add(spouses, r.person_a, r.person_b); add(spouses, r.person_b, r.person_a); }
  }
  const near = (x: string) => {
    const out = new Set([...(parents.get(x) ?? []), ...(children.get(x) ?? []), ...(spouses.get(x) ?? [])]);
    for (const pa of parents.get(x) ?? []) for (const sib of children.get(pa) ?? []) out.add(sib);
    out.delete(x);
    return out;
  };
  const close = near(me);
  const wider = new Set<string>();
  for (const c of close) for (const w of near(c)) if (w !== me && !close.has(w)) wider.add(w);
  return { me, close: [...close], wider: [...wider] };
}

type Cursor = { t: number; s: number; k: string };
const encode = (c: Cursor) => btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function decode(v: string, now: number): Cursor | null {
  try {
    const c = JSON.parse(atob(v.replace(/-/g, "+").replace(/_/g, "/")));
    return Number.isInteger(c?.t) && c.t <= now && Number.isInteger(c.s) && typeof c.k === "string" && /^[0-9A-Z]{1,60}$/.test(c.k) ? c : null;
  } catch { return null; }
}

export const RANK_SQL = `WITH cl AS (
       SELECT f.photo_id, MAX(CASE WHEN f.person_id = ?2 THEN 3 WHEN f.person_id IN (SELECT value FROM json_each(?3)) THEN 2 ELSE 1 END) AS tier
       FROM faces f WHERE f.status = 'confirmed'
         AND f.person_id IN (SELECT ?2 UNION ALL SELECT value FROM json_each(?3) UNION ALL SELECT value FROM json_each(?4))
       GROUP BY f.photo_id),
     act AS (
       SELECT photo_id, COUNT(*) AS n FROM (
         SELECT photo_id FROM comments WHERE created_at >= ?5 AND created_at < ?6
         UNION ALL SELECT photo_id FROM reactions WHERE created_at >= ?5 AND created_at < ?6
         UNION ALL SELECT photo_id FROM faces WHERE likely(status = 'confirmed') AND confirmed_at >= ?5 AND confirmed_at < ?6
         UNION ALL SELECT subject_id FROM assertions WHERE source = 'user' AND locked = 1 AND +subject_type = 'photo' AND created_at >= ?5 AND created_at < ?6)
       GROUP BY photo_id),
     base AS MATERIALIZED (
       SELECT p.id, p.copies_v, p.rotation, p.width, p.height, COALESCE(cl.tier, 0) AS tier, ${isSensitive("p")} AS sens,
              ${NO_DATE} AS nodate, p.unidentified_count > 0 AS unnamed, MIN(COALESCE(act.n, 0), 10) * 3 AS busy, s.seen_at
       FROM photos p LEFT JOIN cl ON cl.photo_id = p.id LEFT JOIN act ON act.photo_id = p.id
            LEFT JOIN feed_seen s ON s.email = ?1 AND s.photo_id = p.id
       WHERE ${FRONT} AND p.ready_at <= ?6 AND (s.seen_at IS NULL OR s.seen_at < ?7)),
     ranked AS (
       SELECT *, tier * 100 + busy + CASE WHEN sens THEN 0 ELSE (unnamed + nodate) * CASE WHEN tier = 0 THEN 20 ELSE 10 END END
                 + CASE WHEN seen_at IS NULL OR seen_at < ?8 THEN 10 ELSE 0 END AS score,
              substr(id, 11) || id AS k
       FROM base)
     SELECT * FROM ranked WHERE ?9 IS NULL OR score < ?9 OR (score = ?9 AND k > ?10)
     ORDER BY score DESC, k LIMIT ?11`;

/**
 * One page of the ranked feed, after `cur`. Score: circle × 100 (me 3, close family 2, their families 1), then up to
 * 30 for recent activity, 10 for each kind of help a photo needs (faces to name, no date; twice that outside the
 * family circles, so the fill leans to photos that need help; none for sensitive photos, which get no question),
 * and 10 when not seen in the last KEEP_MS. Ties go by the random part of the id, so equal photos come in no set order.
 */
export async function rankedPage(db: D1Database, email: string, cur: Cursor | null, now = Date.now()) {
  const t = cur?.t ?? now;
  const c = await circles(db, email);
  const { results } = await db.prepare(RANK_SQL).bind(email, c.me, JSON.stringify(c.close), JSON.stringify(c.wider), t - ACTIVE_MS, t, now - SEEN_MS, t - KEEP_MS,
    cur?.s ?? null, cur?.k ?? "", PAGE + 1).all<any>();
  const page = results.slice(0, PAGE);
  const last = page[page.length - 1];
  return { rows: page, next: results.length > PAGE ? encode({ t, s: last.score, k: last.k }) : null };
}

const crop = (r: any) => ({ face_id: r.face_id, photo_id: r.photo_id, copies_v: r.copies_v, rotation: r.rotation, x: r.x, y: r.y, w: r.w, h: r.h });

/** The cards for a page of photos: people, reactions, the newest comment and one question, in a few batched reads. */
async function cards(db: D1Database, email: string, rows: any[]) {
  const ids = JSON.stringify(rows.map((r) => r.id));
  const [listed, people, reacts, newest, sugg, unknown, skips] = await Promise.all([
    withListFields(db, rows.map((r) => ({ id: r.id as string }))),
    db.prepare(
      `SELECT f.photo_id, pe.id, pe.display_name AS name FROM faces f JOIN people pe ON pe.id = f.person_id
       WHERE f.status = 'confirmed' AND f.photo_id IN (SELECT value FROM json_each(?1))
       GROUP BY f.photo_id, pe.id ORDER BY f.photo_id, MIN(f.x)`,
    ).bind(ids).all<{ photo_id: string; id: string; name: string }>(),
    db.prepare(
      `SELECT photo_id, emoji, COUNT(*) AS n, MAX(email = ?2) AS mine FROM reactions WHERE photo_id IN (SELECT value FROM json_each(?1)) GROUP BY photo_id, emoji`,
    ).bind(ids, email).all<{ photo_id: string; emoji: string; n: number; mine: number }>(),
    db.prepare(
      `SELECT photo_id, author, text, created_at, n, (SELECT pe.display_name FROM users u JOIN people pe ON pe.id = u.person_id WHERE u.email = author) AS name
       FROM (SELECT c.*, ROW_NUMBER() OVER (PARTITION BY c.photo_id ORDER BY c.created_at DESC, c.id DESC) AS rn, COUNT(*) OVER (PARTITION BY c.photo_id) AS n
             FROM comments c WHERE c.photo_id IN (SELECT value FROM json_each(?1)))
       WHERE rn = 1`,
    ).bind(ids).all<{ photo_id: string; author: string; text: string; created_at: number; n: number; name: string | null }>(),
    db.prepare(
      `SELECT f.id AS face_id, f.photo_id, f.x, f.y, f.w, f.h, pe.id AS person_id, pe.display_name FROM faces f JOIN people pe ON pe.id = f.person_id
       WHERE f.status = 'suggested' AND f.photo_id IN (SELECT value FROM json_each(?1)) ORDER BY f.match_score DESC, f.id`,
    ).bind(ids).all<any>(),
    db.prepare(
      `SELECT f.id AS face_id, f.photo_id, f.x, f.y, f.w, f.h FROM faces f
       WHERE f.status = 'unknown' AND f.manual = 0 AND f.photo_id IN (SELECT value FROM json_each(?1)) ORDER BY f.w * f.h DESC, f.id`,
    ).bind(ids).all<any>(),
    db.prepare("SELECT key FROM feed_skips WHERE email = ? AND until > ? AND (key LIKE 'face:%' OR key LIKE 'date:%')").bind(email, Date.now()).all<{ key: string }>(),
  ]);
  const skipped = new Set(skips.results.map((s) => s.key));
  const by = <T extends { photo_id: string }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) m.set(x.photo_id, [...(m.get(x.photo_id) ?? []), x]);
    return m;
  };
  const [ppl, rx, sg, uk] = [by(people.results), by(reacts.results), by(sugg.results), by(unknown.results)];
  const nw = new Map(newest.results.map((r) => [r.photo_id, r]));
  return rows.map((r, i) => {
    const photo = { photo_id: r.id, copies_v: r.copies_v, rotation: r.rotation };
    const face = (f: any) => crop({ ...f, ...photo });
    // at most one question, and none on a sensitive photo: a suggestion to say yes or no to, then a date, then a face to name
    let question: unknown = null;
    if (!listed[i].sensitive) {
      const s = sg.get(r.id)?.find((f) => !skipped.has(`face:${f.face_id}`));
      const u = uk.get(r.id)?.find((f) => !skipped.has(`face:${f.face_id}`));
      question = s ? { kind: "face", face: face(s), person: { id: s.person_id, name: s.display_name } }
        : r.nodate && !skipped.has(`date:${r.id}`) ? { kind: "date" }
        : u ? { kind: "who", face: face(u) } : null;
    }
    const c = nw.get(r.id);
    return {
      id: r.id, copies_v: r.copies_v, rotation: r.rotation, width: r.width, height: r.height,
      caption: listed[i].caption, date_label: listed[i].date_label, sensitive: listed[i].sensitive,
      people: (ppl.get(r.id) ?? []).map((p) => ({ id: p.id, name: p.name })),
      reactions: EMOJIS.flatMap((emoji) => { const x = rx.get(r.id)?.find((y) => y.emoji === emoji); return x ? [{ emoji, count: x.n, mine: !!x.mine }] : []; }),
      comments: { count: c?.n ?? 0, newest: c ? { author_name: c.name ?? c.author.split("@")[0], text: plainMentions(c.text), created_at: c.created_at, mine: c.author === email } : null },
      question,
    };
  });
}

export const scrollApi = new Hono<HEnv>();

/** GET /api/scroll[?cursor=]: the next page of cards, and the cursor for the one after (null at the end). */
scrollApi.get("/scroll", async (c) => {
  const now = Date.now(), raw = c.req.query("cursor");
  const cur = raw ? decode(raw, now) : null;
  if (raw && !cur) return c.json({ error: "bad cursor" }, 400);
  const db = c.env.DB, email = c.get("email");
  const { rows, next } = await rankedPage(db, email, cur, now);
  return c.json({ photos: await cards(db, email, rows), next, emojis: EMOJIS });
});

/** {photo_ids}: these cards were on screen. They stay out of the feed for SEEN_MS. Unknown or hidden ids are ignored. */
scrollApi.post("/scroll/seen", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  const ids = b?.photo_ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_SEEN || !ids.every((x: unknown) => typeof x === "string" && ID_RE.test(x)))
    return c.json({ error: "invalid body" }, 400);
  const db = c.env.DB, email = c.get("email"), now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM feed_seen WHERE email = ? AND seen_at < ?").bind(email, now - KEEP_MS),
    // only listed photos: an id that does not exist, or is hidden, leaves no row
    db.prepare(`INSERT OR REPLACE INTO feed_seen (email, photo_id, seen_at) SELECT ?1, p.id, ?2 FROM photos p WHERE p.id IN (SELECT value FROM json_each(?3)) AND ${FRONT}`)
      .bind(email, now, JSON.stringify([...new Set(ids)])),
  ]);
  return c.json({ ok: true });
});
