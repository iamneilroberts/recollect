import { useEffect, useRef, useState } from "react";

export async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  if (method !== "GET") labelsP = null; // any change may add, rename or merge someone: ask for the labels again
  const r = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try {
      const j = await r.json();
      if (j && typeof j.error === "string") msg = j.error;
    } catch {}
    throw new Error(msg);
  }
  return (await r.json()) as T;
}

export type Rot = 0 | 90 | 180 | 270;
export type ImgInfo = { id: string; rotation: number; copies_v: number; sensitive?: boolean };

export type Priors = {
  people: { name: string; relation: string | null }[];
  place: { name?: string | null; city?: string | null; state?: string | null; country?: string | null } | null;
  date_earliest: string | null;
  date_latest: string | null;
  event: string | null;
  evidence?: unknown;
};

export type Batch = {
  id: string;
  title: string;
  context: string;
  physical_source: string | null;
  media?: string;
  priors: Priors | null;
  priors_status: "none" | "parsing" | "ready" | "edited" | "failed";
  active: boolean;
};

export type NoteInfo = { note?: string | null; note_status?: "parsing" | "parsed" | "failed" | null };
export type Assertion = { field: string; value: unknown; source: string; locked: boolean };

/** The photos of the list a photo was last opened from, in order, so the photo view can swipe through them. */
// Kept in sessionStorage so a reload (or a new app version) doesn't lose it.
export let photoList: string[] = (() => { try { return JSON.parse(sessionStorage.getItem("photoList") ?? "[]"); } catch { return []; } })();
export const setPhotoList = (ids: string[]) => {
  photoList = [...new Set(ids)];
  try { sessionStorage.setItem("photoList", JSON.stringify(photoList)); } catch { /* private mode: memory only */ }
};

export type BatchPhoto = ImgInfo & Counts & NoteInfo & ListMeta & { seq: number; back_of: string | null; width?: number; height?: number; back_suggest?: string | null; back_auto?: number };

export const imgUrl = (kind: "thumb" | "web", p: ImgInfo) => `/img/${kind}/${p.id}?v=${p.copies_v ?? 1}`;

/** Call fn now and every `ms` while `on` is true. */
export function usePoll(fn: () => void, ms: number, on: boolean) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => ref.current(), ms);
    return () => clearInterval(t);
  }, [ms, on]);
}

