// Same print scanned twice? (issue #1 step 5). The homelab hashes each photo's web copy (recollectd/dhash.py: a
// difference hash at 4 turns, after flat edges are trimmed) and scores its sharpness. Pairs whose hashes differ in at
// most MAX_DIST of 64 bits are worked out on each request, like the place and people hygiene (#38); only the answers
// are stored. "Keep" copies what a person confirmed on the other scan to the kept one (bulk apply's rules, bulk.ts) and
// moves the other scan to Hidden, where whoever kept it (or an admin) can unhide it. No AI: the reasons are facts.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { bulkApply } from "./bulk";
import { audit } from "./egress";
import { enrichFollows } from "./privacy";
import { shownValues, withListFields } from "./shown";
import { notHidden, unseenIds } from "./visibility";

const ID_RE = /^[0-9A-Z]{26}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;
/**
 * Bits of 64 that may differ. Copies of one print (resized, re-encoded, a white border cropped off) differ in 0 to 3 in
 * the tests; different photos in 20 or more. 6 also keeps the index exact: 8 bytes, at most 6 differ, so 2 are equal.
 */
export const MAX_DIST = 6;
const SHARPER = 1.1; // a scan "looks sharper" when its score is at least this much higher
const MAX_PAIRS = 200;
// a document is left out: different text pages look alike to a 64-bit hash
const pairable = (t: string) =>
  `${t}.status = 'ready' AND ${t}.discarded = 0 AND ${t}.back_of IS NULL AND ${t}.dhash IS NOT NULL AND ${t}.duplicate_of IS NULL
   AND ${t}.media IS NOT 'document' AND ${notHidden(t)}`;

const pop = (x: number) => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
};
const bits = (a: string, b: string) =>
  pop(parseInt(a.slice(0, 8), 16) ^ parseInt(b.slice(0, 8), 16)) + pop(parseInt(a.slice(8, 16), 16) ^ parseInt(b.slice(8, 16), 16));
const turn = (h: string, k: number) => h.slice(16 * k, 16 * k + 16);
/** The fewest differing bits between one photo upright and the other at any turn, either way round. */
export function distance(a: string, b: string): number {
  let d = 64;
  for (let k = 0; k < 4; k++) d = Math.min(d, bits(turn(a, 0), turn(b, k)), bits(turn(a, k), turn(b, 0)));
  return d;
}
/** Every pair of bytes of a 16-digit hash, with their places, as a number: two hashes within MAX_DIST share one. */
const keys = (h: string) => {
  const by = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => parseInt(h.slice(2 * i, 2 * i + 2), 16));
  const out: number[] = [];
  for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) out.push(((i * 8 + j) << 16) | (by[i] << 8) | by[j]);
  return out;
};

export type Pair = { a: string; b: string; dist: number };

/** Pairs (a < b) within MAX_DIST, closest first, leaving out `skip` ("a|b"). Indexed, so not every pair is compared. */
export function likelyPairs(rows: { id: string; dhash: string }[], skip: Set<string>): Pair[] {
  // each photo upright in the index, looked up at every turn: 28 keys a photo, so thousands of photos stay small
  const idx = new Map<number, number[]>();
  rows.forEach((r, n) => {
    for (const k of keys(turn(r.dhash, 0))) {
      const l = idx.get(k);
      if (l) l.push(n); else idx.set(k, [n]);
    }
  });
  const out = new Map<string, Pair>();
  rows.forEach((r, n) => {
    for (let t = 0; t < 4; t++) for (const k of keys(turn(r.dhash, t))) for (const m of idx.get(k) ?? []) {
      if (m === n) continue;
      const [a, b] = r.id < rows[m].id ? [r, rows[m]] : [rows[m], r];
      const key = `${a.id}|${b.id}`;
      if (out.has(key) || skip.has(key)) continue;
      const dist = distance(a.dhash, b.dhash);
      if (dist <= MAX_DIST) out.set(key, { a: a.id, b: b.id, dist });
    }
  });
  return [...out.values()].sort((x, y) => x.dist - y.dist || (x.a < y.a ? -1 : 1));
}

