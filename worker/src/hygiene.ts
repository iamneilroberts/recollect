// #38 place and person hygiene: likely duplicate places and people (similar names, the same town or address,
// shared other names), "Not the same" (remembered), and merging two people. Places merge through the M5 merge route
// (records.ts). Suggestions are worked out on each request; nothing is stored but the dismissed pairs.
import { Hono } from "hono";
import type { HEnv } from "./batches";
import { audit, decidable, effectivePref, type Pref } from "./egress";
import { forgetGedcom } from "./gedcom";
import { queueMatch, recountOfFaces } from "./faces";
import { ID_RE, parseList, shownLinks } from "./records";
import { markStale } from "./shown";
import { isSensitive, notHidden } from "./visibility";

// ---- matching ----

const STATES: Record<string, string> = {
  al: "alabama", ak: "alaska", az: "arizona", ar: "arkansas", ca: "california", co: "colorado", ct: "connecticut", de: "delaware",
  fl: "florida", ga: "georgia", hi: "hawaii", id: "idaho", il: "illinois", in: "indiana", ia: "iowa", ks: "kansas", ky: "kentucky",
  la: "louisiana", me: "maine", md: "maryland", ma: "massachusetts", mi: "michigan", mn: "minnesota", ms: "mississippi",
  mo: "missouri", mt: "montana", ne: "nebraska", nv: "nevada", nh: "new hampshire", nj: "new jersey", nm: "new mexico",
  ny: "new york", nc: "north carolina", nd: "north dakota", oh: "ohio", ok: "oklahoma", or: "oregon", pa: "pennsylvania",
  ri: "rhode island", sc: "south carolina", sd: "south dakota", tn: "tennessee", tx: "texas", ut: "utah", vt: "vermont",
  va: "virginia", wa: "washington", wv: "west virginia", wi: "wisconsin", wy: "wyoming", dc: "district of columbia",
};
const STOP = new Set(["the", "in", "at", "on", "near", "of", "and"]);
const NAME_ABBR: Record<string, string> = { st: "saint", mt: "mount", ft: "fort", hosp: "hospital", ctr: "center", centre: "center", univ: "university" };
const ADDR_ABBR: Record<string, string> = { st: "street", ave: "avenue", av: "avenue", rd: "road", dr: "drive", ln: "lane", blvd: "boulevard", hwy: "highway", ct: "court", n: "north", s: "south", e: "east", w: "west" };

