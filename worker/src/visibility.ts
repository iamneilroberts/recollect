// The one place that says which photos are hidden (#17) or sensitive (#20). Every query that lists, counts, serves or
// hands out photos uses these, so a back always follows its front. `t` is the photos table or alias in the query.

/** SQL: photo `t` is not hidden (judged by its front). For anything a member sees: lists, counts, queues. */
export const notHidden = (t: string) =>
  `NOT EXISTS (SELECT 1 FROM photos hx WHERE hx.id = COALESCE(${t}.back_of, ${t}.id) AND hx.hidden_at IS NOT NULL)`;

/** SQL: photo `t` is neither hidden nor sensitive (judged by its front). For anything that leaves the vault or goes to AI. */
export const notFlagged = (t: string) =>
  `NOT EXISTS (SELECT 1 FROM photos fx WHERE fx.id = COALESCE(${t}.back_of, ${t}.id) AND (fx.hidden_at IS NOT NULL OR fx.sensitive_at IS NOT NULL))`;

/** SQL: photo `t` is a front whose faces count as "faces to name" (#19): ready, kept, not hidden. Sensitive photos
 *  count (members see them blurred and can name them); only the help feed skips them. */
export const toNameFront = (t: string) => `${t}.status = 'ready' AND ${t}.discarded = 0 AND ${t}.back_of IS NULL AND ${notHidden(t)}`;

/**
 * SQL subquery: the one "faces to name" count (#19) that Home, Review, the Review tab badge and the Faces wall show.
 * A face counts while no person is confirmed for it: no one yet ('unknown') or only the matcher's guess ('suggested',
 * which still waits for a yes). Auto-tags have a person and are checked under Auto-tags; ignored faces never count.
 * Look-alike groups are a different number and are always labeled as groups.
 */
export const FACES_TO_NAME = `(SELECT COALESCE(SUM(tn.unidentified_count), 0) FROM photos tn WHERE ${toNameFront("tn")})`;

/** SQL: 1 when photo `t` is sensitive (judged by its front), else 0. */
export const isSensitive = (t: string) =>
  `EXISTS (SELECT 1 FROM photos sx WHERE sx.id = COALESCE(${t}.back_of, ${t}.id) AND sx.sensitive_at IS NOT NULL)`;

/**
 * The ids (of these) this user may not see: hidden, and they neither hid it nor are an admin. A route that takes photo
 * ids in its body treats these exactly like ids that do not exist.
 */
export async function unseenIds(db: D1Database, ids: string[], email: string, role: string): Promise<Set<string>> {
  if (role === "admin" || !ids.length) return new Set();
  const { results } = await db.prepare(
    `SELECT p.id FROM photos p JOIN photos f ON f.id = COALESCE(p.back_of, p.id)
     WHERE p.id IN (SELECT value FROM json_each(?)) AND f.hidden_at IS NOT NULL AND f.hidden_by IS NOT ?`,
  ).bind(JSON.stringify([...new Set(ids)]), email).all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}
