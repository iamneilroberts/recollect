// M5 "I remembered something" (docs/summaries/m5-plan.md §3, DESIGN §5): a note on a batch, person, place or event is
// read by the parse_note homelab job into proposed changes; a person confirms them on one screen. After apply:
// level 1 is free (photos read places and events through their records), level 2 re-runs face matching starting from
// the affected people's photos, level 3 queues a Claude re-check of every photo whose inputs changed (no cap,
// decision 3). Locked photo fields are never touched: batch priors go through batchContextStatements.
import { Hono } from "hono";
import { batchContextStatements, type HEnv } from "./batches";
import { audit } from "./egress";
import { forgetGedcom } from "./gedcom";
import { insertPerson, queueMatch, queueMatchFocus, validatePerson } from "./faces";
import type { Priors } from "./priors";
import {
  BAD, columns, EVENT_RULES, syncPriors, getEvent, getPlace, ID_RE, Linker, parseList, photoItems, PLACE_RULES, recordProblem, renamed, type Rule, shownLinks,
} from "./records";
import { markStale, shownValues } from "./shown";
import { newId } from "./ulid";
import { notFlagged, notHidden } from "./visibility";

export const MAX_TEXT = 2000;
const MAX_PROPOSALS = 30;
const TARGETS = ["batch", "person", "place", "event"];
const TABLE: Record<string, string> = { batch: "batches", person: "people", place: "places", event: "events" };
const NEW_REF = /^new:(\d{1,2})$/;
const DIFF_FIELDS = ["place", "event", "date_earliest", "date_latest"];

// ---- proposals ----

export type Proposal = Record<string, unknown> & { kind: string; evidence: string | null };
type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const isRef = (v: unknown): v is string => typeof v === "string" && (ID_RE.test(v) || NEW_REF.test(v));
const refRule: Rule = (v) => (v === null ? null : isRef(v) ? v : BAD);
const evidence: Rule = (v) => (v === null || v === undefined ? null : typeof v === "string" && v.length <= 300 ? v.trim() || null : BAD);

/** The person fields a note may set, through the people route's own rules. */
const personRule = (field: string): Rule => (v) => {
  const r = validatePerson({ [field]: v }, true);
  return r.ok ? ((r.value as any)[field] ?? null) : BAD;
};
const PERSON_RULES: Record<string, Rule> = Object.fromEntries(
  ["full_name", "relation_to_me", "birth_year", "death_year", "nicknames"].map((f) => [f, personRule(f)]));
const BATCH_RULES: Record<string, Rule> = { date_earliest: EVENT_RULES.date_earliest, date_latest: EVENT_RULES.date_latest, place: refRule };
/** Fields an update may set, per target type. A place or event name cannot be cleared. */
const UPDATE_RULES: Record<string, Record<string, Rule>> = {
  place: PLACE_RULES,
  event: { ...EVENT_RULES, place_id: refRule },
  person: PERSON_RULES,
  batch: BATCH_RULES,
};
const NEW_RULES: Record<string, Record<string, Rule>> = {
  new_person: { display_name: personRule("display_name"), ...PERSON_RULES },
  new_place: PLACE_RULES,
  new_event: { name: EVENT_RULES.name, date_earliest: EVENT_RULES.date_earliest, date_latest: EVENT_RULES.date_latest, place_id: refRule, notes: EVENT_RULES.notes },
};
/** Where a proposal points at a place or event: [key, kind of new_* a "new:N" there must be]. */
const REF_KEYS: Record<string, [string, string][]> = { new_event: [["place_id", "new_place"]], link: [["event_id", "new_event"], ["place_id", "new_place"]] };

function refsOf(p: Proposal): [string, string][] {
  if (p.kind === "update") return (p.target_type === "event" && p.field === "place_id") || (p.target_type === "batch" && p.field === "place") ? [[p.value as string, "new_place"]] : [];
  return (REF_KEYS[p.kind] ?? []).map(([k, kind]) => [p[k] as string, kind]);
}

