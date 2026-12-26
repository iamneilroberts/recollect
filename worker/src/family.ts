// #11 family tree: parents, spouses and children typed in the app or read from a GEDCOM file. A GEDCOM import matches
// the file's people to existing ones only as suggestions (never merged on its own), fills only empty fields (or fields
// that still hold what an earlier import put there), and marks what it filled, so a person's value always wins.
// Relationships go to Claude with the people of a photo (enrich context), so a parent's or child's birth year helps
// date it; birth and death years already bound the face matcher's age reasoning.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { audit } from "./egress";
import { queueMatch } from "./faces";
import { decodeAnsel, MAX_INDIVIDUALS, parseGedcom, tooBig } from "./gedcom";
import { personReasons, words, type PersonRow } from "./hygiene";
import { parseList } from "./records";
import { markStale } from "./shown";
import { newId } from "./ulid";

const ID_RE = /^[0-9A-Z]{26}$/;
const MAX_TEXT = 5 * 1024 * 1024;
const FIELDS = ["full_name", "birth_year", "death_year"] as const;
type Field = (typeof FIELDS)[number];
const isYear = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1800 && (v as number) <= 2100;

/** The fields of a person that still hold what a family tree file put there. */
export function fromGedcom(p: { gedcom_fields?: string | null } & Record<string, unknown>): Field[] {
  let m: Record<string, unknown> = {};
  try { const v = JSON.parse(p.gedcom_fields ?? "{}"); if (v && typeof v === "object" && !Array.isArray(v)) m = v; } catch { /* none */ }
  return FIELDS.filter((f) => f in m && m[f] === p[f]);
}

/** Photos to re-read: those with any of these people confirmed (their family changed what Claude is told). */
const staleFor = (db: D1Database, ids: string[]) =>
  markStale(db, "id IN (SELECT photo_id FROM faces WHERE status = 'confirmed' AND person_id IN (SELECT value FROM json_each(?)))", JSON.stringify(ids));

/**
 * The enrich context's people (enrich.ts) with their parents, spouses and children ("parent: Ann, born 1931"), so a
 * relative's birth year helps Claude date a photo. The ids are dropped: Claude gets names, years and relations only.
 */
export async function withFamily<T extends { id: string }>(db: D1Database, people: T[]): Promise<(Omit<T, "id"> & { family?: string[] })[]> {
  const ids = JSON.stringify(people.map((p) => p.id));
  const { results } = people.length ? await db.prepare(
    `SELECT r.person_a, r.person_b, r.type, pa.display_name AS a_name, pa.birth_year AS a_birth, pb.display_name AS b_name, pb.birth_year AS b_birth
     FROM relationships r JOIN people pa ON pa.id = r.person_a JOIN people pb ON pb.id = r.person_b
     WHERE r.person_a IN (SELECT value FROM json_each(?1)) OR r.person_b IN (SELECT value FROM json_each(?1))
     ORDER BY r.type, r.person_a, r.person_b LIMIT 500`,
  ).bind(ids).all<any>() : { results: [] };
  const who = (name: string, born: number | null) => (born ? `${name}, born ${born}` : name);
  return people.map(({ id, ...p }) => {
    const family = results.flatMap((r) =>
      r.person_a === id ? [`${r.type === "parent" ? "child" : "spouse"}: ${who(r.b_name, r.b_birth)}`]
        : r.person_b === id ? [`${r.type === "parent" ? "parent" : "spouse"}: ${who(r.a_name, r.a_birth)}`] : []).slice(0, 12);
    return family.length ? { ...p, family } : p;
  });
}

// ---- reading the tree ----

type Rel = { id: string; display_name: string; birth_year: number | null; death_year: number | null; source: string | null };