export function useHash() {
  const [h, setH] = useState(location.hash || "#/");
  useEffect(() => {
    const f = () => setH(location.hash || "#/");
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  return h;
}

/** GET /api/me, asked once per page load and shared by every useMe(). A failure is not kept, so the next getMe() asks
 * again. The error's message is the server's (e.g. "not_a_member", with `email` on the error). */
export type Me = { email: string; role: string; has_scanned?: boolean; masked?: boolean; show_tour?: boolean };
let meP: Promise<Me> | null = null, last: Me | null = null;
const subs = new Set<(m: Me) => void>();
async function fetchMe(): Promise<Me> {
  const r = await fetch("/api/me");
  const j = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(typeof j?.error === "string" ? j.error : `HTTP ${r.status}`), { email: j?.email });
  return j as Me;
}
export const getMe = () => (meP ??= fetchMe().then((m) => { last = m; subs.forEach((f) => f(m)); return m; }, (e) => { meP = null; throw e; }));
/** After a new batch, key or upload: ask again if this person didn't count as scanning yet, so the Batches tab and
 * Home's scan card appear without a reload. */
export const refreshMe = () => { if (!scans(last)) { meP = null; getMe().catch(() => {}); } };
/** #22: an admin can switch "Show admin tools" off on this device. useMe() then reports them as a member who never
 * scanned, so every admin and scanner gate hides its tools; `masked` says so (for the banner and the switch itself).
 * UI only: the server still checks every request. */
let adminTools = localStorage.getItem("adminTools") !== "off";
const mask = (m: Me | null): Me | null => (m && !adminTools && m.role === "admin" ? { ...m, role: "member", has_scanned: false, masked: true } : m);
export const setAdminTools = (on: boolean) => {
  adminTools = on;
  try { localStorage.setItem("adminTools", on ? "on" : "off"); } catch { /* private mode: this page load only */ }
  if (last) subs.forEach((f) => f(last!));
};
export function useMe() {
  const [m, setM] = useState<Me | null>(() => mask(last));
  useEffect(() => {
    const f = (x: Me) => setM(mask(x));
    subs.add(f);
    getMe().then(f).catch(() => {});
    return () => { subs.delete(f); };
  }, []);
  return m;
}
/** Who sees the scanning tools (the Batches tab, Home's scan card, station keys): admins, and anyone who has scanned or
 * uploaded before. The server decides who may actually scan; this only keeps the screens short for everyone else. */
export const scans = (m: Me | null) => !!m && (m.role === "admin" || !!m.has_scanned);

// ---- People and faces (M2) ----
export type Basis = { sample_face_id?: string; sample_year?: number | null; age_then?: number | null; similarity?: number };
export type Face = {
  id: string; x: number; y: number; w: number; h: number;
  status: "unknown" | "suggested" | "auto" | "confirmed" | "ignored";
  person_id: string | null; person_name: string | null; manual?: number;
  match_score: number | null; match_basis: Basis | string | null;
};
export type Counts = { faces_total?: number; identified_count?: number; unidentified_count?: number; ignored_count?: number; auto_count?: number };
export type PhotoDetail = ImgInfo & Counts & NoteInfo & { assertions: Assertion[]; width?: number; height?: number; year_lo: number | null; year_hi: number | null; faces: Face[]; starred?: boolean; privacy?: Privacy;
  // lane K (#4, #6): camera details of a digital photo; this photo's back if paired automatically; a front this scan may be the back of
  camera?: string | null; taken_at?: string | null; gps_lat?: number | null; gps_lon?: number | null;
  back?: { id: string; back_auto: number } | null; suggested_front?: (ImgInfo & { seq: number }) | null };
/** Everything FaceCrop needs: the photo (web copy + rotation) and the box in stored 0..1 coordinates. */
export type Crop = { photo_id: string; copies_v: number; rotation: number; x: number; y: number; w: number; h: number; sensitive?: boolean };
export type PersonRow = {
  id: string; display_name: string; relation_to_me: string | null; birth_year: number | null;
  confirmed_count: number; suggested_count: number; cover: Crop | null;
};
export type FaceTile = Crop & { face_id: string; year_lo: number | null; year_hi: number | null; match_score?: number; match_basis?: Basis | string | null };
export type PersonRecord = {
  id: string; display_name: string; full_name: string | null; nicknames: string[] | string | null; relation_to_me: string | null;
  birth_year: number | null; death_year: number | null; notes: string | null; cover_face_id?: string | null;
};
export type ReviewPhoto = ImgInfo & Counts & { sensitive?: boolean };

export function parseBasis(b: unknown): Basis | null {
  if (!b) return null;
  if (typeof b === "string") {
    try { return JSON.parse(b) as Basis; } catch { return null; }
  }
  return b as Basis;
}
/** "Looks like their 1994 photo (age 2)" */
export function basisText(b: unknown): string {
  const x = parseBasis(b);
  if (!x) return "";
  if (x.sample_year == null) return "Looks like one of their confirmed photos";
  const age = x.age_then == null ? "" : ` (age ${Math.round(x.age_then)})`;
  return `Looks like their ${x.sample_year} photo${age}`;
}
export function yearLabel(lo: number | null, hi: number | null): string {
  if (lo == null) return "Date unknown";
  return hi == null || hi === lo ? `${lo}` : `${lo}–${hi}`;
}
export function ageLabel(lo: number | null, hi: number | null, birth: number | null): string {
  if (lo == null || birth == null) return "";
  const a = Math.max(0, lo - birth), b = Math.max(0, (hi ?? lo) - birth);
  return a === b ? `age ${a}` : `age ${a}–${b}`;
}
export const counts = (p: Counts) => p.unidentified_count ?? 0;

type Named = { id: string; display_name: string; birth_year?: number | null; relation_to_me?: string | null };
/** #8: what to call each person (id -> label). Only a name two or more people share gets more: "Bea (b. 1990)", or the
 * relation when the birth year is unknown ("Ella (daughter)"), or nothing when neither is known. */
export function displayNames(people: Named[]): Map<string, string> {
  const key = (p: Named) => p.display_name.trim().toLowerCase();
  const uniq = [...new Map(people.map((p) => [p.id, p])).values()];
  const n = new Map<string, number>();
  for (const p of uniq) n.set(key(p), (n.get(key(p)) ?? 0) + 1);
  return new Map(uniq.map((p) => [p.id, (n.get(key(p)) ?? 0) < 2 ? p.display_name
    : p.birth_year ? `${p.display_name} (b. ${p.birth_year})` : p.relation_to_me ? `${p.display_name} (${p.relation_to_me})` : p.display_name]));
}
/** displayNames over everyone, so a label never depends on which people a screen happens to list. Cached until the
 *  next change (any non-GET api() call); `dep` asks again when it changes (e.g. a photo's faces). */
let labelsP: Promise<Map<string, string>> | null = null;
export function usePeopleLabels(dep?: unknown) {
  const [m, setM] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    (labelsP ??= api<PersonRow[]>("GET", "/api/people").then(displayNames, (e) => { labelsP = null; throw e; })).then((x) => live && setM(x)).catch(() => {});
    return () => { live = false; };
  }, [dep]);
  return m;
}