/** Strict: unknown kinds and keys, bad values, and "new:N" references that are not a new record of the right kind are refused. */
export function validateProposals(r: unknown): Result<Proposal[]> {
  const bad = (error: string) => ({ ok: false as const, error });
  if (!isObj(r) || Object.keys(r).length !== 1 || !Array.isArray(r.proposals)) return bad("result must be {proposals}");
  if (r.proposals.length > MAX_PROPOSALS) return bad(`at most ${MAX_PROPOSALS} proposals`);
  const out: Proposal[] = [];
  for (const [i, p] of r.proposals.entries()) {
    const at = `proposal ${i}`;
    if (!isObj(p) || typeof p.kind !== "string") return bad(`${at} must be an object with a kind`);
    const ev = evidence(p.evidence) as string | null | typeof BAD;
    if (ev === BAD) return bad(`${at}: bad evidence`);
    const { kind, evidence: _, ...rest } = p;
    if (kind === "update") {
      const rules = UPDATE_RULES[rest.target_type];
      if (!rules || !isObj(rest) || Object.keys(rest).some((k) => !["target_type", "target_id", "field", "value"].includes(k))) return bad(`${at}: bad update`);
      if (typeof rest.target_id !== "string" || !ID_RE.test(rest.target_id)) return bad(`${at}: target_id must be an existing id`);
      if (typeof rest.field !== "string" || !rules[rest.field] || !("value" in rest)) return bad(`${at}: unknown field`);
      const value = rules[rest.field](rest.value);
      if (value === BAD || (rest.field === "name" && value === null)) return bad(`${at}: bad ${rest.field}`);
      out.push({ kind, target_type: rest.target_type, target_id: rest.target_id, field: rest.field, value, evidence: ev });
    } else if (NEW_RULES[kind]) {
      const rules = NEW_RULES[kind];
      if (Object.keys(rest).some((k) => !rules[k])) return bad(`${at}: unknown key`);
      const v: Proposal = { kind, evidence: ev };
      for (const k of Object.keys(rules)) {
        const x = rules[k](rest[k] ?? null);
        if (x === BAD) return bad(`${at}: bad ${k}`);
        v[k] = x;
      }
      const problem = kind === "new_person"
        ? (!v.display_name ? "a person needs a display_name" : typeof v.birth_year === "number" && typeof v.death_year === "number" && v.death_year < v.birth_year ? "death_year is before birth_year" : null)
        : recordProblem(kind === "new_place" ? "place" : "event", v);
      if (problem) return bad(`${at}: ${problem}`);
      out.push(v);
    } else if (kind === "link") {
      if (Object.keys(rest).some((k) => !["event_id", "place_id"].includes(k)) || !isRef(rest.event_id) || !isRef(rest.place_id)) return bad(`${at}: bad link`);
      out.push({ kind, event_id: rest.event_id, place_id: rest.place_id, evidence: ev });
    } else return bad(`${at}: unknown kind ${kind}`);
  }
  for (const [i, p] of out.entries()) {
    for (const [ref, kind] of refsOf(p)) {
      const m = typeof ref === "string" ? NEW_REF.exec(ref) : null;
      if (m && (Number(m[1]) === i || out[Number(m[1])]?.kind !== kind)) return bad(`proposal ${i}: ${ref} is not a ${kind} proposal`);
    }
  }
  return { ok: true, value: out };
}

/** Every existing id the proposals name must exist (and a batch is never the built-in 'unsorted'). Returns the problem or null. */
export async function checkProposals(db: D1Database, props: Proposal[]): Promise<string | null> {
  const want: Record<string, Set<string>> = { batch: new Set(), person: new Set(), place: new Set(), event: new Set() };
  const ex = (type: string, v: unknown) => { if (typeof v === "string" && ID_RE.test(v)) want[type].add(v); };
  for (const p of props) {
    if (p.kind === "update") ex(p.target_type as string, p.target_id);
    for (const [ref, kind] of refsOf(p)) ex(kind === "new_place" ? "place" : "event", ref);
  }
  for (const [type, ids] of Object.entries(want)) {
    if (!ids.size) continue;
    const r = await db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE[type]} WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...ids])).first<{ n: number }>();
    if (r!.n !== ids.size) return `a proposal names a ${type} that does not exist`;
  }
  return null;
}