async function familyOf(db: D1Database, id: string) {
  const rels = async (ids: string[]) => (await db.prepare(
    `SELECT r.person_a, r.person_b, r.type, r.source FROM relationships r
     WHERE r.person_a IN (SELECT value FROM json_each(?1)) OR r.person_b IN (SELECT value FROM json_each(?1))`,
  ).bind(JSON.stringify(ids)).all<{ person_a: string; person_b: string; type: string; source: string }>()).results;
  const mine = await rels([id]);
  const parents = mine.filter((r) => r.type === "parent" && r.person_b === id).map((r) => [r.person_a, r.source] as const);
  const children = mine.filter((r) => r.type === "parent" && r.person_a === id).map((r) => [r.person_b, r.source] as const);
  const spouses = mine.filter((r) => r.type === "spouse").map((r) => [r.person_a === id ? r.person_b : r.person_a, r.source] as const);
  const near = await rels([...parents, ...children].map(([x]) => x));
  const pIds = new Set(parents.map(([x]) => x)), cIds = new Set(children.map(([x]) => x));
  const grandparents = near.filter((r) => r.type === "parent" && pIds.has(r.person_b)).map((r) => r.person_a);
  const grandchildren = near.filter((r) => r.type === "parent" && cIds.has(r.person_a)).map((r) => r.person_b);
  const siblings = near.filter((r) => r.type === "parent" && pIds.has(r.person_a) && r.person_b !== id).map((r) => r.person_b);
  const all = [...new Set([...parents, ...children, ...spouses].map(([x]) => x).concat(grandparents, grandchildren, siblings))];
  const { results } = await db.prepare(
    "SELECT id, display_name, birth_year, death_year FROM people WHERE id IN (SELECT value FROM json_each(?))",
  ).bind(JSON.stringify(all)).all<Omit<Rel, "source">>();
  const byId = new Map(results.map((p) => [p.id, p]));
  const born = (a: Rel, b: Rel) => (a.birth_year ?? 9999) - (b.birth_year ?? 9999) || a.display_name.localeCompare(b.display_name);
  const list = (xs: (readonly [string, string | null])[]) => {
    const seen = new Set<string>();
    return xs.filter(([x]) => byId.has(x) && !seen.has(x) && !!seen.add(x)).map(([x, source]) => ({ ...byId.get(x)!, source })).sort(born);
  };
  const derived = (xs: string[]) => list(xs.map((x) => [x, null] as const));
  const me = await db.prepare("SELECT full_name, birth_year, death_year, gedcom_fields FROM people WHERE id = ?").bind(id).first<any>();
  return {
    parents: list(parents), spouses: list(spouses), children: list(children),
    siblings: derived(siblings), grandparents: derived(grandparents), grandchildren: derived(grandchildren),
    gedcom_fields: me ? fromGedcom(me) : [],
    ...(await described(db, id, mine)),
  };
}

// ---- what "Who are they to you?" says ----

type Relation = "parent" | "child" | "spouse";
/** The words that name one family link without doubt (what the person is to "you"). Nothing else maps. */
const IMPLIED: Record<string, Relation> = Object.fromEntries([
  ...["daughter", "son", "child"].map((w) => [w, "child"]),
  ...["mother", "father", "mom", "dad", "mum", "mama", "papa"].map((w) => [w, "parent"]),
  ...["wife", "husband", "spouse"].map((w) => [w, "spouse"]),
]);
/** "Niece (Ann's daughter)" → "niece". */
const bare = (s: string) => s.trim().replace(/\s*\([^)]*\)$/, "").trim().toLowerCase();
const FLIP: Record<Relation, Relation> = { parent: "child", child: "parent", spouse: "spouse" };

/**
 * "You" is the one person whose relation_to_me is "self" (none, or more than one, and nothing here shows). Returns what
 * the family typed about this person (or, on your own page, about everyone), and the parent/child/spouse links that
 * text implies without doubt and that are not stored yet. `suggest[].relation` is what `other` is to this person, the
 * body the add-a-relative POST takes.
 */
