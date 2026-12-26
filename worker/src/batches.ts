import { Hono } from "hono";
import type { Env } from "./env";
import { queueMatch } from "./faces";
import { type Priors, sha256Hex, validatePriors } from "./priors";
import { markStale, withListFields } from "./shown";
import { getPlace, Linker } from "./records";
import { isMedia } from "./ingest";
import { newId } from "./ulid";
import { notHidden, unseenIds } from "./visibility";

export type HEnv = { Bindings: Env; Variables: { email: string; role: string } };

type BatchRow = {
  id: string; title: string; context: string; physical_source: string | null; media: string;
  priors: string | null; priors_status: string; created_by: string; created_at: number; updated_at: number;
};

/** The non-null fields of parsed priors, as [field, value, evidence] for assertions. */
export function priorFields(priors: Priors): [string, unknown, string | null][] {
  const ev = priors.evidence;
  const all: [string, unknown, string | null][] = [
    ["people", priors.people.length ? priors.people : null, ev.people],
    ["place", priors.place, ev.place],
    ["date_earliest", priors.date_earliest, ev.dates],
    ["date_latest", priors.date_latest, ev.dates],
    ["event", priors.event, ev.event],
  ];
  return all.filter(([, v]) => v !== null && v !== undefined);
}

/**
 * Statements that (re)write the batch_context assertions of the ready photos in a batch
 * (or of some photos): old unlocked ones become superseded, one new one per non-null prior field.
 * A field a person locked on the photo is left alone and gets no new batch_context assertion.
 * Photos already enriched are marked as able to learn more.
 */
export async function batchContextStatements(
  db: D1Database, batchId: string, priors: Priors | null, context: string, photoIds?: string[],
  link = new Linker(db, "system", true),
): Promise<D1PreparedStatement[]> {
  const only = photoIds ? " AND id IN (SELECT value FROM json_each(?))" : "";
  const onlyArgs = photoIds ? [JSON.stringify(photoIds)] : [];
  const stmts = [
    db.prepare(
      `UPDATE assertions SET status = 'superseded'
       WHERE subject_type = 'photo' AND source = 'batch_context' AND locked = 0 AND status != 'superseded'
         AND subject_id IN (SELECT id FROM photos WHERE batch_id = ?${only})`,
    ).bind(batchId, ...onlyArgs),
    markStale(db, `batch_id = ?${only}`, batchId, ...onlyArgs),
  ];
  if (!priors) return stmts;
  const hash = await sha256Hex(context);
  const now = Date.now();
  for (const [field, raw, evidence] of priorFields(priors)) {
    // the place and event link to records (M5); the batch's priors name the place record it linked to
    const { place_id: hint, ...plain } = field === "place" ? (raw as Priors["place"] & {}) : { place_id: null };
    const value = field === "place" ? plain : raw;
    const ref = await link.ref(field, value, { batch: batchId, lo: priors.date_earliest, hi: priors.date_latest }, hint);
    if (field === "place" && ref)
      stmts.push(db.prepare("UPDATE batches SET priors = json_set(priors, '$.place.place_id', ?) WHERE id = ? AND json_type(priors, '$.place') = 'object'").bind(ref, batchId));
    stmts.push(
      db.prepare(
        `INSERT INTO assertions (subject_type, subject_id, field, value, source, confidence, evidence, status, locked, inputs_hash, created_by, created_at, ref_id)
         SELECT 'photo', id, ?, ?, 'batch_context', NULL, ?, 'proposed', 0, ?, ?, ?, ?
         FROM photos WHERE batch_id = ? AND status = 'ready'${only}
           AND NOT EXISTS (SELECT 1 FROM assertions a WHERE a.subject_type = 'photo' AND a.subject_id = photos.id
                           AND a.field = ? AND a.locked = 1 AND a.status NOT IN ('superseded','rejected'))`,
      ).bind(field, JSON.stringify(value), JSON.stringify(evidence ? [evidence] : []), hash, batchId, now, ref, batchId, ...onlyArgs, field),
    );
  }
  return [...link.stmts.splice(0), ...stmts]; // drained: a caller may share the Linker across batches
}