/** Lower-case words, apostrophes and dots dropped ("Grandma's" -> "grandmas"), other punctuation a space. */
export const words = (s: string | null | undefined) =>
  (s ?? "").toLowerCase().replace(/&/g, " and ").replace(/['’`.]/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
const joined = (s: string | null | undefined) => words(s).join(" ");
const stateKey = (s: string | null | undefined) => { const w = joined(s); return STATES[w] ?? w; };
/** A state at the end of a name ("… in Monroe AZ"), or "". */
const nameState = (n: string | null) => {
  const w = words(n), j = w.join(" ");
  if (w.length > 1 && STATES[w[w.length - 1]]) return STATES[w[w.length - 1]];
  return Object.values(STATES).find((s) => j.endsWith(` ${s}`)) ?? "";
};
const addrKey = (s: string | null | undefined) => words(s).map((w) => ADDR_ABBR[w] ?? w).join(" ");

/** Edit distance as a share of the longer string: 1 = equal. Skipped (0) when the lengths are far apart. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const m = a.length, n = b.length, max = Math.max(m, n);
  if (!m || !n || Math.abs(m - n) > max * 0.2) return 0;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / max;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((w) => b.includes(w));
/** The smaller of two word lists (at least two words) is inside the other. */
const within = (a: string[], b: string[]) => {
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  return s.length >= 2 && s.length < l.length && s.every((w) => l.includes(w));
};
/** Two-letter starts of every word: a pair with none in common is not compared further. */
const starts = (lists: string[][]) => new Set(lists.flat().map((w) => w.slice(0, 2)));
const meets = (a: Set<string>, b: Set<string>) => { for (const x of a) if (b.has(x)) return true; return false; };

export type PlaceRow = { id: string; name: string | null; aliases: string; address: string | null; city: string | null; state: string | null };
type Prepped<T> = T & { keys: Set<string> };

const prepPlace = (p: PlaceRow): Prepped<PlaceRow> => {
  const keys = starts([p.name, ...parseList(p.aliases), p.city].map(words));
  if (addrKey(p.address)) keys.add(`@${addrKey(p.address)}`);
  return { ...p, keys };
};

/**
 * Why two places look like the same one, or null. The same address is enough. Otherwise the towns and states must
 * not disagree (an empty one agrees with anything; "AZ" is Arizona), and either both are known only by their town
 * and it is the same town, or their names (or other names), without the town, state and filler words, are the same
 * words, one inside the other, or spelled alike.
 */
export function placeReasons(a: PlaceRow, b: PlaceRow): string[] | null {
  const aa = addrKey(a.address), ba = addrKey(b.address);
  if (aa && aa === ba) return ["same address"];
  const [ca, cb, sa, sb] = [joined(a.city), joined(b.city), stateKey(a.state) || nameState(a.name), stateKey(b.state) || nameState(b.name)];
  if (sa && sb && sa !== sb) return null;
  const drop = new Set([ca, cb, sa, sb].flatMap((x) => x.split(" ")).filter(Boolean));
  for (const s of [sa, sb]) for (const [ab, full] of Object.entries(STATES)) if (full === s) drop.add(ab);
  const cores = (p: PlaceRow) =>
    [p.name, ...parseList(p.aliases)].map((n) => words(n).map((w) => NAME_ABBR[w] ?? w).filter((w) => !STOP.has(w) && !drop.has(w))).filter((c) => c.length);
  const [na, nb] = [cores(a), cores(b)];
  const town = ca && ca === cb ? `both in ${[a.city, a.state ?? b.state].filter(Boolean).join(", ")}` : null;
  // a place whose names are only its town (or that has no name) stands for the town itself
  if (!na.length || !nb.length) {
    if (na.length || nb.length) return null;
    const ta = ca || joined(a.name), tb = cb || joined(b.name);
    return ta && ta === tb ? ["the same town"] : null;
  }
  if (ca && cb && ca !== cb) return null;
  let why: string | null = null;
  for (const x of na) for (const y of nb) {
    if (sameSet(x, y)) why = "same name";
    else if (!why && (within(x, y) || (Math.min(x.join(" ").length, y.join(" ").length) >= 5 && similarity(x.join(" "), y.join(" ")) >= 0.85)))
      why = "similar names";
  }
  return why ? [why, ...(town ? [town] : [])] : null;
}

export type PersonRow = {
  id: string; display_name: string; full_name: string | null; nicknames: string | null; birth_year: number | null; death_year: number | null;
  relation_to_me: string | null;
};

const personNames = (p: PersonRow) => [p.display_name, p.full_name, ...parseList(p.nicknames)].filter((n): n is string => !!n && !!n.trim());
const prepPerson = (p: PersonRow): Prepped<PersonRow> => ({ ...p, keys: starts(personNames(p).map(words)) });

/**
 * Why two people look like the same person, or null: a name (display, full or other name) they share, names with the
 * same words or one inside the other, names spelled alike, or a one-word name that is the first name of the other's
 * full name. Birth or death years more than a couple of years apart rule it out.
 */
export function personReasons(a: PersonRow, b: PersonRow): string[] | null {
  if (a.birth_year && b.birth_year && Math.abs(a.birth_year - b.birth_year) > 2) return null;
  if (a.death_year && b.death_year && Math.abs(a.death_year - b.death_year) > 1) return null;
  const [na, nb] = [personNames(a), personNames(b)];
  let why: string | null = null;
  for (const x of na) for (const y of nb) {
    const [wx, wy] = [words(x), words(y)];
    if (!wx.length || !wy.length) continue;
    if (wx.join(" ") === wy.join(" ")) { why = `both called “${x.trim()}”`; break; }
    if (why) continue;
    if (sameSet(wx, wy) || within(wx, wy) || (Math.min(x.length, y.length) >= 6 && similarity(wx.join(" "), wy.join(" ")) >= 0.85)) why = "similar names";
    else if ((wx.length === 1 && wy.length > 1 && wy[0] === wx[0]) || (wy.length === 1 && wx.length > 1 && wx[0] === wy[0]))
      why = `“${(wx.length === 1 ? x : y).trim()}” may be short for “${(wx.length === 1 ? y : x).trim()}”`;
  }
  if (!why) return null;
  const extra: string[] = [];
  if (a.birth_year && b.birth_year) extra.push(`both born about ${a.birth_year}`);
  if (a.relation_to_me && joined(a.relation_to_me) === joined(b.relation_to_me)) extra.push(`both “${a.relation_to_me}”`);
  return [why, ...extra];
}

/** Pairs [i, j, reasons] (i < j) among the rows that look alike, minus the dismissed and the blocked ones. */
function pairsOf<T extends { id: string; keys: Set<string> }>(rows: T[], why: (a: T, b: T) => string[] | null, skip: (a: string, b: string) => boolean) {
  const out: [T, T, string[]][] = [];
  for (let i = 0; i < rows.length; i++)
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i], b = rows[j];
      if (skip(a.id, b.id)) continue;
      const r = meets(a.keys, b.keys) ? why(a, b) : null;
      if (r) out.push([a, b, r]);
    }
  return out;
}

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
const MAX_PAIRS = 100;