async function described(db: D1Database, id: string, mine: { person_a: string; person_b: string }[]) {
  type Said = { id: string; display_name: string; relation: string };
  const none = { anchor: null, said: null, suggest: [] };
  const { results: selves } = await db.prepare("SELECT id, display_name FROM people WHERE lower(trim(relation_to_me)) = 'self' LIMIT 2")
    .all<{ id: string; display_name: string }>();
  if (selves.length !== 1) return none;
  const anchor = selves[0], isAnchor = id === anchor.id;
  const { results: said } = await db.prepare(
    `SELECT id, display_name, trim(relation_to_me) AS relation FROM people
     WHERE trim(COALESCE(relation_to_me, '')) != '' AND lower(trim(relation_to_me)) != 'self' AND (?1 OR id = ?2)`,
  ).bind(isAnchor ? 1 : 0, id).all<Said>();
  said.sort((a, b) => a.relation.toLowerCase().localeCompare(b.relation.toLowerCase()) || a.display_name.localeCompare(b.display_name));
  const linked = (x: string) => mine.some((r) => (r.person_a === anchor.id && r.person_b === x) || (r.person_a === x && r.person_b === anchor.id));
  const todo = said.filter((p) => IMPLIED[bare(p.relation)] && !linked(p.id));
  const g = todo.length ? await parentGraph(db) : new Map<string, Set<string>>();
  // a link the family removed on purpose is not suggested again
  const removed = new Set(todo.length ? (await db.prepare("SELECT person_a, person_b, type FROM relationships_removed WHERE ?1 IN (person_a, person_b)")
    .bind(anchor.id).all<{ person_a: string; person_b: string; type: string }>()).results.map((r) => `${r.person_a} ${r.person_b} ${r.type}`) : []);
  const suggest = todo.flatMap((p) => {
    const rel = IMPLIED[bare(p.relation)];
    if (removed.has(rowOf(anchor.id, rel, p.id)!.join(" "))) return [];
    if (rel === "child" ? makesLoop(g, anchor.id, p.id) : rel === "parent" && makesLoop(g, p.id, anchor.id)) return [];
    const other = isAnchor ? { id: p.id, display_name: p.display_name } : anchor;
    return [{ relation: isAnchor ? rel : FLIP[rel], other, because: bare(p.relation) }];
  });
  return {
    anchor,
    said: isAnchor ? { others: said } : said[0] ? { relation: said[0].relation } : null,
    suggest,
  };
}

export const familyApi = new Hono<HEnv>();

const exists = async (db: D1Database, id: string) =>
  ID_RE.test(id) && !!(await db.prepare("SELECT 1 AS x FROM people WHERE id = ?").bind(id).first());

familyApi.get("/people/:id/family", async (c) => {
  const id = c.req.param("id");
  if (!(await exists(c.env.DB, id))) return c.json({ error: "not found" }, 404);
  return c.json(await familyOf(c.env.DB, id));
});

/** The stored row for "other is my <relation>": [person_a, person_b, type]. */
function rowOf(me: string, relation: string, other: string): [string, string, string] | null {
  if (relation === "parent") return [other, me, "parent"];
  if (relation === "child") return [me, other, "parent"];
  if (relation === "spouse") return me < other ? [me, other, "spouse"] : [other, me, "spouse"];
  return null;
}

/** Each person's parents, from every stored parent link. */
async function parentGraph(db: D1Database) {
  const { results } = await db.prepare("SELECT person_a, person_b FROM relationships WHERE type = 'parent'").all<{ person_a: string; person_b: string }>();
  const g = new Map<string, Set<string>>();
  for (const r of results) g.set(r.person_b, (g.get(r.person_b) ?? new Set()).add(r.person_a));
  return g;
}

/** Making `parent` a parent of `child` would close a loop: `child` is `parent` or one of `parent`'s ancestors. */
export function makesLoop(parents: Map<string, Set<string>>, parent: string, child: string): boolean {
  const seen = new Set<string>();
  let level = [parent];
  for (let depth = 0; level.length && depth < 100; depth++) {
    const next: string[] = [];
    for (const x of level) {
      if (x === child) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      next.push(...(parents.get(x) ?? []));
    }
    level = next;
  }
  return false;
}