async function parseStatement(db: D1Database, batchId: string, context: string, creator: string) {
  const now = Date.now();
  const payload = { batch_id: batchId, context, context_hash: await sha256Hex(context), creator };
  return db.prepare(
    "INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'parse_priors', 'queued', ?, ?, ?)",
  ).bind(newId(), JSON.stringify(payload), now, now);
}

const MAX_CONTEXT = 10000;
const okTitle = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 200;
const okSource = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.length <= 200);
const okContext = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_CONTEXT;
const okMedia = (v: unknown) => v === undefined || isMedia(v); // what the batch holds (#5, #6)

export const batches = new Hono<HEnv>();

batches.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT b.id, b.title, b.physical_source, b.media, b.priors_status, b.created_at,
            EXISTS (SELECT 1 FROM batch_activations a WHERE a.batch_id = b.id AND a.stopped_at IS NULL) AS active,
            (SELECT COUNT(*) FROM photos p WHERE p.batch_id = b.id AND p.status = 'ready' AND p.discarded = 0 AND ${notHidden("p")}) AS photo_count
     FROM batches b ORDER BY (b.id = 'unsorted'), b.created_at DESC, b.id DESC`,
  ).all<any>();
  return c.json({ batches: results.map((r) => ({ ...r, active: !!r.active })) });
});

batches.post("/", async (c) => {
  const b: any = await c.req.json().catch(() => null);
  if (!b || !okTitle(b.title) || !(b.context === undefined || okContext(b.context)) || !okSource(b.physical_source) || !okMedia(b.media))
    return c.json({ error: "invalid body" }, 400);
  const id = newId();
  const now = Date.now();
  const context: string = b.context ?? "";
  const parse = context.trim() !== "";
  const stmts = [
    c.env.DB.prepare(
      "INSERT INTO batches (id, title, context, physical_source, media, priors_status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(id, b.title.trim(), context, b.physical_source ?? null, b.media ?? "print", parse ? "parsing" : "none", c.get("email"), now, now),
  ];
  if (parse) stmts.push(await parseStatement(c.env.DB, id, context, c.get("email")));
  await c.env.DB.batch(stmts);
  return c.json(await loadBatch(c.env.DB, id));
});

async function loadBatch(db: D1Database, id: string) {
  const r = await db.prepare(
    `SELECT b.*, EXISTS (SELECT 1 FROM batch_activations a WHERE a.batch_id = b.id AND a.stopped_at IS NULL) AS active
     FROM batches b WHERE b.id = ?`,
  ).bind(id).first<BatchRow & { active: number }>();
  if (!r) return null;
  const priors = r.priors ? JSON.parse(r.priors) : null;
  // a linked place shows its record's current parts
  const rec = priors?.place?.place_id ? await getPlace(db, priors.place.place_id) : null;
  if (rec) priors.place = { name: rec.name, city: rec.city, state: rec.state, country: rec.country, place_id: rec.id };
  return { ...r, priors, active: !!r.active };
}

const getBatchRow = (db: D1Database, id: string) =>
  db.prepare("SELECT * FROM batches WHERE id = ?").bind(id).first<BatchRow>();

batches.get("/:id", async (c) => {
  const b = await loadBatch(c.env.DB, c.req.param("id"));
  return b ? c.json(b) : c.json({ error: "not found" }, 404);
});

batches.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const cur = await getBatchRow(c.env.DB, id);
  if (!cur) return c.json({ error: "not found" }, 404);
  if (id === "unsorted") return c.json({ error: "the unsorted batch cannot be edited" }, 400);
  const b: any = await c.req.json().catch(() => null);
  if (!b || typeof b !== "object" ||
      !(b.title === undefined || okTitle(b.title)) || !(b.context === undefined || okContext(b.context)) ||
      !okSource(b.physical_source) || !okMedia(b.media)) return c.json({ error: "invalid body" }, 400);

  let priors: Priors | null | undefined; // undefined = not touched
  if (b.priors !== undefined) {
    const v = validatePriors(b.priors);
    if (!v.ok) return c.json({ error: v.error }, 400);
    priors = v.value;
  }
  const sets: string[] = [];
  const args: unknown[] = [];
  const set = (col: string, val: unknown) => { sets.push(`${col} = ?`); args.push(val); };
  const extra: D1PreparedStatement[] = [];
  const email = c.get("email");
  if (b.title !== undefined) set("title", b.title.trim());
  if (b.physical_source !== undefined) set("physical_source", b.physical_source);
  if (b.media !== undefined && b.media !== cur.media) set("media", b.media); // applies to scans from now on
  const context: string = b.context ?? cur.context;
  if (b.context !== undefined && b.context !== cur.context) set("context", b.context);
  const contextChanged = context !== cur.context;

  if (priors) {
    set("priors", JSON.stringify(priors));
    set("priors_status", "edited");
    extra.push(...(await batchContextStatements(c.env.DB, id, priors, context, undefined, new Linker(c.env.DB, email, true))), queueMatch(c.env.DB));
  } else if (contextChanged && cur.priors_status !== "edited") {
    if (context.trim() !== "") {
      set("priors_status", "parsing");
      extra.push(await parseStatement(c.env.DB, id, context, email));
    } else {
      set("priors", null);
      set("priors_status", "none");
      extra.push(...(await batchContextStatements(c.env.DB, id, null, context)), queueMatch(c.env.DB));
    }
  }
  if (!sets.length) return c.json(await loadBatch(c.env.DB, id));
  set("updated_at", Date.now());
  await c.env.DB.batch([c.env.DB.prepare(`UPDATE batches SET ${sets.join(", ")} WHERE id = ?`).bind(...args, id), ...extra]);
  return c.json(await loadBatch(c.env.DB, id));
});

batches.post("/:id/parse", async (c) => {
  const id = c.req.param("id");
  const cur = await getBatchRow(c.env.DB, id);
  if (!cur) return c.json({ error: "not found" }, 404);
  if (id === "unsorted" || cur.context.trim() === "") return c.json({ error: "nothing to parse" }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE batches SET priors_status = 'parsing', updated_at = ? WHERE id = ?").bind(Date.now(), id),
    await parseStatement(c.env.DB, id, cur.context, c.get("email")),
  ]);
  return c.json(await loadBatch(c.env.DB, id));
});

batches.post("/:id/start", async (c) => {
  const id = c.req.param("id");
  if (id === "unsorted") return c.json({ error: "the unsorted batch cannot be started" }, 400);
  if (!(await getBatchRow(c.env.DB, id))) return c.json({ error: "not found" }, 404);
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE batch_activations SET stopped_at = ? WHERE stopped_at IS NULL").bind(now),
    c.env.DB.prepare("INSERT INTO batch_activations (batch_id, started_at, started_by) VALUES (?, ?, ?)").bind(id, now, c.get("email")),
  ]);
  return c.json(await loadBatch(c.env.DB, id));
});

batches.post("/:id/stop", async (c) => {
  const id = c.req.param("id");
  if (!(await getBatchRow(c.env.DB, id))) return c.json({ error: "not found" }, 404);
  await c.env.DB.prepare("UPDATE batch_activations SET stopped_at = ? WHERE batch_id = ? AND stopped_at IS NULL")
    .bind(Date.now(), id).run();
  return c.json(await loadBatch(c.env.DB, id));
});

batches.get("/:id/photos", async (c) => {
  const id = c.req.param("id");
  if (!(await getBatchRow(c.env.DB, id))) return c.json({ error: "not found" }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT id, seq, ready_at, scanned_at, width, height, print_w_in, print_h_in, rotation, copies_v, batch_id, back_of,
            faces_total, identified_count, unidentified_count, ignored_count, note, note_status, enrich_status, back_suggest, back_auto
     FROM photos WHERE batch_id = ? AND status = 'ready' AND discarded = 0 AND ${notHidden("photos")} ORDER BY seq DESC LIMIT 500`,
  ).bind(id).all<{ id: string; back_suggest: string | null }>();
  // a suggested front hidden from this user is as if unknown (#4, #17)
  const unseen = await unseenIds(c.env.DB, results.map((r) => r.back_suggest).filter((x): x is string => !!x), c.get("email"), c.get("role"));
  for (const r of results) if (r.back_suggest && unseen.has(r.back_suggest)) r.back_suggest = null;
  return c.json({ photos: await withListFields(c.env.DB, results) });
});

