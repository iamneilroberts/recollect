// The value a photo shows for each field, resolved from its assertions (docs/summaries/m3-plan.md "Apply rules").
// One place for the order: locked first, then source, then confidence, then newest. Pending, rejected and
// superseded assertions never show.

export const SOURCE_RANK: Record<string, number> = { user: 0, batch_context: 1, rule: 2, face_match: 3, claude: 4, jev: 5 };

type Ranked = { id: number; source: string; confidence: number | null; locked: number };
/** Negative when `a` beats `b`. */
export const better = (a: Ranked, b: Ranked) =>
  b.locked - a.locked || (SOURCE_RANK[a.source] ?? 9) - (SOURCE_RANK[b.source] ?? 9) ||
  (b.confidence ?? -1) - (a.confidence ?? -1) || b.id - a.id;

export type Shown = { value: unknown; source: string; locked: boolean; assertion_id: number; confidence: number | null; evidence: string[] };
export type AssertionRow = Ranked & { subject_id: string; field: string; value: string; evidence: string | null };

const parse = (s: string | null) => { try { return s === null ? null : JSON.parse(s); } catch { return null; } };

/** The live (not pending, rejected or superseded) photo assertions of these photos, optionally only some fields. */
export async function liveAssertions(db: D1Database, photoIds: string[], fields?: string[]): Promise<AssertionRow[]> {
  if (!photoIds.length) return [];
  const only = fields ? " AND field IN (SELECT value FROM json_each(?2))" : "";
  const { results } = await db.prepare(
    `SELECT id, subject_id, field, value, source, confidence, evidence, locked FROM assertions
     WHERE subject_type = 'photo' AND subject_id IN (SELECT value FROM json_each(?1))
       AND status NOT IN ('superseded','rejected') AND pending = 0${only}`,
  ).bind(JSON.stringify(photoIds), ...(fields ? [JSON.stringify(fields)] : [])).all<AssertionRow>();
  return results;
}

/** The winner of each (photo, field) among the given rows. */
export function resolve(rows: AssertionRow[]): Map<string, Record<string, Shown>> {
  const win = new Map<string, AssertionRow>();
  for (const r of rows) {
    const k = `${r.subject_id}|${r.field}`;
    const cur = win.get(k);
    if (!cur || better(r, cur) < 0) win.set(k, r);
  }
  const out = new Map<string, Record<string, Shown>>();
  for (const r of win.values()) {
    const m = out.get(r.subject_id) ?? {};
    m[r.field] = {
      value: parse(r.value), source: r.source, locked: !!r.locked, assertion_id: r.id,
      confidence: r.confidence, evidence: parse(r.evidence) ?? [],
    };
    out.set(r.subject_id, m);
  }
  return out;
}

export const shownValues = async (db: D1Database, photoIds: string[], fields?: string[]) =>
  resolve(await liveAssertions(db, photoIds, fields));

const yearOf = (v: unknown) => (typeof v === "string" && /^\d{4}/.test(v) ? v.slice(0, 4) : null);

/** "1997", "1990–1999", or null, from the shown date fields (one end alone gives both). */
export function dateLabel(s: Record<string, Shown> | undefined): string | null {
  const lo = yearOf(s?.date_earliest?.value) ?? yearOf(s?.date_latest?.value);
  const hi = yearOf(s?.date_latest?.value) ?? lo;
  if (!lo || !hi) return null;
  return lo === hi ? lo : `${lo}–${hi}`;
}

/** List items gain the shown caption, a date label and the enrichment status. */
export async function withListFields<T extends { id: string; enrich_status?: string | null }>(db: D1Database, photos: T[]) {
  const shown = await shownValues(db, photos.map((p) => p.id), ["caption", "date_earliest", "date_latest"]);
  return photos.map((p) => {
    const s = shown.get(p.id);
    const caption = s?.caption?.value;
    return { ...p, caption: typeof caption === "string" ? caption : null, date_label: dateLabel(s) };
  });
}

/** Mark photos that were already enriched as able to learn more. `where` is an SQL condition on photos. */
export const markStale = (db: D1Database, where: string, ...args: unknown[]) =>
  db.prepare(`UPDATE photos SET enrich_stale = 1 WHERE enrich_status = 'done' AND (${where})`).bind(...args);