familyApi.post("/people/:id/family", async (c) => {
  const db = c.env.DB, id = c.req.param("id");
  if (!(await exists(db, id))) return c.json({ error: "not found" }, 404);
  const b: any = await c.req.json().catch(() => null);
  const row = b && typeof b.person_id === "string" ? rowOf(id, b.relation, b.person_id) : null;
  if (!row) return c.json({ error: "invalid body" }, 400);
  if (b.person_id === id) return c.json({ error: "a person cannot be their own family" }, 400);
  if (!(await exists(db, b.person_id))) return c.json({ error: "unknown person" }, 400);
  const [a, bb, type] = row;
  if (type === "parent" && makesLoop(await parentGraph(db), a, bb))
    return c.json({ error: "that would make someone their own ancestor" }, 400);
  const email = c.get("email");
  await db.batch([
    // typed in the app: a person's word, so a row a file added becomes theirs
    db.prepare(
      `INSERT INTO relationships (person_a, person_b, type, source, created_by, created_at) VALUES (?, ?, ?, 'user', ?, ?)
       ON CONFLICT (person_a, person_b, type) DO UPDATE SET source = 'user'`,
    ).bind(a, bb, type, email, Date.now()),
    db.prepare("DELETE FROM relationships_removed WHERE person_a = ? AND person_b = ? AND type = ?").bind(a, bb, type),
    staleFor(db, [a, bb]),
    audit(db, email, "family_add", "person", id, { relation: b.relation, person_id: b.person_id }),
  ]);
  return c.json(await familyOf(db, id));
});

familyApi.delete("/people/:id/family/:relation/:other", async (c) => {
  const db = c.env.DB, { id, relation, other } = c.req.param();
  if (!(await exists(db, id))) return c.json({ error: "not found" }, 404);
  const row = ID_RE.test(other) ? rowOf(id, relation, other) : null;
  if (!row) return c.json({ error: "not found" }, 404);
  await db.batch([
    db.prepare("DELETE FROM relationships WHERE person_a = ? AND person_b = ? AND type = ?").bind(...row),
    // remembered, so a later family tree import does not add it back
    db.prepare("INSERT OR REPLACE INTO relationships_removed (person_a, person_b, type, removed_by, removed_at) VALUES (?, ?, ?, ?, ?)")
      .bind(...row, c.get("email"), Date.now()),
    staleFor(db, [id, other]),
    audit(db, c.get("email"), "family_remove", "person", id, { relation, person_id: other }),
  ]);
  return c.json(await familyOf(db, id));
});

// ---- GEDCOM ----

type Existing = PersonRow & { gedcom_fields: string | null };

/** Two-letter starts of every name word: a file person and a record with none in common are not compared. */
export const keysOf = (names: (string | null | undefined)[]) => new Set(names.flatMap((n) => words(n)).map((w) => w.slice(0, 2)));

/** Up to 3 existing people each file person may be, best first (the same name first, then agreeing years). */
export function suggestMatches(ind: { name: string; birth_year: number | null; death_year: number | null }, people: (PersonRow & { keys?: Set<string> })[]) {
  const row: PersonRow = { id: "", display_name: ind.name, full_name: null, nicknames: null, birth_year: ind.birth_year, death_year: ind.death_year, relation_to_me: null };
  const keys = keysOf([ind.name]);
  const out: { p: PersonRow; reasons: string[]; score: number }[] = [];
  for (const p of people) {
    const pk = p.keys ?? keysOf([p.display_name, p.full_name, ...parseList(p.nicknames)]);
    if (![...keys].some((k) => pk.has(k))) continue;
    const reasons = personReasons(row, p);
    if (!reasons) continue;
    const score = (reasons[0].startsWith("both called") ? 4 : reasons[0] === "similar names" ? 2 : 1)
      + (ind.birth_year && p.birth_year === ind.birth_year ? 2 : 0) + (ind.death_year && p.death_year === ind.death_year ? 1 : 0);
    out.push({ p, reasons, score });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 3).map(({ p, reasons }) => ({
    person_id: p.id, display_name: p.display_name, full_name: p.full_name, birth_year: p.birth_year, death_year: p.death_year, reasons,
  }));
}