/** Store the proposals of a parse_note result, if the note is still waiting for them. */
export async function storeProposals(db: D1Database, noteId: string, props: Proposal[]) {
  const r = await db.prepare("UPDATE notes SET proposals = ?, status = 'ready', updated_at = ? WHERE id = ? AND status = 'parsing'")
    .bind(JSON.stringify(props), Date.now(), noteId).run();
  return r.meta.changes > 0;
}

export const markNoteFailed = (db: D1Database, noteId: string) =>
  db.prepare("UPDATE notes SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'parsing'").bind(Date.now(), noteId).run();

// ---- targets ----

async function loadTarget(db: D1Database, type: string, id: string): Promise<any> {
  if (type === "batch") {
    if (id === "unsorted" || !ID_RE.test(id)) return null;
    const b = await db.prepare("SELECT id, title, context, priors, priors_status FROM batches WHERE id = ?").bind(id).first<any>();
    if (!b) return null;
    const priors = b.priors ? JSON.parse(b.priors) : null;
    const rec = priors?.place?.place_id ? await getPlace(db, priors.place.place_id) : null;
    if (rec) priors.place = { name: rec.name, city: rec.city, state: rec.state, country: rec.country, place_id: rec.id };
    return { ...b, priors };
  }
  if (type === "person") {
    const p = ID_RE.test(id) ? await db.prepare("SELECT id, display_name, full_name, nicknames, relation_to_me, birth_year, death_year, notes FROM people WHERE id = ?").bind(id).first<any>() : null;
    return p && { ...p, nicknames: p.nicknames ? JSON.parse(p.nicknames) : null };
  }
  const r = await (type === "place" ? getPlace : getEvent)(db, id);
  if (!r) return null;
  const { p_id, p_name, p_city, p_state, ...rec } = r;
  return { ...rec, aliases: parseList(r.aliases) };
}

const labelOf = (type: string, t: any) => (t ? (type === "batch" ? t.title : type === "person" ? t.display_name : t.name ?? t.city) : null);

/** The value an update would replace, as the target has it now. */
function currentOf(p: Proposal, t: any) {
  if (!t) return null;
  if (p.target_type === "batch") return p.field === "place" ? (t.priors?.place?.place_id ?? null) : (t.priors?.[p.field as string] ?? null);
  return t[p.field as string] ?? null;
}

// ---- output ----

async function noteOut(db: D1Database, n: any) {
  const props: Proposal[] | null = n.proposals ? JSON.parse(n.proposals) : null;
  const cache = new Map<string, Promise<any>>();
  const target = (type: string, id: string) => {
    const k = `${type}|${id}`;
    if (!cache.has(k)) cache.set(k, loadTarget(db, type, id));
    return cache.get(k)!;
  };
  const placeLabel = async (ref: unknown) => {
    if (typeof ref !== "string") return null;
    const m = NEW_REF.exec(ref);
    return m ? ((props?.[Number(m[1])]?.name as string | null) ?? null) : labelOf("place", await target("place", ref));
  };
  const proposals = props && await Promise.all(props.map(async (p) => {
    if (p.kind === "link") return { ...p, place_label: await placeLabel(p.place_id) };
    if (p.kind !== "update") return p;
    const t = await target(p.target_type as string, p.target_id as string);
    const isPlaceRef = (p.target_type === "batch" && p.field === "place") || (p.target_type === "event" && p.field === "place_id");
    return {
      ...p, target_label: labelOf(p.target_type as string, t), current: currentOf(p, t),
      ...(isPlaceRef ? { place_label: await placeLabel(p.value), current_place_label: await placeLabel(currentOf(p, t)) } : {}),
    };
  }));
  return {
    id: n.id, target_type: n.target_type, target_id: n.target_id, text: n.text, status: n.status, proposals,
    accepted: n.accepted ? JSON.parse(n.accepted) : null, created_by: n.created_by, created_at: n.created_at,
    applied_by: n.applied_by, applied_at: n.applied_at,
  };
}

/**
 * The photos a note changed, one entry each: "linked" (its shown place, event or dates changed through a record or
 * the batch), "suggested" (a face got a suggestion of a person the note added or changed, since the apply),
 * "rechecked" (Claude's re-check finished since the apply). `rechecking` counts re-checks still waiting.
 */