async function dismissed(db: D1Database, kind: "place" | "person") {
  const { results } = await db.prepare("SELECT a, b FROM hygiene_dismissed WHERE kind = ?").bind(kind).all<{ a: string; b: string }>();
  return new Set(results.map((r) => pairKey(r.a, r.b)));
}

/** Likely duplicate places, the one with more photos first in each pair. */
async function placePairs(db: D1Database) {
  const [{ results }, links, gone] = await Promise.all([
    db.prepare("SELECT id, name, aliases, address, city, state, country, status FROM places ORDER BY id").all<PlaceRow & { country: string | null; status: string }>(),
    shownLinks(db, "place"),
    dismissed(db, "place"),
  ]);
  const count = (id: string) => links.get(id)?.length ?? 0;
  const out = (r: PlaceRow & { country: string | null; status: string }) => ({
    id: r.id, name: r.name, aliases: parseList(r.aliases), address: r.address, city: r.city, state: r.state, country: r.country, status: r.status,
    photo_count: count(r.id),
  });
  return pairsOf(results.map(prepPlace), placeReasons, (a, b) => gone.has(pairKey(a, b))).map(([a, b, reasons]) => {
    const [x, y] = count(b.id) > count(a.id) ? [b, a] : [a, b];
    return { a: out(x as any), b: out(y as any), reasons };
  });
}

const VISIBLE = `photo_id IN (SELECT id FROM photos WHERE status = 'ready' AND discarded = 0 AND ${notHidden("photos")})`;

/**
 * Likely duplicate people, the one with more photos first in each pair. Never suggested: two people who each have
 * their own sign-in, or who are both named in one photo.
 */
async function personPairs(db: D1Database) {
  const [{ results }, together, gone] = await Promise.all([
    db.prepare(
      `SELECT pe.*, EXISTS (SELECT 1 FROM users u WHERE u.person_id = pe.id) AS linked,
              (SELECT COUNT(DISTINCT f.photo_id) FROM faces f WHERE f.person_id = pe.id AND f.status = 'confirmed' AND f.${VISIBLE}) AS photo_count,
              cf.photo_id AS c_photo, cp.copies_v AS c_v, cp.rotation AS c_rot, cf.x AS c_x, cf.y AS c_y, cf.w AS c_w, cf.h AS c_h, ${isSensitive("cp")} AS c_sens
       FROM people pe
       LEFT JOIN faces cf ON cf.id = (SELECT f.id FROM faces f WHERE f.person_id = pe.id AND f.status = 'confirmed' AND f.${VISIBLE}
                                      ORDER BY f.id IS pe.cover_face_id DESC, f.w * f.h >= 1, f.w * f.h DESC, f.id LIMIT 1)
       LEFT JOIN photos cp ON cp.id = cf.photo_id
       ORDER BY pe.id`,
    ).all<any>(),
    db.prepare(
      `SELECT DISTINCT x.person_id AS a, y.person_id AS b FROM faces x JOIN faces y ON y.photo_id = x.photo_id AND y.person_id > x.person_id
       WHERE x.status = 'confirmed' AND y.status = 'confirmed'`,
    ).all<{ a: string; b: string }>(),
    dismissed(db, "person"),
  ]);
  const seen = new Set(together.results.map((r) => pairKey(r.a, r.b)));
  const linked = new Set(results.filter((r) => r.linked).map((r) => r.id as string));
  const out = (r: any) => ({
    id: r.id, display_name: r.display_name, full_name: r.full_name, nicknames: parseList(r.nicknames), relation_to_me: r.relation_to_me,
    birth_year: r.birth_year, death_year: r.death_year, linked: !!r.linked, photo_count: r.photo_count,
    cover: r.c_photo ? { photo_id: r.c_photo, copies_v: r.c_v, rotation: r.c_rot, x: r.c_x, y: r.c_y, w: r.c_w, h: r.c_h, sensitive: !!r.c_sens } : null,
  });
  const skip = (a: string, b: string) => gone.has(pairKey(a, b)) || seen.has(pairKey(a, b)) || (linked.has(a) && linked.has(b));
  return pairsOf(results.map(prepPerson), personReasons, skip).map(([a, b, reasons]) => {
    const [x, y] = (b as any).photo_count > (a as any).photo_count ? [b, a] : [a, b];
    return { a: out(x), b: out(y), reasons };
  });
}

