// Memories (#31): themed galleries the homelab builds with Claude from what the archive already says about the photos
// (text only: captions, dates, places, events, tags and the names on confirmed faces; no images, no faces). Each theme
// becomes a read-only album of kind 'memory'. It stays in the vault: nothing is shared on its own, and sharing one goes
// through the usual share link and sharing checks.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { shownValues } from "./shown";
import { notFlagged } from "./visibility";
import { newId } from "./ulid";

const ID_RE = /^[0-9A-Z]{26}$/;
const FRONT = "p.status = 'ready' AND p.discarded = 0 AND p.back_of IS NULL";
// a memory never uses a hidden or sensitive photo (#17, #20): not sent to Claude, not put in an album
const USABLE = `${FRONT} AND ${notFlagged("p")}`;
export const MEMORIES_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_PHOTOS = 30;
const MAX_CONTEXT = 1500;
const MAX_THEMES = 8;
const FIELDS = ["caption", "date_earliest", "date_latest", "place", "event", "occasion", "scene", "tags"];

const JOB = (db: D1Database, now: number, extra: string, ...args: unknown[]) => db.prepare(
  `INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
   SELECT 'memories-' || ?1 || '-' || lower(hex(randomblob(4))), 'memories', 'queued', '{}', ?1, ?1
   WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'memories' AND status IN ('queued','running'))${extra}`,
).bind(now, ...args);

/** Weekly, once enough photos have been described. */
export const queueMemories = (db: D1Database, now: number) => JOB(db, now,
  ` AND NOT EXISTS (SELECT 1 FROM jobs WHERE kind = 'memories' AND updated_at > ?2)
    AND (SELECT COUNT(*) FROM photos p WHERE ${FRONT} AND p.enrich_status = 'done') >= ${MIN_PHOTOS}`, now - MEMORIES_COOLDOWN_MS);

const key = (t: string) => t.trim().toLowerCase().replace(/\s+/g, " ");

export const memoriesAgent = new Hono<HEnv>();

memoriesAgent.get("/memories/context", async (c) => {
  const db = c.env.DB;
  const { results: rows } = await db.prepare(
    `SELECT p.id, p.batch_id FROM photos p WHERE ${USABLE} AND p.enrich_status = 'done' ORDER BY p.batch_id, p.seq LIMIT ${MAX_CONTEXT}`,
  ).all<{ id: string; batch_id: string }>();
  const ids = rows.map((r) => r.id);
  const [shown, faces, people, existing, dismissed] = await Promise.all([
    shownValues(db, ids, FIELDS),
    db.prepare(
      `SELECT f.photo_id, pe.display_name AS name FROM faces f JOIN people pe ON pe.id = f.person_id
       WHERE f.status = 'confirmed' AND f.photo_id IN (SELECT value FROM json_each(?)) ORDER BY f.photo_id, f.x`,
    ).bind(JSON.stringify(ids)).all<{ photo_id: string; name: string }>(),
    db.prepare(
      `SELECT display_name AS name, relation_to_me AS relation, birth_year FROM people
       WHERE id IN (SELECT person_id FROM faces WHERE status = 'confirmed') ORDER BY display_name COLLATE NOCASE`,
    ).all(),
    db.prepare("SELECT title FROM albums WHERE kind = 'memory' ORDER BY created_at").all<{ title: string }>(),
    db.prepare("SELECT title FROM memory_dismissed ORDER BY dismissed_at").all<{ title: string }>(),
  ]);
  const names = new Map<string, string[]>();
  for (const f of faces.results) names.set(f.photo_id, [...(names.get(f.photo_id) ?? []), f.name]);
  const val = (id: string, f: string) => shown.get(id)?.[f]?.value ?? null;
  const placeText = (v: any) => (v && typeof v === "object" ? ["name", "city", "state", "country"].map((k) => v[k]).filter(Boolean).join(", ") || null : null);
  return c.json({
    photos: rows.map(({ id, batch_id }) => ({
      id, batch: batch_id, date_earliest: val(id, "date_earliest"), date_latest: val(id, "date_latest"), place: placeText(val(id, "place")),
      event: val(id, "event"), occasion: val(id, "occasion"), scene: val(id, "scene"), caption: val(id, "caption"),
      tags: val(id, "tags") ?? [], people: names.get(id) ?? [],
    })),
    people: people.results,
    existing: existing.results.map((r) => r.title),
    dismissed: dismissed.results.map((r) => r.title),
  });
});

