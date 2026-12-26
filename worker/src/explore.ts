// Explore: a cloud of facet values (people, decades, places, events, tags, batches) over the listed photos. Picking
// values narrows the photos to those matching every one, and the counts follow. Only listed photos (FRONT: ready,
// not discarded, not a back, not hidden) are read, so a hidden photo is never in a count, a label or the photos.
import { Hono } from "hono";
import { FRONT } from "./albums";
import type { HEnv } from "./batches";
import { liveAssertions, resolve, withListFields } from "./shown";

export const MAX_EXPLORE = 600;
const KINDS = ["person", "decade", "place", "event", "tag", "batch"] as const;
type Kind = (typeof KINDS)[number];
const GROUPS: Kind[] = ["decade", "person", "place", "event"];
const NONE: Record<string, string> = { decade: "No date", person: "No one named", place: "No place", event: "No event" };
const ID_RE = /^[0-9A-Z]{26}$/;
const OK: Record<Kind, (v: string) => boolean> = {
  person: (v) => ID_RE.test(v), place: (v) => ID_RE.test(v), event: (v) => ID_RE.test(v),
  decade: (v) => /^\d{3}0$/.test(v), tag: (v) => v.length <= 100, batch: (v) => v.length <= 100,
};
const yearOf = (v: unknown) => (typeof v === "string" && /^\d{4}/.test(v) ? Number(v.slice(0, 4)) : null);

export const exploreApi = new Hono<HEnv>();

exploreApi.get("/explore", async (c) => {
  const db = c.env.DB;
  const sel = {} as Record<Kind, string[]>;
  for (const k of KINDS) sel[k] = [...new Set((c.req.queries(k) ?? []).map((v) => (k === "tag" ? v.trim().toLowerCase() : v)).filter(Boolean))];
  const group = c.req.query("group") || null;
  if (KINDS.some((k) => !sel[k].every(OK[k])) || (group && !GROUPS.includes(group as Kind))) return c.json({ error: "bad filter" }, 400);

  const { results: rows } = await db.prepare(
    `SELECT p.id, p.ready_at, p.rotation, p.copies_v, p.batch_id, b.title AS batch_title
       FROM photos p LEFT JOIN batches b ON b.id = p.batch_id WHERE ${FRONT}`,
  ).all<{ id: string; ready_at: number; rotation: number; copies_v: number; batch_id: string; batch_title: string | null }>();
  const ids = rows.map((r) => r.id);
  const [shown, faces] = await Promise.all([
    liveAssertions(db, ids, ["date_earliest", "date_latest", "place", "event", "tags"]).then(resolve),
    db.prepare(
      `SELECT DISTINCT f.photo_id, f.person_id, pe.display_name, pe.birth_year, pe.relation_to_me FROM faces f JOIN people pe ON pe.id = f.person_id JOIN photos p ON p.id = f.photo_id
        WHERE f.status = 'confirmed' AND ${FRONT}`,
    ).all<{ photo_id: string; person_id: string; display_name: string; birth_year: number | null; relation_to_me: string | null }>(),
  ]);
  const names = new Map<string, string>(); // `${kind}:${value}` -> label
  const label = (k: Kind, v: string) => names.get(`${k}:${v}`) ?? (k === "decade" ? `${v}s` : v);
  const placeIds = new Set<string>(), eventIds = new Set<string>();
  const people = new Map<string, string[]>();
  const who = new Map<string, { birth_year: number | null; relation_to_me: string | null }>(); // tells two people with one name apart (#8)
  for (const f of faces.results) {
    people.set(f.photo_id, [...(people.get(f.photo_id) ?? []), f.person_id]);
    names.set(`person:${f.person_id}`, f.display_name);
    who.set(f.person_id, { birth_year: f.birth_year, relation_to_me: f.relation_to_me });
  }

  const all = rows.map((r) => {
    const s = shown.get(r.id) ?? {};
    const lo = yearOf(s.date_earliest?.value) ?? yearOf(s.date_latest?.value);
    const hi = yearOf(s.date_latest?.value) ?? lo;
    const mid = lo === null || hi === null ? null : (lo + hi) / 2;
    const tags = Array.isArray(s.tags?.value) ? (s.tags.value as unknown[]).filter((t): t is string => typeof t === "string").map((t) => t.trim().toLowerCase()).filter((t) => t && t.length <= 100) : [];
    const place = s.place?.ref_id, event = s.event?.ref_id;
    if (place) placeIds.add(place);
    if (event) eventIds.add(event);
    if (r.batch_title) names.set(`batch:${r.batch_id}`, r.batch_title);
    const keys: Record<Kind, string[]> = {
      person: people.get(r.id) ?? [], decade: mid === null ? [] : [String(Math.floor(mid / 10) * 10)],
      place: place ? [place] : [], event: event ? [event] : [], tag: [...new Set(tags)], batch: [r.batch_id],
    };
    return { row: r, mid, keys };
  });
  const [places, events] = await Promise.all([
    db.prepare("SELECT id, COALESCE(name, city) AS name FROM places WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify([...placeIds])).all<{ id: string; name: string | null }>(),
    db.prepare("SELECT id, name FROM events WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify([...eventIds])).all<{ id: string; name: string }>(),
  ]);
  for (const p of places.results) if (p.name) names.set(`place:${p.id}`, p.name);
  for (const e of events.results) names.set(`event:${e.id}`, e.name);

  // every selected value, of every kind; dated photos oldest first by the middle of their range, then undated
  const hits = all.filter((p) => KINDS.every((k) => sel[k].every((v) => p.keys[k].includes(v))))
    .sort((a, b) => (a.mid ?? Infinity) - (b.mid ?? Infinity) || a.row.ready_at - b.row.ready_at);
  const facets = {} as Record<Kind, { id: string; name: string; n: number; birth_year?: number | null; relation_to_me?: string | null }[]>;
  for (const k of KINDS) {
    const n = new Map<string, number>(sel[k].map((v) => [v, 0])); // a selected value always has its label
    for (const p of hits) for (const v of p.keys[k]) n.set(v, (n.get(v) ?? 0) + 1);
    facets[k] = [...n].map(([id, count]) => ({ id, name: label(k, id), n: count, ...(k === "person" ? who.get(id) : {}) }))
      .sort((a, b) => (k === "decade" ? Number(a.id) - Number(b.id) : b.n - a.n || a.name.localeCompare(b.name)));
  }
  const shownHits = hits.slice(0, MAX_EXPLORE);
  const photos = await withListFields(db, shownHits.map(({ row: { batch_id, batch_title, ...r } }) => r));

  let groups: { key: string | null; label: string; photo_ids: string[] }[] | undefined;
  if (group) {
    const g = new Map<string | null, string[]>();
    for (const p of shownHits) for (const v of p.keys[group as Kind].length ? p.keys[group as Kind] : [null]) g.set(v, [...(g.get(v) ?? []), p.row.id]);
    groups = [...g].map(([key, photo_ids]) => ({ key, label: key === null ? NONE[group] : label(group as Kind, key), photo_ids }))
      .sort((a, b) => (a.key === null ? 1 : b.key === null ? -1 : group === "decade" ? Number(a.key) - Number(b.key) : b.photo_ids.length - a.photo_ids.length || a.label.localeCompare(b.label)));
  }
  return c.json({ facets, photos, total: hits.length, groups });
});