const ID_RE = /^[0-9A-Z]{26}$/;
const MAX_MOVE = 500;

/**
 * Move photos into this batch. A back always moves with its front (and a front with its back), so a pair
 * never ends up split. Moved photos are numbered after the batch's last photo, in scan order. Their
 * batch_context assertions are replaced by this batch's priors; locked fields are left alone.
 */
batches.post("/:id/photos", async (c) => {
  const id = c.req.param("id");
  const target = await getBatchRow(c.env.DB, id);
  if (!target) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  const ids = b?.photo_ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_MOVE || !ids.every((x) => typeof x === "string" && ID_RE.test(x)))
    return c.json({ error: "invalid body" }, 400);
  const sel = JSON.stringify([...new Set(ids)]);
  const { results } = await c.env.DB.prepare(
    `SELECT id, batch_id, status FROM photos
     WHERE id IN (SELECT value FROM json_each(?1))
        OR back_of IN (SELECT value FROM json_each(?1))
        OR id IN (SELECT back_of FROM photos WHERE id IN (SELECT value FROM json_each(?1)))`,
  ).bind(sel).all<{ id: string; batch_id: string; status: string }>();
  const unseen = await unseenIds(c.env.DB, results.map((r) => r.id), c.get("email"), c.get("role")); // hidden from this user: as if unknown
  const found = new Set(results.map((r) => r.id).filter((x) => !unseen.has(x)));
  if (!ids.every((x: string) => found.has(x))) return c.json({ error: "unknown photo" }, 400);
  const moving = results.filter((r) => r.status === "ready" && r.batch_id !== id).map((r) => r.id);
  if (!moving.length) return c.json({ moved: 0, batch_id: id });
  const mv = JSON.stringify(moving);
  // The base excludes the moving rows and the rank depends only on scanned_at and id, so the result does not
  // depend on the order SQLite updates rows in. One D1 batch is one transaction.
  const update = c.env.DB.prepare(
    `UPDATE photos SET batch_id = ?1,
       seq = (SELECT COALESCE(MAX(seq), 0) FROM photos WHERE batch_id = ?1 AND id NOT IN (SELECT value FROM json_each(?2)))
           + (SELECT COUNT(*) FROM photos q WHERE q.id IN (SELECT value FROM json_each(?2))
                AND (COALESCE(q.scanned_at, 0) < COALESCE(photos.scanned_at, 0)
                     OR (COALESCE(q.scanned_at, 0) = COALESCE(photos.scanned_at, 0) AND q.id < photos.id))) + 1
     WHERE id IN (SELECT value FROM json_each(?2))`,
  ).bind(id, mv);
  const priors = target.priors ? (JSON.parse(target.priors) as Priors) : null;
  await c.env.DB.batch([update, ...(await batchContextStatements(c.env.DB, id, priors, target.context, moving)), queueMatch(c.env.DB)]);
  return c.json({ moved: moving.length, batch_id: id });
});