/** {text, encoding?}: "ansel" when the browser sent an ANSEL file byte for byte (one char per byte). */
async function readText(c: any): Promise<{ text: string; b: any } | null> {
  const b: any = await c.req.json().catch(() => null);
  if (!b || typeof b.text !== "string" || !b.text.length || b.text.length > MAX_TEXT || !(b.encoding === undefined || b.encoding === "ansel")) return null;
  return { text: b.encoding === "ansel" ? decodeAnsel(b.text) : b.text, b };
}

const loadPeople = async (db: D1Database) =>
  (await db.prepare("SELECT id, display_name, full_name, nicknames, relation_to_me, birth_year, death_year, gedcom_fields FROM people").all<Existing>()).results;

familyApi.post("/gedcom/preview", async (c) => {
  const r = await readText(c);
  if (!r) return c.json({ error: "send the family tree file's text (up to 5 MB)" }, 400);
  const g = parseGedcom(r.text);
  const big = tooBig(g);
  if (big) return c.json({ error: big }, 413);
  if (!g.individuals.length) return c.json({ error: "no people found; is this a GEDCOM (.ged) file?" }, 400);
  const people = (await loadPeople(c.env.DB)).map((p) => ({ ...p, keys: keysOf([p.display_name, p.full_name, ...parseList(p.nicknames)]) }));
  return c.json({
    individuals: g.individuals.map((i) => ({ ...i, matches: suggestMatches(i, people) })),
    families: g.families.length,
    warnings: g.warnings,
  });
});

/**
 * {text, choices: {xref: "new" | "skip" | {person_id}}}. A file person not in choices is skipped. Only the people
 * kept (new or linked) get relationships, and only among themselves.
 */
