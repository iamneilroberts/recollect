// The egress rule (docs/summaries/m4-plan.md §2): a photo leaves the vault only if every tagged person allows it.
// Checked on every request; nothing here is cached, so a preference change, an approval or a revoke applies at once.
import { newId } from "./ulid";
import { notFlagged } from "./visibility";

export type Pref = "allow" | "ask" | "never";
export type Decision = Pref | "deny";
export type State = "allowed" | "pending" | "blocked";
export type PersonEgress = {
  person_id: string; name: string; pref: Pref; pref_is_default: boolean; override: "allow" | "deny" | null; decision: Decision;
};

export const PREFS = ["allow", "ask", "never"];
const CHUNK = 400;

/** A NULL preference is the default: 'ask' for a person with a linked account, else 'allow'. */
export const effectivePref = (pref: string | null, linked: unknown): Pref => (pref as Pref | null) ?? (linked ? "ask" : "allow");

/** Each photo's tagged people (a suggested, auto or confirmed face) and how each decides. Untagged photos are absent. */
export async function egressPeople(db: D1Database, photoIds: string[]): Promise<Map<string, PersonEgress[]>> {
  const out = new Map<string, PersonEgress[]>();
  const ids = [...new Set(photoIds)];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { results } = await db.prepare(
      `SELECT DISTINCT f.photo_id, pe.id AS person_id, pe.display_name AS name, pe.egress_pref,
              EXISTS (SELECT 1 FROM users u WHERE u.person_id = pe.id) AS linked, o.decision AS override
       FROM faces f JOIN people pe ON pe.id = f.person_id
       LEFT JOIN egress_overrides o ON o.photo_id = f.photo_id AND o.person_id = pe.id
       WHERE f.photo_id IN (SELECT value FROM json_each(?)) AND f.status IN ('suggested','auto','confirmed')
       ORDER BY pe.display_name COLLATE NOCASE, pe.id`,
    ).bind(JSON.stringify(ids.slice(i, i + CHUNK))).all<any>();
    for (const r of results) {
      const pref = effectivePref(r.egress_pref, r.linked);
      const list = out.get(r.photo_id) ?? [];
      list.push({ person_id: r.person_id, name: r.name, pref, pref_is_default: r.egress_pref === null, override: r.override ?? null, decision: r.override ?? pref });
      out.set(r.photo_id, list);
    }
  }
  return out;
}

export const stateOf = (people: PersonEgress[] = []): State =>
  people.some((p) => p.decision === "never" || p.decision === "deny") ? "blocked"
    : people.some((p) => p.decision === "ask") ? "pending" : "allowed";

/**
 * Photos (of these) that are hidden (#17) or flagged sensitive (#20). Either one blocks every egress path, whatever
 * the tagged people allow. A back follows its front.
 */
export async function flaggedPhotos(db: D1Database, photoIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const ids = [...new Set(photoIds)];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { results } = await db.prepare(
      `SELECT p.id FROM photos p LEFT JOIN photos f ON f.id = p.back_of
       WHERE p.id IN (SELECT value FROM json_each(?))
         AND (p.hidden_at IS NOT NULL OR p.sensitive_at IS NOT NULL OR f.hidden_at IS NOT NULL OR f.sensitive_at IS NOT NULL)`,
    ).bind(JSON.stringify(ids.slice(i, i + CHUNK))).all<{ id: string }>();
    for (const r of results) out.add(r.id);
  }
  return out;
}

/** The egress state of each photo: blocked when hidden or sensitive, else from its tagged people. */
async function statesOf(db: D1Database, photoIds: string[], people: Map<string, PersonEgress[]>): Promise<Map<string, State>> {
  const flagged = await flaggedPhotos(db, photoIds);
  return new Map(photoIds.map((id) => [id, flagged.has(id) ? "blocked" : stateOf(people.get(id))]));
}

/** States only, for showing inside the vault; creates no requests. */
export async function egressStates(db: D1Database, photoIds: string[]): Promise<Map<string, State>> {
  return statesOf(db, photoIds, await egressPeople(db, photoIds));
}

/**
 * The check for photos about to leave the vault. A pending photo gets a pending request for each person it waits on
 * (an existing pending request for that photo and person is reused).
 */
