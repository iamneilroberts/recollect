// Priors validation. The daemon applies the same rules (docs/summaries/m1-plan.md "Priors JSON").

export type Priors = {
  people: { name: string; relation: string | null }[];
  /** place_id (M5): the place record the batch's place links to, set by the Worker */
  place: { name: string | null; city: string | null; state: string | null; country: string | null; place_id?: string | null } | null;
  date_earliest: string | null;
  date_latest: string | null;
  event: string | null;
  evidence: { people: string | null; place: string | null; dates: string | null; event: string | null };
};

const MAX_STR = 200;
const MAX_PEOPLE = 30;
const TOP = ["people", "place", "date_earliest", "date_latest", "event", "evidence"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const str = (v: unknown) => typeof v === "string" && v.length <= MAX_STR;
const strOrNull = (v: unknown) => v === null || v === undefined || str(v);

export function validDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Returns the normalized priors (all keys present) or an error message. */
export function validatePriors(v: unknown): { ok: true; value: Priors } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error });
  if (!isObj(v)) return bad("priors must be an object");
  if (!onlyKeys(v, TOP)) return bad("unknown key in priors");

  const peopleIn = v.people ?? [];
  if (!Array.isArray(peopleIn) || peopleIn.length > MAX_PEOPLE) return bad("people must be a list of at most 30");
  const people: Priors["people"] = [];
  for (const p of peopleIn) {
    if (!isObj(p) || !onlyKeys(p, ["name", "relation"]) || !str(p.name) || !(p.name as string).trim() || !strOrNull(p.relation))
      return bad("bad person");
    people.push({ name: p.name as string, relation: (p.relation as string | null | undefined) ?? null });
  }

  let place: Priors["place"] = null;
  if (v.place !== null && v.place !== undefined) {
    const p = v.place;
    if (!isObj(p) || !onlyKeys(p, ["name", "city", "state", "country", "place_id"]) || !["name", "city", "state", "country"].every((k) => strOrNull(p[k])) ||
        !(p.place_id === undefined || p.place_id === null || (typeof p.place_id === "string" && /^[0-9A-Z]{26}$/.test(p.place_id))))
      return bad("bad place");
    place = { name: (p.name as string) ?? null, city: (p.city as string) ?? null, state: (p.state as string) ?? null, country: (p.country as string) ?? null };
    if (p.place_id) place.place_id = p.place_id as string;
    // a record id with every part blanked out is a cleared place
    if (p.place_id && !["name", "city", "state", "country"].some((k) => typeof p[k] === "string" && (p[k] as string).trim())) place = null;
  }

  for (const k of ["date_earliest", "date_latest"]) {
    if (v[k] !== null && v[k] !== undefined && !validDate(v[k])) return bad(`${k} must be YYYY-MM-DD`);
  }
  const date_earliest = (v.date_earliest as string | null | undefined) ?? null;
  const date_latest = (v.date_latest as string | null | undefined) ?? null;
  if (date_earliest && date_latest && date_earliest > date_latest) return bad("date_earliest is after date_latest");

  if (!strOrNull(v.event)) return bad("bad event");

  const evIn = v.evidence ?? {};
  if (!isObj(evIn) || !onlyKeys(evIn, ["people", "place", "dates", "event"]) || !["people", "place", "dates", "event"].every((k) => strOrNull(evIn[k])))
    return bad("bad evidence");
  const evidence = {
    people: (evIn.people as string) ?? null,
    place: (evIn.place as string) ?? null,
    dates: (evIn.dates as string) ?? null,
    event: (evIn.event as string) ?? null,
  };

  return { ok: true, value: { people, place, date_earliest, date_latest, event: (v.event as string) ?? null, evidence } };
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