familyApi.post("/gedcom/import", async (c) => {
  const db = c.env.DB, email = c.get("email");
  const r = await readText(c);
  const choices = r?.b?.choices;
  if (!r || !choices || typeof choices !== "object" || Array.isArray(choices) || Object.keys(choices).length > MAX_INDIVIDUALS)
    return c.json({ error: "invalid body" }, 400);
  const g = parseGedcom(r.text);
  const big = tooBig(g);
  if (big) return c.json({ error: big }, 413);
  const existing = new Map((await loadPeople(db)).map((p) => [p.id, p]));
  const now = Date.now();
  const target = new Map<string, string>(); // xref -> person id
  const created: Record<string, unknown>[] = [];
  const linked = new Map<string, { id: string; old: Existing; set: Record<string, unknown> }>();
  for (const ind of g.individuals) {
    const ch = choices[ind.xref];
    const birth = isYear(ind.birth_year) ? ind.birth_year : null;
    const death = isYear(ind.death_year) && (birth === null || ind.death_year >= birth) ? ind.death_year : null;
    if (ch === "new") {
      const id = newId(now);
      target.set(ind.xref, id);
      const fields: Record<string, unknown> = {};
      if (birth !== null) fields.birth_year = birth;
      if (death !== null) fields.death_year = death;
      created.push({ id, name: ind.name, birth, death, fields: Object.keys(fields).length ? JSON.stringify(fields) : null });
    } else if (ch && typeof ch === "object" && typeof ch.person_id === "string") {
      const p = existing.get(ch.person_id);
      if (!p) return c.json({ error: `unknown person for ${ind.xref}` }, 400);
      target.set(ind.xref, p.id);
      // fill a field that is empty, or that still holds what an earlier import put there; never a person's value
      const mine = new Set<string>(fromGedcom(p as any));
      const cur = linked.get(p.id) ?? { id: p.id, old: p, set: {} };
      const want: Record<Field, unknown> = { full_name: ind.name !== p.display_name ? ind.name : null, birth_year: birth, death_year: death };
      for (const f of FIELDS)
        if (want[f] !== null && !(f in cur.set) && ((p as any)[f] === null || mine.has(f)) && (p as any)[f] !== want[f]) cur.set[f] = want[f];
      const b2 = (cur.set.birth_year ?? p.birth_year) as number | null, d2 = (cur.set.death_year ?? p.death_year) as number | null;
      if (b2 !== null && d2 !== null && d2 < b2) { delete cur.set.birth_year; delete cur.set.death_year; }
      linked.set(p.id, cur);
    } else if (ch !== undefined && ch !== "skip") return c.json({ error: `bad choice for ${ind.xref}` }, 400);
  }
  // links a person removed stay removed; a parent link that would make someone their own ancestor is left out
  const [graph, { results: gone }] = await Promise.all([
    parentGraph(db),
    db.prepare("SELECT person_a, person_b, type FROM relationships_removed").all<{ person_a: string; person_b: string; type: string }>(),
  ]);
  const removed = new Set(gone.map((x) => `${x.person_a}|${x.person_b}|${x.type}`));
  const rels = new Map<string, [string, string, string]>();
  const add = (a: string, b: string, t: string) => { const k = `${a}|${b}|${t}`; if (!removed.has(k)) rels.set(k, [a, b, t]); };
  for (const f of g.families) {
    const ps = [...new Set(f.parents.map((x) => target.get(x)).filter((x): x is string => !!x))];
    for (const ch of f.children) {
      const kid = target.get(ch);
      if (kid) for (const p of ps)
        if (!graph.get(kid)?.has(p) && !removed.has(`${p}|${kid}|parent`) && !makesLoop(graph, p, kid)) {
          add(p, kid, "parent");
          graph.set(kid, (graph.get(kid) ?? new Set()).add(p));
        }
    }
    if (ps.length === 2) { const [a, b] = ps.sort(); add(a, b, "spouse"); }
  }
  const updates = [...linked.values()].filter((l) => Object.keys(l.set).length).map((l) => {
    const prev = (() => { try { return JSON.parse(l.old.gedcom_fields ?? "{}") ?? {}; } catch { return {}; } })();
    const next = { ...l.old, ...l.set } as any;
    return {
      id: l.id, full_name: next.full_name, birth_year: next.birth_year, death_year: next.death_year,
      fields: JSON.stringify({ ...prev, ...l.set }),
      // compare-and-set: a person's edit since the file was read wins
      o_full: l.old.full_name, o_birth: l.old.birth_year, o_death: l.old.death_year,
    };
  });
  const touched = [...new Set([...target.values()])];
  const res = await db.batch([
    db.prepare(
      `INSERT INTO people (id, display_name, birth_year, death_year, gedcom_fields, created_by, created_at, updated_at)
       SELECT json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.birth'), json_extract(value, '$.death'),
              json_extract(value, '$.fields'), ?2, ?3, ?3 FROM json_each(?1)`,
    ).bind(JSON.stringify(created), email, now),
    db.prepare(
      `UPDATE people SET full_name = json_extract(j.value, '$.full_name'), birth_year = json_extract(j.value, '$.birth_year'),
         death_year = json_extract(j.value, '$.death_year'), gedcom_fields = json_extract(j.value, '$.fields'), updated_at = ?2
       FROM json_each(?1) j
       WHERE people.id = json_extract(j.value, '$.id') AND people.full_name IS json_extract(j.value, '$.o_full')
         AND people.birth_year IS json_extract(j.value, '$.o_birth') AND people.death_year IS json_extract(j.value, '$.o_death')`,
    ).bind(JSON.stringify(updates), now),
    db.prepare(
      `INSERT OR IGNORE INTO relationships (person_a, person_b, type, source, created_by, created_at)
       SELECT r.a, r.b, r.t, 'gedcom', ?2, ?3 FROM (SELECT json_extract(value, '$[0]') AS a, json_extract(value, '$[1]') AS b, json_extract(value, '$[2]') AS t FROM json_each(?1)) r
       WHERE r.a != r.b`,
    ).bind(JSON.stringify([...rels.values()]), email, now),
    // new or changed years change the face matcher's age reasoning
    ...(updates.length || created.some((p) => p.birth !== null || p.death !== null) ? [queueMatch(db)] : []),
    staleFor(db, touched),
    audit(db, email, "gedcom_import", "people", "", { created: created.length, linked: linked.size, relationships: rels.size }),
  ]);
  return c.json({
    created: created.length, linked: linked.size, updated: res[1].meta.changes, relationships: res[2].meta.changes,
    skipped: g.individuals.length - target.size,
  });
});