type Theme = { title: string; intro: string; photo_ids: string[] };

export function validateMemoriesResult(r: unknown): { ok: true; value: Theme[] } | { ok: false; error: string } {
  const themes = (r as any)?.themes;
  if (typeof r !== "object" || r === null || Object.keys(r).length !== 1 || !Array.isArray(themes) || themes.length > MAX_THEMES)
    return { ok: false, error: `result must be {themes} with at most ${MAX_THEMES}` };
  for (const t of themes) {
    if (typeof t !== "object" || t === null || Object.keys(t).length !== 3) return { ok: false, error: "theme must be {title, intro, photo_ids}" };
    if (typeof t.title !== "string" || !t.title.trim() || t.title.length > 80) return { ok: false, error: "bad title" };
    if (typeof t.intro !== "string" || t.intro.length > 400) return { ok: false, error: "bad intro" };
    const ids = t.photo_ids;
    if (!Array.isArray(ids) || ids.length < 4 || ids.length > 60 || !ids.every((x) => typeof x === "string" && ID_RE.test(x)) || new Set(ids).size !== ids.length)
      return { ok: false, error: "photo_ids must be 4 to 60 distinct photo ids" };
  }
  return { ok: true, value: themes };
}

/** New memories: a title already used or removed is skipped, and photos no longer shown are left out. */
export async function applyMemoriesResult(db: D1Database, themes: Theme[]) {
  const [taken, shown] = await Promise.all([
    db.prepare("SELECT title FROM albums WHERE kind = 'memory' UNION ALL SELECT title FROM memory_dismissed").all<{ title: string }>(),
    db.prepare(`SELECT p.id FROM photos p WHERE ${USABLE} AND p.id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(themes.flatMap((t) => t.photo_ids))).all<{ id: string }>(),
  ]);
  const used = new Set(taken.results.map((r) => key(r.title)));
  const ok = new Set(shown.results.map((r) => r.id));
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  let made = 0;
  for (const t of themes) {
    const ids = t.photo_ids.filter((id) => ok.has(id));
    if (used.has(key(t.title)) || ids.length < 4) continue;
    used.add(key(t.title));
    const id = newId();
    made++;
    stmts.push(db.prepare("INSERT INTO albums (id, title, created_by, created_at, updated_at, kind, intro) VALUES (?, ?, 'memories', ?, ?, 'memory', ?)")
      .bind(id, t.title.trim(), now, now, t.intro.trim() || null));
    ids.forEach((pid, i) => stmts.push(db.prepare("INSERT INTO album_photos (album_id, photo_id, position, added_by, added_at) VALUES (?, ?, ?, 'memories', ?)")
      .bind(id, pid, i + 1, now)));
  }
  if (stmts.length) await db.batch(stmts);
  return made;
}

// ---- browser ----

export const memoriesApi = new Hono<HEnv>();

memoriesApi.get("/memories", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.title, a.intro,
            (SELECT COUNT(*) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND ${FRONT}) AS photo_count,
            cp.id AS c_id, cp.copies_v AS c_v, cp.rotation AS c_rot
     FROM albums a
     LEFT JOIN photos cp ON cp.id = (SELECT p.id FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
                                     WHERE ap.album_id = a.id AND ${FRONT} ORDER BY ap.position LIMIT 1)
     WHERE a.kind = 'memory' ORDER BY a.created_at DESC, a.id`,
  ).all<any>();
  return c.json({
    memories: results.filter((r) => r.photo_count > 0).map((r) => ({
      id: r.id, title: r.title, intro: r.intro, photo_count: r.photo_count,
      cover: r.c_id ? { id: r.c_id, copies_v: r.c_v, rotation: r.c_rot } : null,
    })),
  });
});

/** An admin asks for new memories now (still one job at a time). */
memoriesApi.post("/memories/refresh", async (c) => {
  if (c.get("role") !== "admin") return c.json({ error: "forbidden" }, 403);
  const r = await JOB(c.env.DB, Date.now(), "").run();
  return c.json({ queued: r.meta.changes > 0 });
});

/** Removing a memory (albums DELETE) remembers its title so it is not made again. */
export const dismissMemory = (db: D1Database, title: string, email: string) =>
  db.prepare("INSERT OR IGNORE INTO memory_dismissed (title_key, title, dismissed_by, dismissed_at) VALUES (?, ?, ?, ?)")
    .bind(key(title), title, email, Date.now());