async function changedOf(db: D1Database, n: any) {
  if (n.status !== "applied") return { changed: [], rechecking: 0 };
  const [rows, faces] = await Promise.all([
    db.prepare(
      `SELECT np.photo_id, np.how, p.enrich_status, p.enriched_at, p.enrich_stale FROM note_photos np JOIN photos p ON p.id = np.photo_id
       WHERE np.note_id = ? AND p.status = 'ready' AND p.discarded = 0 AND ${notHidden("p")}`,
    ).bind(n.id).all<{ photo_id: string; how: string; enrich_status: string | null; enriched_at: number | null; enrich_stale: number }>(),
    db.prepare(
      `SELECT DISTINCT f.photo_id FROM faces f JOIN photos p ON p.id = f.photo_id
       WHERE f.person_id IN (SELECT value FROM json_each(?)) AND f.status IN ('suggested','auto') AND f.updated_at >= ?
         AND p.status = 'ready' AND p.discarded = 0 AND ${notHidden("p")} ORDER BY f.photo_id`,
    ).bind(n.people ?? "[]", n.applied_at).all<{ photo_id: string }>(),
  ]);
  const how = new Map<string, string>();
  const add = (id: string, h: string) => { if (!how.has(id)) how.set(id, h); };
  for (const r of rows.results) if (r.how === "linked") add(r.photo_id, "linked");
  for (const f of faces.results) add(f.photo_id, "suggested");
  let rechecking = 0;
  for (const r of rows.results) {
    if (r.how !== "recheck") continue;
    if (r.enrich_status === "done" && !r.enrich_stale && (r.enriched_at ?? 0) >= n.applied_at) add(r.photo_id, "rechecked");
    else if (r.enrich_status === "queued" || r.enrich_status === "running") rechecking++;
  }
  const items = new Map((await photoItems(db, [...how.keys()])).map((p: any) => [p.id, p]));
  return { changed: [...how].filter(([id]) => items.has(id)).map(([id, h]) => ({ photo: items.get(id), how: h })), rechecking };
}

// ---- browser routes ----

export const notesApi = new Hono<HEnv>();
const getNote = (db: D1Database, id: string) =>
  ID_RE.test(id) ? db.prepare("SELECT * FROM notes WHERE id = ?").bind(id).first<any>() : Promise.resolve(null);

notesApi.post("/notes", async (c) => {
  const db = c.env.DB;
  const b: any = await c.req.json().catch(() => null);
  if (!isObj(b) || Object.keys(b).some((k) => !["target_type", "target_id", "text"].includes(k)) || !TARGETS.includes(b.target_type) ||
      typeof b.target_id !== "string" || typeof b.text !== "string" || !b.text.trim() || b.text.length > MAX_TEXT)
    return c.json({ error: "invalid body" }, 400);
  if (!(await loadTarget(db, b.target_type, b.target_id))) return c.json({ error: "not found" }, 404);
  const id = newId(), t = Date.now();
  await db.batch([
    db.prepare("INSERT INTO notes (id, target_type, target_id, text, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'parsing', ?, ?, ?)")
      .bind(id, b.target_type, b.target_id, b.text.trim(), c.get("email"), t, t),
    db.prepare("INSERT INTO jobs (id, kind, status, payload, created_at, updated_at) VALUES (?, 'parse_note', 'queued', ?, ?, ?)")
      .bind(newId(t), JSON.stringify({ note_id: id }), t, t),
  ]);
  return c.json(await noteOut(db, await getNote(db, id)));
});

notesApi.get("/notes", async (c) => {
  const type = c.req.query("target_type"), tid = c.req.query("target_id");
  if (!type || !TARGETS.includes(type) || !tid) return c.json({ error: "target_type and target_id are required" }, 400);
  const { results } = await c.env.DB.prepare("SELECT * FROM notes WHERE target_type = ? AND target_id = ? ORDER BY created_at DESC, id DESC LIMIT 100")
    .bind(type, tid).all<any>();
  return c.json({ notes: await Promise.all(results.map((n) => noteOut(c.env.DB, n))) });
});