// ---- routes ----

export const hygieneApi = new Hono<HEnv>();
const body = (c: any) => c.req.json().catch(() => null);

hygieneApi.get("/hygiene", async (c) => {
  const [places, people] = await Promise.all([placePairs(c.env.DB), personPairs(c.env.DB)]);
  return c.json({ places: places.slice(0, MAX_PAIRS), people: people.slice(0, MAX_PAIRS) });
});

/** How many pairs are waiting (for the landing page and its attention cards). */
export async function duplicateCount(db: D1Database) {
  const [places, people] = await Promise.all([placePairs(db), personPairs(db)]);
  return { places: places.length, people: people.length, total: places.length + people.length };
}
hygieneApi.get("/hygiene/count", async (c) => c.json(await duplicateCount(c.env.DB)));

/** "Not the same": {kind: "place" | "person", a, b}. */
hygieneApi.post("/hygiene/dismiss", async (c) => {
  const b: any = await body(c);
  if (!b || !["place", "person"].includes(b.kind) || typeof b.a !== "string" || typeof b.b !== "string" || !ID_RE.test(b.a) || !ID_RE.test(b.b) ||
      b.a === b.b || Object.keys(b).length !== 3) return c.json({ error: "invalid body" }, 400);
  const [x, y] = b.a < b.b ? [b.a, b.b] : [b.b, b.a];
  await c.env.DB.prepare("INSERT OR IGNORE INTO hygiene_dismissed (kind, a, b, created_by, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(b.kind, x, y, c.get("email"), Date.now()).run();
  return c.json({ ok: true });
});

const PREF_RANK: Record<Pref, number> = { allow: 0, ask: 1, never: 2 };

type Override = { photo_id: string; person_id: string; decision: "allow" | "deny"; decided_by: string; decided_at: number };
/**
 * The merged person's per-photo sharing choices ("never" means never, for anything). Per photo, each of the two decides
 * by their own choice for it, else by their preference. A "deny" from either stays. An "allow" stays only when both
 * allowed that photo; otherwise it is dropped, so the merged (stricter) preference decides.
 */
async function mergedOverrides(db: D1Database, fromId: string, intoId: string, fromPref: Pref, intoPref: Pref): Promise<Override[]> {
  const { results } = await db.prepare("SELECT * FROM egress_overrides WHERE person_id IN (?, ?) ORDER BY decision = 'deny' DESC, decided_at")
    .bind(fromId, intoId).all<Override>();
  const out: Override[] = [];
  for (const photo of new Set(results.map((o) => o.photo_id))) {
    const rows = results.filter((o) => o.photo_id === photo);
    const said = (id: string, pref: Pref) => rows.find((o) => o.person_id === id)?.decision ?? pref;
    const deny = rows.find((o) => o.decision === "deny");
    if (deny) out.push(deny);
    else if (said(fromId, fromPref) === "allow" && said(intoId, intoPref) === "allow") out.push(rows[0]);
  }
  return out;
}
const lc = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

/**
 * Merge a person into another: {into}. Every face (confirmed stays confirmed, by whoever confirmed it), sign-in link,
 * sharing choice, request and note moves to `into`; its names become other names of `into`, and empty details of
 * `into` are filled from it. The sharing preference becomes the stricter of the two. A face suggestion that a person
 * already turned down for either of them is cleared. Then it is deleted.
 * When either person has a sign-in or a steward, only an admin or someone who decides for both may merge them.
 */
hygieneApi.post("/people/:id/merge", async (c) => {
  const db = c.env.DB;
  const id = c.req.param("id");
  const get = (pid: string) => db.prepare("SELECT * FROM people WHERE id = ?").bind(pid).first<any>();
  const from = ID_RE.test(id) ? await get(id) : null;
  if (!from) return c.json({ error: "not found" }, 404);
  const b: any = await body(c);
  if (!b || typeof b.into !== "string" || Object.keys(b).length !== 1) return c.json({ error: "invalid body" }, 400);
  const into = b.into !== from.id && ID_RE.test(b.into) ? await get(b.into) : null;
  if (!into) return c.json({ error: "into must be another existing person" }, 400);
  const { results: users } = await db.prepare("SELECT email, person_id FROM users WHERE person_id IN (?, ?)").bind(from.id, into.id).all<any>();
  const fromUser = users.find((u) => u.person_id === from.id), intoUser = users.find((u) => u.person_id === into.id);
  if (fromUser && intoUser) return c.json({ error: "both people have their own sign-in, so they are not the same person" }, 409);
  if (from.steward_email && into.steward_email && from.steward_email !== into.steward_email)
    return c.json({ error: "they have different stewards; give them the same steward first" }, 409);
  const email = c.get("email");
  if ((fromUser || intoUser || from.steward_email || into.steward_email) && (await decidable(db, [from.id, into.id], email, c.get("role"))).size < 2)
    return c.json({ error: "only an admin, or whoever decides for both people, can merge them" }, 403);

  const fill = (k: string) => into[k] ?? from[k];
  const birth = fill("birth_year"), death = fill("death_year");
  if (typeof birth === "number" && typeof death === "number" && death < birth) return c.json({ error: "the merged years would be out of order" }, 400);
  const fullName = fill("full_name");
  const nicknames: string[] = [];
  for (const n of [...parseList(into.nicknames), from.display_name, from.full_name, ...parseList(from.nicknames)])
    if (n && lc(n) !== lc(into.display_name) && lc(n) !== lc(fullName) && !nicknames.some((x) => lc(x) === lc(n))) nicknames.push(n);
  const notes = into.notes && from.notes ? `${into.notes}\n\n${from.notes}`.slice(0, 2000) : fill("notes");
  const pref = from.egress_pref === null && into.egress_pref === null ? null
    : [effectivePref(from.egress_pref, fromUser), effectivePref(into.egress_pref, intoUser)].sort((x, y) => PREF_RANK[y] - PREF_RANK[x])[0];
  // suggestions a person already turned down for the other one ("not this person" now means not this merged person)
  const { results: refused } = await db.prepare(
    `SELECT f.id FROM faces f JOIN face_rejections r ON r.face_id = f.id
     WHERE f.status IN ('suggested','auto') AND ((f.person_id = ?1 AND r.person_id = ?2) OR (f.person_id = ?2 AND r.person_id = ?1))`,
  ).bind(from.id, into.id).all<{ id: string }>();
  const refusedIds = JSON.stringify(refused.map((r) => r.id));
  const overrides = await mergedOverrides(db, from.id, into.id, effectivePref(from.egress_pref, fromUser), effectivePref(into.egress_pref, intoUser));
  const t = Date.now();
  await db.batch([
    db.prepare(
      `UPDATE people SET full_name = ?, nicknames = ?, relation_to_me = ?, birth_year = ?, death_year = ?, notes = ?, egress_pref = ?, steward_email = ?${forgetGedcom(["full_name", "birth_year", "death_year"])},
         updated_at = ? WHERE id = ?`,
    ).bind(fullName, nicknames.length ? JSON.stringify(nicknames.slice(0, 10)) : null, fill("relation_to_me"), birth, death, notes, pref,
      fill("steward_email"), t, into.id),
    db.prepare("UPDATE faces SET status = 'unknown', person_id = NULL, match_score = NULL, match_basis = NULL, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))")
      .bind(t, refusedIds),
    db.prepare("UPDATE faces SET person_id = ?1, updated_at = ?3 WHERE person_id = ?2").bind(into.id, from.id, t),
    db.prepare("INSERT OR IGNORE INTO face_rejections (face_id, person_id, created_at) SELECT face_id, ?1, created_at FROM face_rejections WHERE person_id = ?2")
      .bind(into.id, from.id),
    db.prepare("DELETE FROM face_rejections WHERE person_id = ?").bind(from.id),
    // a face a person confirmed as one of them is that person, whatever was said about the other
    db.prepare("DELETE FROM face_rejections WHERE person_id = ?1 AND face_id IN (SELECT id FROM faces WHERE person_id = ?1 AND status = 'confirmed')").bind(into.id),
    db.prepare("DELETE FROM egress_overrides WHERE person_id IN (?, ?)").bind(from.id, into.id),
    ...overrides.map((o) =>
      db.prepare("INSERT INTO egress_overrides (photo_id, person_id, decision, decided_by, decided_at) VALUES (?, ?, ?, ?, ?)")
        .bind(o.photo_id, into.id, o.decision, o.decided_by, o.decided_at)),
    db.prepare("UPDATE OR IGNORE egress_requests SET person_id = ? WHERE person_id = ?").bind(into.id, from.id),
    db.prepare("DELETE FROM egress_requests WHERE person_id = ?").bind(from.id), // only a second pending request for the same photo is left
    db.prepare("UPDATE users SET person_id = ? WHERE person_id = ?").bind(into.id, from.id),
    db.prepare("UPDATE notes SET target_id = ?1, updated_at = ?3 WHERE target_type = 'person' AND target_id = ?2").bind(into.id, from.id, t),
    db.prepare(`UPDATE notes SET people = replace(people, '"' || ?2 || '"', '"' || ?1 || '"') WHERE people LIKE '%' || ?2 || '%'`).bind(into.id, from.id),
    db.prepare("DELETE FROM hygiene_dismissed WHERE kind = 'person' AND (a = ?1 OR b = ?1)").bind(from.id),
    // family links (#11) move to the merged person; a link between the two of them goes, and a spouse pair keeps its smaller id first
    db.prepare("DELETE FROM relationships WHERE (person_a = ?1 AND person_b = ?2) OR (person_a = ?2 AND person_b = ?1)").bind(from.id, into.id),
    db.prepare("UPDATE OR IGNORE relationships SET person_a = ?1 WHERE person_a = ?2").bind(into.id, from.id),
    db.prepare("UPDATE OR IGNORE relationships SET person_b = ?1 WHERE person_b = ?2").bind(into.id, from.id),
    db.prepare("UPDATE OR IGNORE relationships SET person_a = person_b, person_b = person_a WHERE type = 'spouse' AND person_a > person_b"),
    db.prepare("DELETE FROM relationships WHERE person_a = ?1 OR person_b = ?1 OR (type = 'spouse' AND person_a > person_b)").bind(from.id),
    // a parent link the merge turned around (one was the other's parent, the other the merged person's) goes both ways now: drop it
    db.prepare(
      `DELETE FROM relationships WHERE type = 'parent' AND (person_a = ?1 OR person_b = ?1)
         AND EXISTS (SELECT 1 FROM relationships x WHERE x.type = 'parent' AND x.person_a = relationships.person_b AND x.person_b = relationships.person_a)`,
    ).bind(into.id),
    db.prepare("UPDATE OR IGNORE relationships_removed SET person_a = ?1 WHERE person_a = ?2").bind(into.id, from.id),
    db.prepare("UPDATE OR IGNORE relationships_removed SET person_b = ?1 WHERE person_b = ?2").bind(into.id, from.id),
    db.prepare("DELETE FROM relationships_removed WHERE person_a = ?1 OR person_b = ?1").bind(from.id),
    db.prepare("DELETE FROM people WHERE id = ?").bind(from.id),
    recountOfFaces(db, refused.map((r) => r.id)),
    markStale(db, "id IN (SELECT photo_id FROM faces WHERE person_id = ? AND status = 'confirmed')", into.id),
    queueMatch(db),
    audit(db, email, "person_merge", "person", into.id, { from: from.id, name: from.display_name }),
  ]);
  const out = await get(into.id);
  return c.json({ ...out, nicknames: parseList(out.nicknames) });
});