async function allPairs(db: D1Database) {
  const [rows, gone] = await Promise.all([
    db.prepare(`SELECT p.id, p.dhash FROM photos p WHERE ${pairable("p")} AND length(p.dhash) = 64`).all<{ id: string; dhash: string }>(),
    db.prepare("SELECT a || '|' || b AS k FROM duplicate_dismissed").all<{ k: string }>(),
  ]);
  return likelyPairs(rows.results, new Set(gone.results.map((r) => r.k)));
}

export const samePrintCount = async (db: D1Database) => (await allPairs(db)).length;

type Side = { id: string; rotation: number; copies_v: number; batch_id: string; batch_title: string | null; scanned_at: number | null;
  ready_at: number | null; media: string | null; sharpness: number | null };

/** Both scans' list fields, which looks sharper, and why Recollect thinks they are one photo. */
async function detail(db: D1Database, pairs: Pair[]) {
  const ids = [...new Set(pairs.flatMap((p) => [p.a, p.b]))];
  if (!ids.length) return [];
  const list = JSON.stringify(ids);
  const [{ results: rows }, { results: tags }] = await Promise.all([
    db.prepare(
      `SELECT p.id, p.rotation, p.copies_v, p.batch_id, b.title AS batch_title, p.scanned_at, p.ready_at, p.media, p.sharpness
       FROM photos p LEFT JOIN batches b ON b.id = p.batch_id WHERE p.id IN (SELECT value FROM json_each(?))`,
    ).bind(list).all<Side>(),
    db.prepare(
      `SELECT DISTINCT f.photo_id, f.person_id, pe.display_name FROM faces f JOIN people pe ON pe.id = f.person_id
       WHERE f.status = 'confirmed' AND f.photo_id IN (SELECT value FROM json_each(?)) ORDER BY pe.display_name`,
    ).bind(list).all<{ photo_id: string; person_id: string; display_name: string }>(),
  ]);
  const side = new Map((await withListFields(db, rows)).map((r) => [r.id, r]));
  return pairs.map(({ a, b, dist }) => {
    const [x, y] = [side.get(a)!, side.get(b)!];
    const sx = x.sharpness, sy = y.sharpness;
    const sharper = sx != null && sy != null && Math.max(sx, sy) >= SHARPER * Math.min(sx, sy) ? (sx > sy ? a : b) : null;
    const onB = new Set(tags.filter((t) => t.photo_id === b).map((t) => t.person_id));
    const same = tags.filter((t) => t.photo_id === a && onB.has(t.person_id)).map((t) => t.display_name);
    const reasons = [
      dist === 0 ? "the pictures match exactly" : "the pictures match closely",
      ...(same.length ? [`same faces (${same.join(", ")})`] : []),
      ...(x.date_label && x.date_label === y.date_label ? [`both dated ${x.date_label}`] : []),
    ];
    // the one to keep: the sharper, else the earlier scan
    const first = (x.scanned_at ?? 0) <= (y.scanned_at ?? 0) ? a : b;
    return { a: x, b: y, distance: dist, sharper, keep: sharper ?? first, reasons };
  });
}

export const duplicatesApi = new Hono<HEnv>();

duplicatesApi.get("/duplicates/count", async (c) => c.json({ count: await samePrintCount(c.env.DB) }));

duplicatesApi.get("/duplicates", async (c) => {
  const pairs = await allPairs(c.env.DB);
  return c.json({ total: pairs.length, pairs: await detail(c.env.DB, pairs.slice(0, MAX_PAIRS)) });
});

const FIELDS = ["date_earliest", "date_latest", "place", "event", "description"];