notesApi.get("/notes/:id", async (c) => {
  const n = await getNote(c.env.DB, c.req.param("id"));
  if (!n) return c.json({ error: "not found" }, 404);
  return c.json({ ...(await noteOut(c.env.DB, n)), ...(await changedOf(c.env.DB, n)) });
});

const EMPTY_PRIORS: Priors = { people: [], place: null, date_earliest: null, date_latest: null, event: null, evidence: { people: null, place: null, dates: null, event: null } };

/**
 * Apply the accepted proposals in one D1 batch. The note is claimed first (ready -> applied), so a second apply gets
 * 409; if the batch fails the claim is released.
 */
notesApi.post("/notes/:id/apply", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const n = await getNote(db, c.req.param("id"));
  if (!n) return c.json({ error: "not found" }, 404);
  if (n.status !== "ready") return c.json({ error: "this note is not waiting for confirmation" }, 409);
  const props: Proposal[] = JSON.parse(n.proposals ?? "[]");
  const b: any = await c.req.json().catch(() => null);
  const acc = b?.accept;
  if (!isObj(b) || Object.keys(b).length !== 1 || !Array.isArray(acc) || new Set(acc).size !== acc.length ||
      !acc.every((i) => Number.isInteger(i) && i >= 0 && i < props.length)) return c.json({ error: "invalid body" }, 400);
  const accept = [...(acc as number[])].sort((x, y) => x - y);
  for (const i of accept) for (const [ref] of refsOf(props[i])) {
    const m = typeof ref === "string" ? NEW_REF.exec(ref) : null;
    if (m && !accept.includes(Number(m[1]))) return c.json({ error: `proposal ${i} needs proposal ${m[1]}` }, 400);
  }
  const chosen = accept.map((i) => props[i]);
  const missing = await checkProposals(db, chosen);
  if (missing) return c.json({ error: missing }, 409);

  const t = Date.now();
  const newIds = new Map<number, string>();
  for (const i of accept) if (props[i].kind === "new_place" || props[i].kind === "new_event") newIds.set(i, newId(t));
  const real = (v: unknown) => { const m = typeof v === "string" ? NEW_REF.exec(v) : null; return m ? newIds.get(Number(m[1]))! : (v as string | null); };

  // edits per target; a link is an edit of the event's place (folded into a new event's own row)
  const edits = new Map<string, { type: string; id: string; v: Record<string, unknown> }>();
  const edit = (type: string, id: string, field: string, value: unknown) => {
    const k = `${type}|${id}`;
    const e = edits.get(k) ?? { type, id, v: {} };
    e.v[field] = value;
    edits.set(k, e);
  };
  const newEventPlace = new Map<string, string | null>();
  for (const p of chosen) {
    if (p.kind === "update") edit(p.target_type as string, p.target_id as string, p.field as string,
      (p.target_type === "event" && p.field === "place_id") || (p.target_type === "batch" && p.field === "place") ? real(p.value) : p.value);
    if (p.kind === "link") {
      const ev = real(p.event_id)!;
      if (NEW_REF.test(p.event_id as string)) newEventPlace.set(ev, real(p.place_id));
      else edit("event", ev, "place_id", real(p.place_id));
    }
  }

  const stmts: D1PreparedStatement[] = [];
  const people = new Set<string>();
  const link = new Linker(db, email, true);
  for (const i of accept) {
    const p = props[i];
    if (p.kind === "new_person") {
      const r = insertPerson(db, p as any, email);
      stmts.push(r.stmt);
      people.add(r.id);
    } else if (p.kind === "new_place") {
      const id = newIds.get(i)!;
      stmts.push(db.prepare(
        `INSERT INTO places (id, name, aliases, address, city, state, country, notes, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)`,
      ).bind(id, p.name, JSON.stringify(p.aliases ?? []), p.address, p.city, p.state, p.country, p.notes, email, t, t));
      await link.seedPlace({ id, name: p.name as string | null, aliases: JSON.stringify(p.aliases ?? []), city: p.city as string | null, state: p.state as string | null, status: "confirmed" });
    } else if (p.kind === "new_event") {
      const id = newIds.get(i)!;
      const place = newEventPlace.has(id) ? newEventPlace.get(id) : real(p.place_id);
      stmts.push(db.prepare(
        `INSERT INTO events (id, name, date_earliest, date_latest, place_id, notes, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)`,
      ).bind(id, p.name, p.date_earliest, p.date_latest, place ?? null, p.notes, email, t, t));
    }
  }

  const newPlace = (id: string) => {
    const i = [...newIds].find(([, x]) => x === id)?.[0];
    return i === undefined ? null : props[i];
  };
  const touched: Record<string, string[]> = { place: [], event: [], person: [], batch: [] };
  for (const { type, id, v } of edits.values()) {
    const cur = await loadTarget(db, type, id);
    if (!cur) return c.json({ error: `a proposal names a ${type} that does not exist` }, 409);
    touched[type].push(id);
    if (type === "place" || type === "event") {
      const problem = recordProblem(type, { ...cur, ...v });
      if (problem) return c.json({ error: problem }, 400);
      renamed({ name: cur.name, aliases: JSON.stringify(cur.aliases) }, v);
      const cols = columns(v);
      stmts.push(db.prepare(`UPDATE ${TABLE[type]} SET ${cols.map(([k]) => `${k} = ?`).join(", ")}, status = 'confirmed', updated_at = ? WHERE id = ?`)
        .bind(...cols.map(([, x]) => x), t, id), ...(type === "place" ? [syncPriors(db, id)] : []));
    } else if (type === "person") {
      const birth = v.birth_year !== undefined ? v.birth_year : cur.birth_year, death = v.death_year !== undefined ? v.death_year : cur.death_year;
      if (typeof birth === "number" && typeof death === "number" && death < birth) return c.json({ error: "death_year is before birth_year" }, 400);
      const cols = Object.entries(v).map(([k, x]) => [k, k === "nicknames" && x ? JSON.stringify(x) : x] as const);
      stmts.push(db.prepare(`UPDATE people SET ${cols.map(([k]) => `${k} = ?`).join(", ")}${forgetGedcom(cols.map(([k]) => k))}, updated_at = ? WHERE id = ?`)
        .bind(...cols.map(([, x]) => x), t, id));
      people.add(id);
    } else {
      const priors: Priors = { ...(cur.priors ?? EMPTY_PRIORS) };
      if (v.date_earliest !== undefined) priors.date_earliest = v.date_earliest as string | null;
      if (v.date_latest !== undefined) priors.date_latest = v.date_latest as string | null;
      if (priors.date_earliest && priors.date_latest && priors.date_earliest > priors.date_latest) return c.json({ error: "date_earliest is after date_latest" }, 400);
      if (v.place !== undefined) {
        const r: any = v.place === null ? null : newPlace(v.place as string) ?? (await getPlace(db, v.place as string));
        priors.place = r && { name: r.name ?? null, city: r.city ?? null, state: r.state ?? null, country: r.country ?? null, place_id: v.place as string };
      }
      stmts.push(
        db.prepare("UPDATE batches SET priors = ?, priors_status = 'edited', updated_at = ? WHERE id = ?").bind(JSON.stringify(priors), t, id),
        ...(await batchContextStatements(db, id, priors, cur.context, undefined, link)),
      );
    }
  }

  // which photos this touches: through the edited records and batches (level 1 and 3), and the people's photos (2 and 3)
  const [placeLinks, eventLinks, batchPhotos, personPhotos] = await Promise.all([
    touched.place.length ? shownLinks(db, "place", touched.place) : new Map<string, string[]>(),
    touched.event.length ? shownLinks(db, "event", touched.event) : new Map<string, string[]>(),
    db.prepare("SELECT id FROM photos WHERE batch_id IN (SELECT value FROM json_each(?)) AND status = 'ready' AND discarded = 0 AND back_of IS NULL")
      .bind(JSON.stringify(touched.batch)).all<{ id: string }>(),
    db.prepare("SELECT DISTINCT photo_id AS id FROM faces WHERE person_id IN (SELECT value FROM json_each(?)) AND status = 'confirmed' ORDER BY photo_id")
      .bind(JSON.stringify([...people])).all<{ id: string }>(),
  ]);
  const candidates = [...new Set([...[...placeLinks.values(), ...eventLinks.values()].flat(), ...batchPhotos.results.map((r) => r.id)])];
  const affected = JSON.stringify([...new Set([...candidates, ...personPhotos.results.map((r) => r.id)])]);
  const before = await shownValues(db, candidates, DIFF_FIELDS);

  if (people.size) {
    const focus = personPhotos.results.map((r) => r.id).slice(0, 100);
    stmts.push(...(focus.length ? queueMatchFocus(db, focus) : [queueMatch(db)]));
  }
  stmts.push(
    markStale(db, "id IN (SELECT value FROM json_each(?))", affected),
    db.prepare(
      `UPDATE photos SET enrich_status = 'queued' WHERE id IN (SELECT value FROM json_each(?))
         AND status = 'ready' AND discarded = 0 AND back_of IS NULL AND enrich_status IS NOT 'running' AND ${notFlagged("photos")}`,
    ).bind(affected),
    db.prepare("INSERT OR IGNORE INTO note_photos (note_id, photo_id, how) SELECT ?, value, 'recheck' FROM json_each(?)").bind(n.id, affected),
    db.prepare("UPDATE notes SET accepted = ?, people = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(accept), JSON.stringify([...people]), t, n.id),
    audit(db, email, "note_apply", "note", n.id, { target_type: n.target_type, target_id: n.target_id, accepted: accept }),
    ...link.stmts,
  );

  const claim = await db.prepare("UPDATE notes SET status = 'applied', applied_by = ?, applied_at = ?, updated_at = ? WHERE id = ? AND status = 'ready'")
    .bind(email, t, t, n.id).run();
  if (!claim.meta.changes) return c.json({ error: "this note is not waiting for confirmation" }, 409);
  try {
    await db.batch(stmts);
  } catch (e) {
    await db.prepare("UPDATE notes SET status = 'ready', applied_by = NULL, applied_at = NULL WHERE id = ?").bind(n.id).run();
    throw e;
  }

  // level 1 report: photos whose shown place, event or dates now differ
  const after = await shownValues(db, candidates, DIFF_FIELDS);
  const val = (m: typeof before, id: string, f: string) => JSON.stringify(m.get(id)?.[f]?.value ?? null);
  const linked = candidates.filter((id) => DIFF_FIELDS.some((f) => val(before, id, f) !== val(after, id, f)));
  if (linked.length)
    await db.prepare("INSERT OR IGNORE INTO note_photos (note_id, photo_id, how) SELECT ?, value, 'linked' FROM json_each(?)").bind(n.id, JSON.stringify(linked)).run();
  const done = await getNote(db, n.id);
  return c.json({ ...(await noteOut(db, done)), ...(await changedOf(db, done)) });
});

