// The value a photo shows for each field, resolved from its assertions (docs/summaries/m3-plan.md "Apply rules").
// One place for the order: locked first, then source, then confidence, then newest. Pending, rejected and
// superseded assertions never show.
import { isSensitive } from "./visibility";

export const SOURCE_RANK: Record<string, number> = { user: 0, batch_context: 1, rule: 2, face_match: 3, claude: 4, jev: 5 };

type Ranked = { id: number; source: string; confidence: number | null; locked: number };
/** Negative when `a` beats `b`. */
export const better = (a: Ranked, b: Ranked) =>
  b.locked - a.locked || (SOURCE_RANK[a.source] ?? 9) - (SOURCE_RANK[b.source] ?? 9) ||
  (b.confidence ?? -1) - (a.confidence ?? -1) || b.id - a.id;

/** ref_id: the place or event record a place or event value is read through (null when not linked). */
export type Shown = { value: unknown; source: string; locked: boolean; assertion_id: number; confidence: number | null; evidence: string[]; ref_id: string | null };
export type AssertionRow = Ranked & { subject_id: string; field: string; value: string; evidence: string | null; ref_id?: string | null };

const parse = (s: string | null) => { try { return s === null ? null : JSON.parse(s); } catch { return null; } };

/** A linked place value as the API shows it: the record's parts, address and id. */
export const PLACE_JSON = (t: string) =>
  `json_object('name', ${t}.name, 'city', ${t}.city, 'state', ${t}.state, 'country', ${t}.country, 'address', ${t}.address, 'place_id', ${t}.id)`;

/**
 * The live (not pending, rejected or superseded) photo assertions of these photos, optionally only some fields.
 * A place or event assertion linked to a record (M5) carries the record's current value, not the one it was made with.
 */
export async function liveAssertions(db: D1Database, photoIds: string[], fields?: string[]): Promise<AssertionRow[]> {
  if (!photoIds.length) return [];
  const only = fields ? " AND a.field IN (SELECT value FROM json_each(?2))" : "";
  const { results } = await db.prepare(
    `SELECT a.id, a.subject_id, a.field, a.source, a.confidence, a.evidence, a.locked,
            CASE WHEN pl.id IS NOT NULL THEN ${PLACE_JSON("pl")} WHEN ev.id IS NOT NULL THEN json_quote(ev.name) ELSE a.value END AS value,
            COALESCE(pl.id, ev.id) AS ref_id
     FROM assertions a
     LEFT JOIN places pl ON a.field = 'place' AND pl.id = a.ref_id
     LEFT JOIN events ev ON a.field = 'event' AND ev.id = a.ref_id
     WHERE a.subject_type = 'photo' AND a.subject_id IN (SELECT value FROM json_each(?1))
       AND a.status NOT IN ('superseded','rejected') AND a.pending = 0${only}`,
  ).bind(JSON.stringify(photoIds), ...(fields ? [JSON.stringify(fields)] : [])).all<AssertionRow>();
  return results;
}

type Place = { name?: string | null; city?: string | null; state?: string | null; country?: string | null };

/** b's non-null parts all agree with a, and b adds at least one part a lacks. */
function refinesPlace(a: Place | null, b: Place | null): boolean {
  if (!a || !b) return false;
  const keys = ["name", "city", "state", "country"] as const;
  const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : null);
  return keys.every((k) => !norm(a[k]) || norm(a[k]) === norm(b[k])) && keys.some((k) => !norm(a[k]) && norm(b[k]));
}

/**
 * The winner of each (photo, field) among the given rows. The two dates are one range: the better of the two ends'
 * winners picks the source, and both ends come from that source (an end it lacks stays open), so a range never
 * shows reversed. A batch's context is a starting guess: when an AI value narrows it (a date range inside the
 * batch's range, an open end counting as unbounded; a place that agrees with the batch's and adds detail), the
 * narrower value shows instead. Locked values and a person's own values are never displaced.
 */