/**
 * {a, b, action: "keep", keep} | {a, b, action: "both" | "different"}. "both" and "different" are remembered, so the pair
 * is not asked again. "keep": what a person confirmed on the other scan (dates, place, event, description, people) is
 * copied to the kept one where it has nothing, or only an AI or batch value (bulk apply); then the other scan is hidden.
 * Nothing is deleted. Any member may answer: only a pair Recollect suggests now can be resolved, and the picture stays
 * visible in the scan kept.
 */
duplicatesApi.post("/duplicates/resolve", async (c) => {
  const db = c.env.DB, email = c.get("email"), role = c.get("role");
  const r: any = await c.req.json().catch(() => null);
  const keep = r?.action === "keep";
  const shape = keep ? ["a", "b", "action", "keep"] : ["a", "b", "action"];
  if (typeof r !== "object" || r === null || Array.isArray(r) || Object.keys(r).length !== shape.length || !shape.every((k) => k in r) ||
      !ID_RE.test(r.a) || !ID_RE.test(r.b) || r.a === r.b || !(keep || r.action === "both" || r.action === "different") ||
      (keep && r.keep !== r.a && r.keep !== r.b)) return c.json({ error: "invalid body" }, 400);
  const [a, b] = r.a < r.b ? [r.a, r.b] : [r.b, r.a];
  if ((await unseenIds(db, [a, b], email, role)).size) return c.json({ error: "not found" }, 404);

  if (!keep) {
    if (await db.prepare("SELECT 1 AS x FROM duplicate_dismissed WHERE a = ? AND b = ?").bind(a, b).first()) return c.json({ ok: true });
  } else if (await db.prepare("SELECT 1 AS x FROM photos WHERE id = ? AND duplicate_of = ?").bind(r.keep === a ? b : a, r.keep).first()) {
    return c.json({ ok: true, copied: null }); // a second tap
  }
  const rows = (await db.prepare(`SELECT p.id, p.dhash FROM photos p WHERE p.id IN (?, ?) AND ${pairable("p")}`).bind(a, b)
    .all<{ id: string; dhash: string }>()).results;
  const dismissed = await db.prepare("SELECT 1 AS x FROM duplicate_dismissed WHERE a = ? AND b = ?").bind(a, b).first();
  if (rows.length !== 2 || dismissed || !rows.every((x) => HASH_RE.test(x.dhash)) || distance(rows[0].dhash, rows[1].dhash) > MAX_DIST)
    return c.json({ error: "not a pair Recollect suggests" }, 409);

  if (!keep) {
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO duplicate_dismissed (a, b, answer, created_by, created_at) VALUES (?, ?, ?, ?, ?)").bind(a, b, r.action, email, Date.now()),
      audit(db, email, "duplicate_dismiss", "photo", a, { b, answer: r.action }),
    ]);
    return c.json({ ok: true });
  }

  const kept: string = r.keep, other = kept === a ? b : a;
  const s = (await shownValues(db, [other], FIELDS)).get(other) ?? {};
  const locked = (f: string) => !!s[f]?.locked;
  const parts: Record<string, unknown>[] = [];
  if (s.date_earliest && s.date_latest && (locked("date_earliest") || locked("date_latest")))
    parts.push({ date_earliest: s.date_earliest.value, date_latest: s.date_latest.value });
  if (locked("place")) parts.push(s.place!.ref_id ? { place_id: s.place!.ref_id } : { place: s.place!.value });
  if (locked("event")) parts.push(s.event!.ref_id ? { event_id: s.event!.ref_id } : { event: s.event!.value });
  if (locked("description")) parts.push({ description: s.description!.value });
  const { results: people } = await db.prepare(
    "SELECT DISTINCT person_id FROM faces WHERE photo_id = ? AND status = 'confirmed' AND person_id IS NOT NULL",
  ).bind(other).all<{ person_id: string }>();
  for (const p of people) parts.push({ person_id: p.person_id });
  const copied = { date: 0, place: 0, event: 0, description: 0, person: 0 };
  let conflicts = 0;
  for (const part of parts) { // one field at a time, so one the kept scan can't take never holds up the rest
    const out = await bulkApply(db, email, role, { photo_ids: [kept], ...part });
    if ("error" in out) continue;
    for (const k of Object.keys(copied) as (keyof typeof copied)[]) copied[k] += out.applied[k];
    conflicts += out.conflicts.length;
  }
  // the kept scan shows the same picture, so it takes the stricter privacy of the two: sensitive if the other was, and
  // the other's per-person "deny" sharing decisions (never its "allow" ones)
  const toSensitive = await db.prepare("SELECT 1 AS x FROM photos k, photos o WHERE k.id = ? AND o.id = ? AND k.sensitive_at IS NULL AND o.sensitive_at IS NOT NULL").bind(kept, other).first();
  await db.batch([
    ...(toSensitive ? [
      db.prepare("UPDATE photos SET sensitive_by = (SELECT sensitive_by FROM photos WHERE id = ?2), sensitive_at = (SELECT sensitive_at FROM photos WHERE id = ?2) WHERE id = ?1 AND sensitive_at IS NULL").bind(kept, other),
      audit(db, email, "flag_sensitive", "photo", kept, { from_duplicate: other }),
      ...enrichFollows(db, kept),
    ] : []),
    db.prepare(
      `INSERT INTO egress_overrides (photo_id, person_id, decision, decided_by, decided_at)
       SELECT ?, person_id, 'deny', decided_by, decided_at FROM egress_overrides WHERE photo_id = ? AND decision = 'deny'
       ON CONFLICT (photo_id, person_id) DO UPDATE SET decision = 'deny', decided_by = excluded.decided_by, decided_at = excluded.decided_at`,
    ).bind(kept, other),
    db.prepare("UPDATE photos SET hidden_by = ?, hidden_at = ?, duplicate_of = ? WHERE id = ? AND hidden_at IS NULL").bind(email, Date.now(), kept, other),
    audit(db, email, "hide", "photo", other, { duplicate_of: kept }),
    ...enrichFollows(db, other),
  ]);
  return c.json({ ok: true, hidden: other, copied, conflicts });
});