// ---- agent ----

export const notesAgent = new Hono<HEnv>();

/** What parse_note reads: the note, its target record, and a compact list of the people, places and events known. */
notesAgent.get("/notes/:id/context", async (c) => {
  const db = c.env.DB;
  const n = await getNote(db, c.req.param("id"));
  if (!n) return c.json({ error: "not found" }, 404);
  const [target, people, places, events] = await Promise.all([
    loadTarget(db, n.target_type, n.target_id),
    db.prepare("SELECT id, display_name, full_name, nicknames, relation_to_me, birth_year, death_year FROM people ORDER BY display_name COLLATE NOCASE, id LIMIT 500").all<any>(),
    db.prepare("SELECT id, name, aliases, address, city, state, country FROM places ORDER BY name COLLATE NOCASE, id LIMIT 500").all<any>(),
    db.prepare("SELECT id, name, aliases, date_earliest, date_latest, place_id FROM events ORDER BY name COLLATE NOCASE, id LIMIT 500").all<any>(),
  ]);
  return c.json({
    note: { id: n.id, target_type: n.target_type, target_id: n.target_id, text: n.text, created_by: n.created_by },
    target,
    people: people.results.map((p) => ({ ...p, nicknames: p.nicknames ? JSON.parse(p.nicknames) : null })),
    places: places.results.map((p) => ({ ...p, aliases: parseList(p.aliases) })),
    events: events.results.map((e) => ({ ...e, aliases: parseList(e.aliases) })),
  });
});