export async function checkEgress(
  db: D1Database, photoIds: string[], purpose: "share" | "download", by: { requested_by: string; share_id?: string | null },
): Promise<Map<string, State>> {
  const people = await egressPeople(db, photoIds);
  const states = await statesOf(db, photoIds, people);
  const asks = photoIds.filter((id) => states.get(id) === "pending")
    .flatMap((id) => people.get(id)!.filter((p) => p.decision === "ask").map((p) => [id, p.person_id] as const));
  if (asks.length) {
    const { results } = await db.prepare(
      "SELECT photo_id, person_id FROM egress_requests WHERE status = 'pending' AND photo_id IN (SELECT value FROM json_each(?))",
    ).bind(JSON.stringify([...new Set(asks.map(([ph]) => ph))])).all<{ photo_id: string; person_id: string }>();
    const have = new Set(results.map((r) => `${r.photo_id}|${r.person_id}`));
    const now = Date.now();
    const stmts = asks.filter(([ph, pe]) => !have.has(`${ph}|${pe}`)).map(([ph, pe]) => db.prepare(
      `INSERT OR IGNORE INTO egress_requests (id, photo_id, person_id, share_id, purpose, status, requested_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).bind(newId(now), ph, pe, by.share_id ?? null, purpose, by.requested_by, now));
    if (stmts.length) await db.batch(stmts);
  }
  return states;
}

/** The people (of these) this user can decide for: the user linked to them, their steward, or any admin. */
export async function decidable(db: D1Database, personIds: string[], email: string, role: string): Promise<Set<string>> {
  if (role === "admin") return new Set(personIds);
  if (!personIds.length) return new Set();
  const { results } = await db.prepare(
    `SELECT id FROM people pe WHERE id IN (SELECT value FROM json_each(?1))
       AND (steward_email = ?2 OR EXISTS (SELECT 1 FROM users u WHERE u.person_id = pe.id AND u.email = ?2))`,
  ).bind(JSON.stringify(personIds), email).all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}

export const canDecide = async (db: D1Database, personId: string, email: string, role: string) =>
  (await decidable(db, [personId], email, role)).has(personId);

/** The egress fields a person record adds for the viewer (GET/PATCH /api/people/:id). */
export async function personEgress(db: D1Database, p: { id: string; egress_pref: string | null; steward_email: string | null }, email: string, role: string) {
  const linked = await db.prepare("SELECT 1 AS x FROM users WHERE person_id = ? LIMIT 1").bind(p.id).first();
  return {
    egress_pref: p.egress_pref, effective_pref: effectivePref(p.egress_pref, linked), steward_email: p.steward_email,
    can_edit_egress: await canDecide(db, p.id, email, role),
  };
}

/** Validates the egress fields of a person PATCH body; returns only the fields present, or null when invalid. */
export function egressFields(b: any): { egress_pref?: Pref | null; steward_email?: string | null } | null {
  if (!b || typeof b !== "object") return null;
  const v: { egress_pref?: Pref | null; steward_email?: string | null } = {};
  if (b.egress_pref !== undefined) {
    if (!(b.egress_pref === null || PREFS.includes(b.egress_pref))) return null;
    v.egress_pref = b.egress_pref;
  }
  if (b.steward_email !== undefined) {
    if (!(b.steward_email === null || (typeof b.steward_email === "string" && /^[^\s@]+@[^\s@]+$/.test(b.steward_email.trim()) && b.steward_email.length <= 254)))
      return null;
    v.steward_email = b.steward_email === null ? null : b.steward_email.trim().toLowerCase();
  }
  return v;
}

/** Pending requests this user can decide that still wait on that person (no override since, preference still 'ask'). */
export async function myRequests(db: D1Database, email: string, role: string) {
  const { results } = await db.prepare(
    `SELECT r.id, r.photo_id, r.person_id, pe.display_name AS name, r.purpose, r.share_id, r.requested_by, r.created_at,
            p.copies_v, p.rotation
     FROM egress_requests r JOIN people pe ON pe.id = r.person_id JOIN photos p ON p.id = r.photo_id
     WHERE r.status = 'pending' AND p.status = 'ready' AND p.discarded = 0 AND ${notFlagged("p")}
       AND (?2 = 'admin' OR pe.steward_email = ?1 OR EXISTS (SELECT 1 FROM users u WHERE u.person_id = pe.id AND u.email = ?1))
     ORDER BY r.created_at DESC, r.id DESC LIMIT 500`,
  ).bind(email, role).all<any>();
  const people = await egressPeople(db, results.map((r) => r.photo_id));
  return results.filter((r) => people.get(r.photo_id)?.find((p) => p.person_id === r.person_id)?.decision === "ask");
}

export const audit = (db: D1Database, actor: string, action: string, targetType: string, targetId: string, detail?: unknown) =>
  db.prepare("INSERT INTO audit_log (at, actor, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(Date.now(), actor, action, targetType, targetId, detail === undefined ? null : JSON.stringify(detail));