// ---- Enrichment (M3) ----
export type EnrichStatus = "queued" | "running" | "done" | "failed" | null;
/** What a grid tile shows under the thumbnail. */
export type ListMeta = { caption?: string | null; date_label?: string | null; enrich_status?: EnrichStatus; sensitive?: boolean };
export type Privacy = { hidden: boolean; hidden_by: string | null; hidden_at: number | null; can_hide: boolean; can_unhide: boolean; sensitive: boolean; sensitive_by: string | null; sensitive_at: number | null; can_clear_sensitive: boolean };
/** A fact read from a visitor's comment on a shared album (lane Q): who wrote it and on which link. */
export type Origin = { comment_id: string; visitor: string; share_id: string; share_title: string | null };
/** The value a photo shows for one field, and where it came from. */
export type Shown = { value: unknown; source: string; locked: boolean; assertion_id: string; confidence: number | null; evidence: string[] | null; ref_id?: string | null; origin?: Origin | null;
  /** the member who typed or accepted a locked value, for its "✓ Kat" chip (#5) */
  by?: string | null };
/** A re-run value held for confirmation. */
export type Pending = { assertion_id: string; field: string; value: unknown; evidence: string[] | null; current: { value: unknown; source: string } | null; origin?: Origin | null };
export type Change = Pending & { photo_id: string; confidence: number | null; photo: ImgInfo };
export type Enrich = { status: EnrichStatus; enriched_at: number | null; stale: boolean | number };

/** Queue photos to be checked again by the AI. Returns a line to show. */
export async function recheck(body: { photo_ids: string[] } | { batch_id: string } | { stale: true }): Promise<string> {
  try {
    const r = await api<{ queued: number }>("POST", "/api/enrich", body);
    return r.queued ? `${r.queued} photo${r.queued === 1 ? "" : "s"} will be checked again when the homelab has time.` : "Nothing to re-check.";
  } catch (e) {
    return `Could not start a re-check (${(e as Error).message})`;
  }
}