export function resolve(rows: AssertionRow[]): Map<string, Record<string, Shown>> {
  const win = new Map<string, AssertionRow>();
  const ai = new Map<string, AssertionRow>(); // best claude row per (photo, field)
  const bySource = new Map<string, AssertionRow>(); // best date row per (photo, field, source)
  const keep = (m: Map<string, AssertionRow>, k: string, r: AssertionRow) => { const c = m.get(k); if (!c || better(r, c) < 0) m.set(k, r); };
  for (const r of rows) {
    const k = `${r.subject_id}|${r.field}`;
    keep(win, k, r);
    // a value that can narrow the batch's guess: the AI's, or a camera's clock (source 'rule', #6), which ranks above it
    if (r.source === "claude" || r.source === "rule") keep(ai, k, r);
    if (r.field === "date_earliest" || r.field === "date_latest") keep(bySource, `${k}|${r.source}`, r);
  }
  const isBatch = (r: AssertionRow | undefined) => !!r && r.source === "batch_context" && !r.locked;
  const setOrOpen = (k: string, r: AssertionRow | undefined) => (r ? win.set(k, r) : win.delete(k));
  for (const photo of new Set(rows.map((r) => r.subject_id))) {
    const [kl, kh] = [`${photo}|date_earliest`, `${photo}|date_latest`];
    const wl = win.get(kl), wh = win.get(kh);
    const top = wl && wh ? (better(wl, wh) <= 0 ? wl : wh) : wl ?? wh;
    if (top) {
      const lo = bySource.get(`${kl}|${top.source}`), hi = bySource.get(`${kh}|${top.source}`);
      setOrOpen(kl, lo);
      setOrOpen(kh, hi);
      const alo = ai.get(kl), ahi = ai.get(kh);
      if (top.source === "batch_context" && !lo?.locked && !hi?.locked && alo && ahi) {
        const [bl, bh] = [lo, hi].map((r) => (r ? (parse(r.value) as string) : null));
        const [cl, ch] = [alo, ahi].map((r) => parse(r.value) as string);
        if ((bl === null || cl >= bl) && (bh === null || ch <= bh) && cl <= ch && (cl !== bl || ch !== bh)) {
          win.set(kl, alo);
          win.set(kh, ahi);
        }
      }
    }
    const pl = win.get(`${photo}|place`), apl = ai.get(`${photo}|place`);
    if (isBatch(pl) && apl && refinesPlace(parse(pl!.value), parse(apl.value))) win.set(`${photo}|place`, apl);
  }
  const out = new Map<string, Record<string, Shown>>();
  for (const r of win.values()) {
    const m = out.get(r.subject_id) ?? {};
    m[r.field] = {
      value: parse(r.value), source: r.source, locked: !!r.locked, assertion_id: r.id,
      confidence: r.confidence, evidence: parse(r.evidence) ?? [], ref_id: r.ref_id ?? null,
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

/** List items gain the shown caption, a date label, the enrichment status and whether it is flagged sensitive (#20). */
export async function withListFields<T extends { id: string; enrich_status?: string | null }>(db: D1Database, photos: T[]) {
  const ids = photos.map((p) => p.id);
  const [shown, flagged] = await Promise.all([
    shownValues(db, ids, ["caption", "date_earliest", "date_latest"]),
    ids.length
      ? db.prepare(`SELECT id FROM photos WHERE id IN (SELECT value FROM json_each(?)) AND ${isSensitive("photos")}`).bind(JSON.stringify(ids)).all<{ id: string }>()
      : Promise.resolve({ results: [] as { id: string }[] }),
  ]);
  const sensitive = new Set(flagged.results.map((r) => r.id));
  return photos.map((p) => {
    const s = shown.get(p.id);
    const caption = s?.caption?.value;
    return { ...p, caption: typeof caption === "string" ? caption : null, date_label: dateLabel(s), sensitive: sensitive.has(p.id) };
  });
}

/**
 * Mark photos that were enriched, or are being enriched now, as able to learn more. `where` is an SQL condition on
 * photos. A running photo's flag is cleared when its job starts (materialize), so a flag set during the run survives
 * the result.
 */
export const markStale = (db: D1Database, where: string, ...args: unknown[]) =>
  db.prepare(`UPDATE photos SET enrich_stale = 1, enrich_stale_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE enrich_status IN ('done','running') AND (${where})`).bind(...args);