// ---- homelab ----

export const duplicatesAgent = new Hono<HEnv>();

/** Photos with no hash yet, for scripts/backfill_dhash.py: 200 at a time in id order, after `after`. */
duplicatesAgent.get("/duplicates/unhashed", async (c) => {
  const after = c.req.query("after") ?? "";
  if (after && !ID_RE.test(after)) return c.json({ error: "bad cursor" }, 400);
  const { results } = await c.env.DB.prepare(
    "SELECT id FROM photos WHERE status = 'ready' AND discarded = 0 AND back_of IS NULL AND dhash IS NULL AND id > ? ORDER BY id LIMIT 200",
  ).bind(after).all();
  return c.json({ photos: results });
});

/** {dhash, sharpness} from the backfill; dhash null = a blank picture. */
duplicatesAgent.post("/photos/:id/dhash", async (c) => {
  const id = c.req.param("id"), b: any = await c.req.json().catch(() => null);
  if (!ID_RE.test(id) || badHash(b)) return c.json({ error: "invalid body" }, 400);
  const up = await c.env.DB.prepare("UPDATE photos SET dhash = ?, sharpness = ? WHERE id = ?").bind(b.dhash ?? null, b.sharpness ?? null, id).run();
  return up.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
});

/** The hash fields of an agent body are wrong (both may be missing or null). */
export const badHash = (b: any) =>
  !b || !(b.dhash == null || (typeof b.dhash === "string" && HASH_RE.test(b.dhash))) ||
  !(b.sharpness == null || (typeof b.sharpness === "number" && Number.isFinite(b.sharpness) && b.sharpness >= 0 && b.sharpness < 1e9));