// ---- Albums and sharing (M4) ----
export type Egress = "allowed" | "pending" | "blocked";
export type Pref = "allow" | "ask" | "never";
export type AlbumRow = { id: string; title: string; kind: "batch" | "manual" | "memory"; intro?: string | null; batch_id: string | null; photo_count: number; cover: ImgInfo | null; updated_at: number };
export type AlbumPhoto = ImgInfo & ListMeta & { egress: Egress };
export type Share = {
  id: string; target_type: "album" | "photo"; target_id: string; title: string; allow_download: boolean | number;
  expires_at: number; revoked_at: number | null; created_by: string; created_at: number; view_count: number; last_viewed_at: number | null;
  visible: number; pending: number; blocked: number; allow_comments: boolean; visitor_comments: number;
};
/** A comment a visitor left on a share page, as members see it. */
export type VisitorComment = {
  id: string; share_id: string; share_title: string | null; photo_id: string | null; name: string; text: string;
  status: "stored" | "parsing" | "parsed" | "failed"; created_at: number; share_open: boolean; can_manage: boolean; can_parse: boolean;
  facts: { assertion_id: number; field: string; value: unknown; state: "waiting" | "confirmed" | "turned down" | "replaced" | "shown" }[];
  people: { name: string; relation: string | null; person_id: string | null; person_name: string | null }[];
};
export type Removal = { removal_id: string; removed: number; withdrawn: number; kept_confirmed: number };
export type EgressPerson = { person_id: string; name: string; pref: Pref; pref_is_default: boolean; override: "allow" | "deny" | null; decision: Pref | "deny"; can_edit: boolean };
export type PhotoEgress = { state: Egress; people: EgressPerson[] };
export type EgressRequest = { id: string; photo: ImgInfo; person: { id: string; name: string }; purpose: "share" | "download"; share_title: string | null; requested_by: string; from: string; created_at: number };
export const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
export const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });

// ---- Places, events and notes on records (M5) ----
/** A photo as lists give it: image, counts, caption and date label. */
export type Item = ImgInfo & Counts & ListMeta;
type RecordBase = { id: string; aliases: string[]; notes: string | null; status: "proposed" | "confirmed"; created_by: string; created_at: number; updated_at: number; photo_count: number };
export type Place = RecordBase & { name: string | null; address: string | null; city: string | null; state: string | null; country: string | null };
export type PlaceDetail = Place & { lat?: number | null; lon?: number | null; events: { id: string; name: string; date_earliest: string | null; date_latest: string | null }[]; photos: Item[] };
export type Event = RecordBase & {
  name: string; date_earliest: string | null; date_latest: string | null; place_id: string | null;
  place: { id: string; name: string | null; city: string | null; state: string | null } | null;
};
export type EventDetail = Event & { photos: Item[] };
/** One proposed change read from a note. `new:N` in a reference means proposal N of the same note. */
export type Proposal = { kind: "update" | "new_person" | "new_place" | "new_event" | "link"; evidence?: string | string[] | null } & Record<string, unknown>;
export type RecordType = "batch" | "person" | "place" | "event";
export type Note = {
  id: string; target_type: RecordType; target_id: string; text: string; status: "parsing" | "ready" | "failed" | "applied";
  proposals: Proposal[] | null; accepted: number[] | null; created_by: string; created_at: number; applied_by: string | null; applied_at: number | null;
};
export type NoteDetail = Note & { changed: { photo: Item; how: "linked" | "suggested" | "rechecked" }[]; rechecking: number };
/** "Grandma's house", or the town for a place without a name. */
export const placeName = (p: { name: string | null; city: string | null }) => p.name || p.city || "A place";
export const placeWhere = (p: { name: string | null; city: string | null; state: string | null }) => [p.name ? p.city : null, p.state].filter(Boolean).join(", ");

// ---- Overnight check and look-alike photos ----
export type Fix = {
  id: string; run_id: string; photo_id: string; field: string; old_value: unknown; new_value: unknown; confidence: number | null;
  evidence: string[]; created_at: number; reverted_at: number | null; photo: ImgInfo;
};
const FIELD_NAMES: Record<string, string> = {
  date_earliest: "Earliest date", date_latest: "Latest date", place: "Place", event: "Event", occasion: "Occasion", category: "Kind of photo",
  caption: "Caption", description: "Description", setting: "Setting", scene: "Scene", tags: "Tags", color_type: "Color",
};
export const fieldName = (f: string) => FIELD_NAMES[f] ?? f;
/** A field value as one short line: places join their parts, lists join with commas, nothing shows as (empty). */
export function showValue(v: unknown): string {
  if (v == null || v === "") return "(empty)";
  if (Array.isArray(v)) return v.map((x) => showValue(x)).join(", ") || "(empty)";
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return ["name", "city", "state", "country"].map((k) => o[k]).filter((x) => typeof x === "string" && x).join(", ") || "(empty)";
  }
  return String(v);
}
