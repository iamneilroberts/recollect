// Dev-only mock of the Worker API (vite serve with MOCK=1). Never imported by src/, so never in dist.
import type { Plugin } from "vite";

type P = { id: string; batch_id: string; seq: number; back_of: string | null; discarded: boolean; rotation: number; copies_v: number; w: number; h: number; sideways: boolean; ready_at: number; year: number | null; note?: string | null; note_status?: string | null; facts?: any[]; enrich_status?: string | null; enriched_at?: number | null; stale?: boolean; enrichAt?: number;
  back_suggest?: string | null; back_auto?: number; camera?: string | null; taken_at?: string | null; gps_lat?: number | null; gps_lon?: number | null }; // lane K
type As = { id: string; photo_id: string; field: string; value: any; source: string; locked: boolean; status: string; pending: boolean; confidence: number | null; evidence: string[]; at: number; ref?: string | null; vc?: string };
type Fc = { id: string; photo_id: string; x: number; y: number; w: number; h: number; ux: number; uy: number; uw: number; uh: number; status: string; person_id: string | null; match_score: number | null; match_basis: any; rejected: Set<string>; manual?: number; sugAt?: number; by?: string };
type Pe = { cover_face_id?: string | null; id: string; display_name: string; full_name: string | null; nicknames: string[]; relation_to_me: string | null; birth_year: number | null; death_year: number | null; notes: string | null; egress_pref?: string | null; steward_email?: string | null };
type Bt = { id: string; title: string; context: string; physical_source: string | null; media?: string; priors: any; priors_status: string; created_at: number; parseAt?: number };

export function mockApi(): Plugin {
  const b1priors = { people: [{ name: "Kat", relation: "wife" }], place: { name: "Grandma's house", city: "Thornton", state: "Arizona", country: "US" }, date_earliest: "1972-01-01", date_latest: "1975-12-31", event: "Christmas" };
  const batches: Bt[] = [
    { id: "unsorted", title: "Unsorted", context: "", physical_source: null, priors: null, priors_status: "none", created_at: 0 },
    { id: "b1", title: "Grandma's album", context: "Christmas at Grandma's house in Thornton, early 70s", physical_source: "blue album", priors: b1priors, priors_status: "ready", created_at: 1 },
  ];
  const photos: P[] = [];
  let active: string | null = null;
  let n = 0;
  const people: Pe[] = [];
  const faces: Fc[] = [];
  const stars = new Set<string>(); // #37: the dev user's starred photo ids
  // #7 restoration: one row per request; the mock "homelab" finishes a request 3 s after it was made
  type Rs = { id: string; photo_id: string; status: string; request: { fixes: string[]; base: string; adjust?: Record<string, number> }; at: number };
  const restorations: Rs[] = [];
  const keptOf = new Map<string, string>(); // photo id -> kept restoration id
  // "Adjust photo": each photo's edits, newest last; the mock "homelab" makes the edited copies 3 s after a save
  type Ed = { id: string; kind: "edit" | "revert"; params: any; base: string; reverts_to: string | null; by: string; created_at: number };
  const photoEdits = new Map<string, Ed[]>();
  let adjustByPeople = false; // the admin switch "Let people in a photo adjust it"
  const tours = new Map<string, { shown: number; done: boolean }>();
  const isBw = (id: string) => Number(id.slice(1)) % 3 === 0;
  let myPerson: string | null = null;
  let fn = 0;
  const addPhoto = (batch_id: string, w: number, h: number, sideways = false, rotation = 0, year: number | null = null) => {
    n++;
    photos.push({ id: `p${n}`, batch_id, seq: photos.filter((p) => p.batch_id === batch_id).length + 1, back_of: null, discarded: false, rotation, copies_v: 1, w, h, sideways, ready_at: Date.now() + n, year });
  };
  // A face given in the UPRIGHT picture (cx, cy = centre 0..1, size = fraction of the short side); the stored box follows the photo's rotation.
  const addFace = (pid: string, cx: number, cy: number, size: number, status = "unknown", person_id: string | null = null, basis: any = null) => {
    const p = photos.find((x) => x.id === pid)!;
    const s = size * Math.min(p.w, p.h);
    const uw = s / p.w, uh = s / p.h, ux = cx - uw / 2, uy = cy - uh / 2;
    let x = ux, y = uy, w = uw, h = uh;
    if (p.sideways && p.rotation === 90) { x = uy; w = uh; y = 1 - ux - uw; h = uw; }
    if (p.sideways && p.rotation === 270) { x = 1 - uy - uh; w = uh; y = ux; h = uw; }
    faces.push({ id: `f${++fn}`, photo_id: pid, x, y, w, h, ux, uy, uw, uh, status, person_id, match_score: status === "suggested" ? 0.5 + (fn % 5) * 0.03 : null, match_basis: basis, rejected: new Set() });
  };
  const basis = (year: number, age: number | null) => ({ sample_face_id: "f1", sample_year: year, age_then: age, similarity: 0.6 });
  people.push({ id: "kat", display_name: "Kat", full_name: "Kat Rollins", nicknames: ["Katty"], relation_to_me: "wife", birth_year: 1968, death_year: null, notes: "She grew up on Lake Morton" });
  people.push({ id: "sal", display_name: "Sal", full_name: null, nicknames: [], relation_to_me: "son", birth_year: 1992, death_year: null, notes: null, steward_email: "neil@example.com" });
  people.push({ id: "ruby", display_name: "Ruby", full_name: null, nicknames: [], relation_to_me: "grandmother", birth_year: 1931, death_year: null, notes: null, egress_pref: "never" });
  people.push({ id: "otto", display_name: "Otto", full_name: null, nicknames: [], relation_to_me: "self", birth_year: 1966, death_year: null, notes: null });
  people.push({ id: "nell", display_name: "Nell", full_name: null, nicknames: [], relation_to_me: "Daughter", birth_year: 1995, death_year: null, notes: null });
  addPhoto("unsorted", 800, 1100, false, 0, 1994); // portrait
  addPhoto("unsorted", 1100, 800, false, 0, 1996); // landscape
  addPhoto("unsorted", 800, 1100, true, 90, 1998); // stored sideways, rotation fixes it
  addPhoto("unsorted", 1100, 800, true, 270, 2003);
  addPhoto("b1", 800, 1100, false, 0, 1975);
  addPhoto("unsorted", 1100, 800, false, 0, 2015);
  // lane K (#4, #6): in Grandma's album, scan 3 looks like the back of scan 2 (asked on the batch page), scan 4's back
  // was paired automatically (undo on its photo page), and scan 6 is a digital photo with camera details
  addPhoto("b1", 800, 1100, false, 0, 1976); // p7
  addPhoto("b1", 800, 1100, false, 0, null); // p8: looks like p7's back
  addPhoto("b1", 800, 1100, false, 0, 1977); // p9
  addPhoto("b1", 800, 1100, false, 0, null); // p10: p9's back, paired automatically
  addPhoto("b1", 1100, 800, false, 0, 2009); // p11
  Object.assign(photos.find((p) => p.id === "p8")!, { back_suggest: "p7" });
  Object.assign(photos.find((p) => p.id === "p10")!, { back_of: "p9", back_auto: 1 });
  Object.assign(photos.find((p) => p.id === "p11")!, { camera: "Canon PowerShot A80", taken_at: "2009-07-04T14:03:11", gps_lat: 41.5, gps_lon: -73.26 });
  addFace("p1", 0.3, 0.3, 0.2, "confirmed", "kat");
  addFace("p1", 0.7, 0.5, 0.2);
  addFace("p2", 0.25, 0.5, 0.25, "suggested", "kat", basis(1975, 7));
  addFace("p2", 0.7, 0.45, 0.2, "suggested", "sal", basis(1994, 2));
  addFace("p3", 0.3, 0.25, 0.2, "confirmed", "sal");
  addFace("p3", 0.65, 0.5, 0.22, "suggested", "kat", basis(1994, 26));
  addFace("p3", 0.4, 0.8, 0.16);
  addFace("p4", 0.3, 0.45, 0.25);
  addFace("p4", 0.72, 0.5, 0.2, "suggested", "sal", basis(1998, 6));
  addFace("p5", 0.5, 0.35, 0.3, "confirmed", "kat");
  addFace("p5", 0.5, 0.78, 0.18, "confirmed", "ruby");
  faces[faces.length - 2].by = "kat@example.com"; // goals and credits: Kat named herself on p5
  addFace("p6", 0.35, 0.5, 0.2, "confirmed", "kat");
  addFace("p6", 0.7, 0.5, 0.2, "confirmed", "sal");
  // unknown-face groups (issue #9): face id -> group id, as the homelab would post them
  addFace("p2", 0.5, 0.18, 0.14); // f14
  addFace("p5", 0.2, 0.55, 0.15); // f15
  addFace("p6", 0.5, 0.85, 0.12); // f16
  // wall of faces (#/wall): more named people, in 1 to 6 photos each, and a third unknown group
  const fronts0 = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p9", "p11"];
  ([["ella", "Ella", 6], ["rollins", "Rollins", 5], ["june", "June", 4], ["otto2", "Otto", 3], ["bea", "Bea", 2], ["max", "Maximilian-Alexander", 2], ["ivy", "Ivy", 1], ["cal", "Cal", 1]] as const)
    .forEach(([id, name, k], i) => {
      people.push({ id, display_name: name, full_name: null, nicknames: [], relation_to_me: null, birth_year: id === "bea" ? 1990 : null, death_year: null, notes: null });
      for (let j = 0; j < k; j++) addFace(fronts0[(i * 2 + j) % fronts0.length], 0.15 + 0.08 * (i % 6), 0.12 + 0.12 * j, 0.1, "confirmed", id);
    });
  addFace("p7", 0.8, 0.2, 0.12);
  addFace("p9", 0.8, 0.8, 0.12);
  const wallGroup = faces.slice(-2).map((f) => f.id);
  // ---- family extras state ----
  type Pt = { id: string; name: string; species: string | null; birth_year: number | null; death_year: number | null; notes: string | null };
  const pets: Pt[] = [{ id: "pt1", name: "Rex", species: "dog", birth_year: 2004, death_year: 2016, notes: "Chased every car." }];
  const petTags: { photo: string; pet: string }[] = [{ photo: "p1", pet: "pt1" }];
  const petDismissed = new Set<string>(); // photos marked "Not a pet"
  const photoMedia = new Map<string, string>(); // what each photo's copies were made as (default print)
  const redoing = new Map<string, { media: string; at: number }>(); // copies being redone, done at `at`
  const petOut = (x: Pt) => {
    const ts = petTags.filter((t) => t.pet === x.id);
    const c = ts.length ? photos.find((p) => p.id === ts[0].photo)! : null;
    return { ...x, photo_count: ts.length, cover: c ? { id: c.id, copies_v: c.copies_v, rotation: c.rotation, sensitive: sens.has(c.id) } : null };
  };
  const links: { kind: "parent" | "spouse"; a: string; b: string; source: "user" | "gedcom" }[] = [{ kind: "parent", a: "kat", b: "sal", source: "user" }, { kind: "parent", a: "ruby", b: "kat", source: "gedcom" }, { kind: "parent", a: "otto", b: "sal", source: "user" }];
  // "Who are they to you?": the worker's anchor/said/suggest (family.ts), without its loop check
  const IMPLIED: Record<string, "parent" | "child" | "spouse"> = { daughter: "child", son: "child", child: "child", mother: "parent", father: "parent", mom: "parent", dad: "parent", wife: "spouse", husband: "spouse", spouse: "spouse" };
  const described = (id: string) => {
    const selves = people.filter((q) => q.relation_to_me?.trim().toLowerCase() === "self");
    if (selves.length !== 1) return { anchor: null, said: null, suggest: [] };
    const anchor = { id: selves[0].id, display_name: selves[0].display_name }, isAnchor = id === anchor.id;
    const said = people.filter((q) => q.relation_to_me?.trim() && q !== selves[0] && (isAnchor || q.id === id))
      .map((q) => ({ id: q.id, display_name: q.display_name, relation: q.relation_to_me!.trim() }))
      .sort((a, b) => a.relation.toLowerCase().localeCompare(b.relation.toLowerCase()) || a.display_name.localeCompare(b.display_name));
    const bare = (t: string) => t.replace(/\s*\([^)]*\)$/, "").trim().toLowerCase();
    const suggest = said.filter((q) => IMPLIED[bare(q.relation)] && !links.some((l) => (l.a === anchor.id && l.b === q.id) || (l.a === q.id && l.b === anchor.id))).map((q) => {
      const rel = IMPLIED[bare(q.relation)];
      return { relation: isAnchor ? rel : rel === "child" ? "parent" : rel === "parent" ? "child" : rel, other: isAnchor ? { id: q.id, display_name: q.display_name } : anchor, because: bare(q.relation) };
    });
    return { anchor, said: isAnchor ? { others: said } : said[0] ? { relation: said[0].relation } : null, suggest };
  };
  const familyOf = (id: string) => {
    const rel = (pid: string, source: "user" | "gedcom" | null) => { const x = people.find((q) => q.id === pid)!; return { id: x.id, display_name: x.display_name, birth_year: x.birth_year, death_year: x.death_year, source }; };
    const parentsOf = (x: string) => links.filter((l) => l.kind === "parent" && l.b === x);
    const childrenOf = (x: string) => links.filter((l) => l.kind === "parent" && l.a === x);
    const ps = parentsOf(id);
    const sib = new Map<string, any>();
    for (const l of ps) for (const c of childrenOf(l.a)) if (c.b !== id) sib.set(c.b, rel(c.b, null));
    return {
      parents: ps.map((l) => rel(l.a, l.source)),
      spouses: links.filter((l) => l.kind === "spouse" && (l.a === id || l.b === id)).map((l) => rel(l.a === id ? l.b : l.a, l.source)),
      children: childrenOf(id).map((l) => rel(l.b, l.source)),
      siblings: [...sib.values()],
      grandparents: ps.flatMap((l) => parentsOf(l.a)).map((l) => rel(l.a, null)),
      grandchildren: childrenOf(id).flatMap((l) => childrenOf(l.b)).map((l) => rel(l.b, null)),
      gedcom_fields: id === "kat" ? ["birth_year"] : [],
      ...described(id),
    };
  };
  type Cm = { id: string; photo: string; author: string; author_name: string | null; text: string; created_at: number; noted: boolean };
  const EMOJIS = ["❤️", "😂", "😮", "😢", "👍", "🙏"]; // as comments.ts
  let cn = 2;
  const comments: Cm[] = [
    { id: "c1", photo: "p1", author: "milo@example.com", author_name: "Milo", text: "I remember this couch! Grandma never let us eat on it.", created_at: Date.now() - 86400000 * 2, noted: false },
    { id: "c2", photo: "p1", author: "neil@example.com", author_name: "Neil", text: "Taken at Christmas, I think 1994.", created_at: Date.now() - 3600000, noted: true },
  ];
  const reactions: { photo: string; emoji: string; who: string; name: string }[] = [
    { photo: "p1", emoji: "❤️", who: "milo@example.com", name: "Milo" }, { photo: "p1", emoji: "❤️", who: "neil@example.com", name: "Neil" }, { photo: "p1", emoji: "😂", who: "milo@example.com", name: "Milo" },
  ];
  const faceGroup = new Map<string, string>([["f2", "ga"], ["f8", "ga"], ["f14", "ga"], ["f16", "ga"], ["f7", "gb"], ["f15", "gb"], ...wallGroup.map((f) => [f, "gc"] as [string, string])]);
  // ---- M5 records (declared early: shown values read through them) ----
  type Rec = { id: string; name: string | null; aliases: string[]; notes: string | null; status: string; created_by: string; created_at: number; updated_at: number };
  type Pl = Rec & { address: string | null; city: string | null; state: string | null; country: string | null; lat?: number | null; lon?: number | null };
  type Ev = Rec & { name: string; date_earliest: string | null; date_latest: string | null; place_id: string | null };
  const places: Pl[] = [];
  const events: Ev[] = [];
  let recN = 0;
  const norm = (x: unknown) => (typeof x === "string" ? x.trim().toLowerCase() : "");
  const names = (r: Rec) => [r.name, ...r.aliases].map(norm).filter(Boolean);
  /** The place record for a value (name or alias match, cities agree; a nameless value matches a nameless record of its town), else a new one. */
  const linkPlace = (v: any, status: string): string | null => {
    if (!v || (!norm(v.name) && !norm(v.city))) return null;
    const n = norm(v.name), c = norm(v.city);
    const hit = places.find((r) => (n ? names(r).includes(n) && (!c || !norm(r.city) || norm(r.city) === c) : !norm(r.name) && norm(r.city) === c));
    if (hit) { if (status === "confirmed") hit.status = "confirmed"; return hit.id; }
    const t = Date.now();
    const r: Pl = { id: `pl${++recN}`, name: v.name ?? null, aliases: [], address: null, city: v.city ?? null, state: v.state ?? null, country: v.country ?? null, notes: null, status, created_by: status === "proposed" ? "claude" : "neil@example.com", created_at: t, updated_at: t };
    places.push(r);
    return r.id;
  };
  const linkEvent = (v: any, status: string, extra: Partial<Ev> = {}): string | null => {
    if (!norm(v)) return null;
    const hit = events.find((r) => names(r).includes(norm(v)));
    if (hit) { if (status === "confirmed") hit.status = "confirmed"; return hit.id; }
    const t = Date.now();
    const r: Ev = { id: `ev${++recN}`, name: String(v).trim(), aliases: [], date_earliest: null, date_latest: null, place_id: null, notes: null, status, created_by: status === "proposed" ? "claude" : "neil@example.com", created_at: t, updated_at: t, ...extra };
    events.push(r);
    return r.id;
  };
  // ---- M3 enrichment: assertions, shown values, pending changes ----
  const asr: As[] = [];
  let an = 0;
  const RANK = ["user", "batch_context", "rule", "face_match", "claude", "jev"];
  const FIELDS = ["category", "caption", "description", "date_earliest", "date_latest", "date_precision", "place", "setting", "scene", "occasion", "event", "tags", "visible_text", "back_text", "color_type", "has_date_stamp", "open_questions"];
  const FREE = ["caption", "description", "tags", "visible_text", "back_text", "scene", "open_questions"];
  const put = (photo_id: string, field: string, value: any, source = "claude", o: Partial<As> = {}) => {
    const a: As = { id: `a${++an}`, photo_id, field, value, source, locked: false, status: source === "user" ? "accepted" : "proposed", pending: false, confidence: source === "claude" ? 0.6 + (an % 4) * 0.1 : null, evidence: [], at: Date.now() + an, ...o };
    asr.push(a);
    return a;
  };
  // photo notes and typed captions still live in p.facts (source user); they compete like any other assertion
  const live = (p: P, field: string): As[] => [
    ...asr.filter((a) => a.photo_id === p.id && a.field === field && !a.pending && a.status !== "rejected" && a.status !== "superseded"),
    ...(p.facts ?? []).filter((f: any) => f.field === field).map((f: any, i: number): As => ({ id: `fact-${p.id}-${field}-${i}`, photo_id: p.id, field, value: f.value, source: f.source, locked: !!f.locked, status: "accepted", pending: false, confidence: null, evidence: [], at: 0 })),
  ];
  const best = (p: P, field: string) =>
    live(p, field).sort((a, b) => Number(b.locked) - Number(a.locked) || RANK.indexOf(a.source) - RANK.indexOf(b.source) || (b.confidence ?? 0) - (a.confidence ?? 0) || b.at - a.at)[0];
  // M5: a place or event value linked to a record (a.ref) shows the record's current value
  const valueOf = (a: As) => {
    if (a.ref && a.field === "place") { const r = places.find((x) => x.id === a.ref); if (r) return { name: r.name, city: r.city, state: r.state, country: r.country, address: r.address, place_id: r.id }; }
    if (a.ref && a.field === "event") { const r = events.find((x) => x.id === a.ref); if (r) return r.name; }
    return a.value;
  };
  const shownOf = (p: P) => {
    const o: Record<string, any> = {};
    for (const f of FIELDS) { const a = best(p, f); if (a) o[f] = { value: valueOf(a), source: a.source, locked: a.locked, assertion_id: a.id, confidence: a.confidence, evidence: a.evidence, ref_id: a.ref ?? null, origin: originOf(a), by: a.locked ? "Kat" : null }; } // by: who confirmed it (#5); the mock keeps no author
    return o;
  };
  const cur = (p: P, field: string) => { const a = best(p, field); return a ? { value: valueOf(a), source: a.source } : null; };
  const pendingOf = (p: P) => asr.filter((a) => a.photo_id === p.id && a.pending).map((a) => ({ assertion_id: a.id, field: a.field, value: a.value, evidence: a.evidence, current: cur(p, a.field), origin: originOf(a) }));
  // lane Q: a fact read from a visitor's comment on a shared link (declared below, read at request time)
  const originOf = (a: As) => {
    const c = a.vc ? vcom.find((x) => x.id === a.vc) : null;
    const s = c && shares.find((x) => x.id === c.share_id);
    return c && s ? { comment_id: c.id, visitor: c.name, share_id: s.id, share_title: shareTitle(s) } : null;
  };
  const dateLabel = (p: P) => {
    const lo = best(p, "date_earliest")?.value?.slice(0, 4), hi = best(p, "date_latest")?.value?.slice(0, 4);
    return lo && hi ? (lo === hi ? lo : `${lo}–${hi}`) : lo ?? hi ?? null;
  };
  /** A Claude value, applied with the contract's rules (locked: skip; differs from a shown value: held as pending). */
  const applyAI = (p: P, field: string, value: any, evidence: string[] = []) => {
    const all = live(p, field);
    if (all.some((a) => a.locked)) return;
    const shownA = best(p, field);
    let pending = false;
    if (shownA && JSON.stringify(shownA.value) !== JSON.stringify(value)) {
      const lo = best(p, "date_earliest")?.value, hi = best(p, "date_latest")?.value;
      const inside = (field === "date_earliest" || field === "date_latest") && lo && hi && value >= lo && value <= hi;
      const agrees = field === "place" && Object.entries(value).every(([k, v]) => v == null || shownA.value?.[k] == null || shownA.value[k] === v);
      pending = !(FREE.includes(field) && shownA.source === "claude" && !shownA.locked) && !inside && !agrees;
    }
    // older AI values go; the shown one stays while the new value waits for a yes
    for (const a of asr.filter((x) => x.photo_id === p.id && x.field === field && x.source === "claude" && !x.locked && x.status !== "rejected" && (x.pending || !pending))) a.status = "superseded";
    put(p.id, field, value, "claude", { pending, evidence });
  };
  const runAI = (p: P, recheck: boolean) => {
    const y = (p.year ?? 1990) + (recheck ? -1 : 0), y2 = (p.year ?? 1990) + (recheck ? 1 : 0);
    applyAI(p, "category", "candid people", ["Two or more people, not posed"]);
    applyAI(p, "caption", recheck ? `People together at home, about ${p.year ?? 1990}` : `A family moment, ${p.year ?? 1990}`);
    applyAI(p, "description", "Indoors with warm light. Two people sit on a patterned couch; a lamp and framed pictures are behind them.");
    applyAI(p, "date_earliest", `${y}-01-01`, ["Print border and color cast fit the era"]);
    applyAI(p, "date_latest", `${y2}-12-31`, ["Print border and color cast fit the era"]);
    applyAI(p, "setting", "indoor");
    applyAI(p, "tags", ["couch", "lamp", "family"]);
    p.enrich_status = "done"; p.enriched_at = Date.now(); p.stale = false; p.enrichAt = undefined;
  };
  const queue = (p: P, delay: number) => { p.enrich_status = "queued"; p.enrichAt = Date.now() + delay; };
  {
    const [p1, p2, p3, p4, p5, p6] = photos;
    for (const p of [p1, p2, p3, p4]) runAI(p, false);
    const cat = asr.find((a) => a.photo_id === "p1" && a.field === "category")!;
    cat.locked = true; cat.status = "accepted"; // an accepted AI value
    applyAI(p1, "place", { name: null, city: "Monroe", state: "Arizona", country: "US" }, ["Lilac bushes typical of New England"]);
    applyAI(p1, "open_questions", ["Who is the child on the right?", "Is this the Monroe house or Grandma's?"]);
    applyAI(p1, "visible_text", "HAPPY BIRTHDAY");
    put("p2", "event", "Sal's 2nd birthday", "user", { locked: true }); // a value you typed
    applyAI(p2, "occasion", "birthday", ["A cake with two candles"]);
    applyAI(p3, "place", { name: null, city: "Thornton", state: "Arizona", country: "US" }, ["Same porch as the batch's other photos"]);
    applyAI(p4, "place", { name: "Grandma's house", city: "Thornton", state: "Arizona", country: "US" }, ["Same wallpaper as the batch's Christmas photos"]);
    // a re-run that disagrees: held as pending changes
    applyAI(p2, "date_earliest", "1994-06-01", ["Sal looks about 2 (born 1992)", "Birthday cake with 2 candles"]);
    applyAI(p2, "date_latest", "1994-06-30", ["Sal looks about 2 (born 1992)"]);
    applyAI(p3, "place", { name: "Brightwater Gardens", city: "Monroe", state: "Arizona", country: "US" }, ["The sign behind them reads BRIGHTWATER"]);
    p4.stale = true; // new info since it was checked
    put("p5", "place", b1priors.place, "batch_context", { confidence: 0.9 });
    applyAI(p5, "tags", ["dog", "yard"]); // so the pet suggestion shows on p5
    put("p5", "date_earliest", b1priors.date_earliest, "batch_context");
    put("p5", "date_latest", b1priors.date_latest, "batch_context");
    p5.enrich_status = null;
    queue(p6, 12000);
    // M5 backfill: every place and event value links to a record
    put("p5", "event", "Christmas 1974", "batch_context");
    // issue #1 step 4: a place, an event and tags for the search suggestions to find ("lak")
    for (const id of ["p7", "p9", "p11"]) put(id, "place", { name: "Lake Morton", city: "Thornton", state: "Arizona", country: "US" }, "user", { locked: true });
    for (const id of ["p7", "p9"]) put(id, "event", "Lake Morton picnic", "user", { locked: true });
    for (const [id, from] of [["p2", 1], ["p3", 16]] as const) put(id, "tags", Array.from({ length: 15 }, (_, i) => `tag${from + i}`), "user"); // 30 tags across two photos (a photo keeps at most 20), so the "+ N more" cap shows
    for (const id of ["p1", "p6", "p7", "p9", "p11"]) put(id, "tags", id === "p1" ? ["Lakeside"] : ["lake", "dock"], "user"); // p6 is hidden: never counted
    for (const a of asr) {
      const status = a.source === "claude" ? "proposed" : "confirmed";
      if (a.field === "place") a.ref = linkPlace(a.value, status);
      if (a.field === "event") a.ref = linkEvent(a.value, status);
    }
    const gma = places.find((x) => x.name === "Grandma's house")!;
    b1priors.place = { ...b1priors.place, place_id: gma.id } as any;
    Object.assign(events.find((x) => x.name === "Christmas 1974")!, { date_earliest: "1974-12-25", date_latest: "1974-12-25", place_id: gma.id });
    Object.assign(events.find((x) => x.name === "Sal's 2nd birthday")!, { date_earliest: "1994-06-01", date_latest: "1994-06-30" });
    Object.assign(events.find((x) => x.name === "Lake Morton picnic")!, { date_earliest: "1971-07-04", date_latest: "1971-07-04" });
  }
  const counts = (p: P) => {
    const fs = faces.filter((f) => f.photo_id === p.id);
    return { faces_total: fs.length, identified_count: fs.filter((f) => f.status === "confirmed").length, unidentified_count: fs.filter((f) => f.status === "unknown" || f.status === "suggested").length, ignored_count: fs.filter((f) => f.status === "ignored").length };
  };
  const pname = (id: string | null) => people.find((x) => x.id === id)?.display_name ?? null;
  let autoLevel: number | null = null;
  const fview = (f: Fc) => ({ id: f.id, x: f.x, y: f.y, w: f.w, h: f.h, status: f.status, person_id: f.person_id, person_name: pname(f.person_id), match_score: f.match_score, match_basis: f.match_basis, manual: f.manual ?? 0 });
  const mid = (p: P) => p.year ?? 9999;
  const tile = (f: Fc) => { const p = photos.find((x) => x.id === f.photo_id)!; return { face_id: f.id, photo_id: p.id, copies_v: p.copies_v, rotation: p.rotation, x: f.x, y: f.y, w: f.w, h: f.h, year_lo: p.year, year_hi: p.year, match_score: f.match_score ?? undefined, match_basis: f.match_basis }; };
  const prow = (x: Pe) => {
    const c = faces.filter((f) => f.person_id === x.id && f.status === "confirmed");
    const t = c.length ? tile(c.find((f) => f.id === x.cover_face_id) ?? c[0]) : null;
    return { id: x.id, display_name: x.display_name, relation_to_me: x.relation_to_me, birth_year: x.birth_year, confirmed_count: new Set(c.map((f) => f.photo_id)).size, suggested_count: faces.filter((f) => f.person_id === x.id && f.status === "suggested").length, cover: t && { photo_id: t.photo_id, copies_v: t.copies_v, rotation: t.rotation, x: t.x, y: t.y, w: t.w, h: t.h } };
  };

  // ---- M4: albums, shares, egress (the contract in docs/summaries/m4-plan.md section 8) ----
  const ME = "neil@example.com";
  const accounts: Record<string, string> = { sal: "milo@example.com" }; // people with a users row (plus myPerson -> ME)
  const linked = (pid: string) => pid === myPerson || !!accounts[pid];
  const prefOf = (pe: Pe) => (pe.egress_pref ?? (linked(pe.id) ? "ask" : "allow")) as string;
  const overrides = new Map<string, string>(); // `${photo}|${person}` -> allow | deny
  type Rq = { id: string; photo_id: string; person_id: string; share_id: string | null; purpose: string; status: string; created_at: number; requested_by: string };
  const requests: Rq[] = [];
  const tagged = (pid: string) => [...new Set(faces.filter((f) => f.photo_id === pid && f.person_id && ["confirmed", "suggested", "auto"].includes(f.status)).map((f) => f.person_id!))];
  const egress = (pid: string, ask?: { share_id: string | null; purpose: string; by: string }) => {
    let state = "allowed";
    for (const id of tagged(pid)) {
      const pe = people.find((x) => x.id === id)!;
      const d = overrides.get(`${pid}|${id}`) ?? prefOf(pe);
      if (d === "never" || d === "deny") state = "blocked";
      else if (d === "ask") {
        if (state !== "blocked") state = "pending";
        if (ask && !requests.some((q) => q.photo_id === pid && q.person_id === id && q.status === "pending"))
          requests.push({ id: `rq${requests.length + 1}`, photo_id: pid, person_id: id, share_id: ask.share_id, purpose: ask.purpose, status: "pending", created_at: Date.now(), requested_by: ask.by });
      }
    }
    return state;
  };
  const openRequests = () => requests.filter((q) => q.status === "pending" && !overrides.has(`${q.photo_id}|${q.person_id}`) && prefOf(people.find((x) => x.id === q.person_id)!) === "ask");
  const egressView = (pid: string) => ({
    state: egress(pid),
    people: tagged(pid).map((id) => {
      const pe = people.find((x) => x.id === id)!;
      const o = overrides.get(`${pid}|${id}`) ?? null;
      return { person_id: id, name: pe.display_name, pref: prefOf(pe), pref_is_default: pe.egress_pref == null, override: o, decision: o ?? prefOf(pe), can_edit: true };
    }),
  });
  type Al = { id: string; title: string; photo_ids: string[]; created_at: number; updated_at: number; kind?: string; intro?: string };
  const albums: Al[] = [{ id: "mem1", title: "Christmas at Grandma's house", kind: "memory", intro: "The family wrote about Christmas at Grandma's house in the 1970s. These photos go with those stories.", photo_ids: ["p1", "p2", "p3"], created_at: Date.now() - 86400000, updated_at: Date.now() - 86400000 }];
  let alN = 0;
  // ---- privacy: hidden and sensitive photos; users; email notifications ----
  const hid = new Map<string, { by: string; at: number }>([["p6", { by: ME, at: Date.now() - 86400000 }]]);
  const sens = new Map<string, { by: string; at: number }>([["p4", { by: "milo@example.com", at: Date.now() - 3600000 }]]);
  const users: { email: string; role: string; person_id: string | null; created_at: number }[] = [
    { email: ME, role: "admin", person_id: null, created_at: Date.now() - 9e8 },
    { email: "milo@example.com", role: "member", person_id: "sal", created_at: Date.now() - 5e8 },
  ];
  // requests to join (lane join): two waiting for the admin card; the outsider's own request starts empty
  const OUTSIDER = "bea@example.com";
  const inviteCodes: Record<string, string> = { DemoInvite123: "milo@example.com", MyInvite1234: ME };
  type Jr = { email: string; name: string; relation: string; detail: string | null; message: string | null; invited_by: string | null; status: string; created_at: number };
  const joinReqs: Jr[] = [
    { email: "otto.r@example.com", name: "Otto", relation: "Cousin", detail: "Kat's cousin from Ohio", message: "I have a box of slides from the lake house!", invited_by: "milo@example.com", status: "pending", created_at: Date.now() - 2 * 864e5 },
    { email: "nell.b@example.com", name: "Nell", relation: "Friend", detail: null, message: null, invited_by: null, status: "pending", created_at: Date.now() - 3600e3 },
  ];
  let myJoin: Omit<Jr, "email" | "invited_by"> | null = null;
  const notify = { share_request: false, question: false, family_week: false,
    activity_reaction: true, activity_comment: true, activity_edit: true, activity_face_confirmed: true, activity_mention: true,
    email_reaction: false, email_comment: false, email_edit: false, email_new_photo_of_me: false, email_join_request: true, email_mention: false,
    push_reaction: true, push_comment: true, push_edit: false, push_new_photo_of_me: true, push_mention: true };
  const privacyOf = (id: string) => {
    const h = hid.get(id), s = sens.get(id);
    return { hidden: !!h, hidden_by: h?.by ?? null, hidden_at: h?.at ?? null, can_hide: !h, can_unhide: !!h, sensitive: !!s, sensitive_by: s?.by ?? null, sensitive_at: s?.at ?? null, can_clear_sensitive: !!s };
  };
  // #39 overnight check, #12 look-alike photos
  type Fx = { id: string; run_id: string; photo_id: string; field: string; old_value: unknown; new_value: unknown; confidence: number | null; evidence: string[]; created_at: number; reverted_at: number | null };
  const t0 = new Date("2026-12-23T01:00:00").getTime();
  const fixes: Fx[] = [
    { id: "x1", run_id: "2026-12-23", photo_id: "p1", field: "place", old_value: null, new_value: { name: "Grandma's house", city: "Thornton", state: "Arizona", country: null }, confidence: 0.82, evidence: ["Same house in the batch notes"], created_at: t0, reverted_at: null },
    { id: "x2", run_id: "2026-12-23", photo_id: "p1", field: "date_earliest", old_value: "1970-01-01", new_value: "1974-01-01", confidence: 0.7, evidence: ["Tree and car match 1974"], created_at: t0, reverted_at: null },
    { id: "x3", run_id: "2026-12-23", photo_id: "p1", field: "date_latest", old_value: "1979-12-31", new_value: "1974-12-31", confidence: 0.7, evidence: ["Tree and car match 1974"], created_at: t0, reverted_at: null },
    { id: "x4", run_id: "2026-12-23", photo_id: "p2", field: "event", old_value: null, new_value: "Christmas", confidence: 0.9, evidence: ["Decorated tree in the photo"], created_at: t0, reverted_at: null },
    { id: "x5", run_id: "2026-12-22", photo_id: "p3", field: "occasion", old_value: null, new_value: "Birthday", confidence: 0.6, evidence: [], created_at: t0 - 86400000, reverted_at: null },
  ];
  const runs = () => ["2026-12-23", "2026-12-22"].map((id) => {
    const fs = fixes.filter((x) => x.run_id === id);
    return { id, started_at: id === "2026-12-23" ? t0 : t0 - 86400000, checked: id === "2026-12-23" ? 40 : 25, fixes: fs.filter((x) => !x.reverted_at).length, reverted: fs.filter((x) => x.reverted_at).length, to_check: id === "2026-12-23" ? 2 : 0 };
  });
  const fixOut = (x: Fx) => ({ ...x, photo: { id: x.photo_id, copies_v: 1, rotation: photos.find((p) => p.id === x.photo_id)?.rotation ?? 0 } });
  type Sc = { photo_id: string; from_id: string; field: string; value: unknown; label: string; current: string | null; score: number };
  const scenes: Sc[] = [
    { photo_id: "p4", from_id: "p1", field: "place", value: { name: "Grandma's house", city: "Thornton", state: "Arizona" }, label: "Grandma's house", current: null, score: 0.91 },
    { photo_id: "p5", from_id: "p2", field: "event", value: "Christmas", label: "Christmas", current: "Holiday", score: 0.84 },
  ];
  const fronts = () => photos.filter((p) => !p.discarded && !p.back_of && !hid.has(p.id));
  // #19: the one "faces to name" count (worker FACES_TO_NAME): fronts that aren't hidden (sensitive ones count)
  const toNameFronts = fronts;
  const facesToName = () => toNameFronts().reduce((t, p) => t + counts(p).unidentified_count, 0);
  // ---- family goals and credits (mock: a face or a person's value with no `by` was the dev user's) ----
  const memberName = (email: string) => { const u = users.find((x) => x.email === email); return (u?.person_id && pname(u.person_id)) || email.split("@")[0]; };
  const creditsOf = (p: P) => {
    const by = new Map<string, string[]>();
    const add = (email: string, did: string) => { const d = by.get(email) ?? by.set(email, []).get(email)!; if (!d.includes(did)) d.push(did); };
    for (const f of faces) if (f.photo_id === p.id && f.status === "confirmed") add(f.by ?? ME, "faces");
    for (const [field, did] of [["date_earliest", "date"], ["date_latest", "date"], ["place", "place"]]) { const a = best(p, field); if (a?.source === "user" || a?.locked) add(ME, did); } // locked AI value: the dev user accepted it
    return [...by].map(([email, did]) => ({ name: memberName(email), did }));
  };
  type Goal = { id: string; batch_id: string; kind: "faces" | "dates" | "places"; created_by: string; created_at: number; done_at: number | null };
  const goals: Goal[] = [{ id: "g1", batch_id: "b1", kind: "faces", created_by: "kat@example.com", created_at: Date.now() - 2 * 86_400_000, done_at: null }];
  const goalOut = (g: Goal) => {
    const b = batches.find((x) => x.id === g.batch_id)!, ps = fronts().filter((p) => p.batch_id === g.batch_id);
    const fs = faces.filter((f) => ps.some((p) => p.id === f.photo_id) && f.status !== "ignored");
    const [done, total] = g.kind === "faces" ? [fs.filter((f) => f.status === "confirmed").length, fs.length]
      : [ps.filter((p) => best(p, g.kind === "dates" ? "date_earliest" : "place") || (g.kind === "dates" && best(p, "date_latest"))).length, ps.length];
    if (g.done_at === null && total > 0 && done >= total) g.done_at = Date.now();
    const thanks = g.done_at === null ? null : [...new Set(g.kind === "faces" ? fs.filter((f) => f.status === "confirmed").map((f) => memberName(f.by ?? ME)) : [memberName(ME)])];
    const title = g.kind === "faces" ? `Name everyone in ${b.title}` : g.kind === "dates" ? `Date every photo in ${b.title}` : `Add a place to every photo in ${b.title}`;
    return { id: g.id, batch_id: g.batch_id, batch_title: b.title, kind: g.kind, title, done, total, auto: g.kind === "faces" ? fs.filter((f) => f.status === "auto").length : 0, done_at: g.done_at, created_at: g.created_at, created_by: memberName(g.created_by), can_remove: true, thanks };
  };
  // issue #1 step 5: same print scanned twice? Fixed pairs of existing photos (the Worker works them out from hashes);
  // "keep" hides the other scan, "both" and "different" just drop the pair. Names and dates are not copied in the mock.
  type Dp = { a: string; b: string; titles: [string, string]; scanned: [string, string]; sharper: "a" | "b" | null; reasons: string[] };
  const dupPairs: Dp[] = [
    { a: "p12", b: "p13", titles: ["Lake Morton, box 2", "Monroe drawer"], scanned: ["2026-03-03", "2026-11-19"], sharper: "b", reasons: ["the pictures match closely", "same faces (Milo, Sal)", "both dated 1971"] },
    { a: "p3", b: "p5", titles: ["Lake Morton, box 2", "Lake Morton, box 2"], scanned: ["2026-03-03", "2026-03-03"], sharper: null, reasons: ["the pictures match exactly"] },
    { a: "p4", b: "p11", titles: ["Monroe drawer", "Lake Morton, box 2"], scanned: ["2026-11-19", "2026-03-04"], sharper: "a", reasons: ["the pictures match closely", "same faces (Sal)"] },
    { a: "p1", b: "p2", titles: ["Monroe drawer", "Monroe drawer"], scanned: ["2026-11-19", "2026-11-20"], sharper: "b", reasons: ["the pictures match closely"] },
    { a: "p14", b: "p15", titles: ["Lake Morton, box 2", "Monroe drawer"], scanned: ["2026-03-05", "2026-11-21"], sharper: "a", reasons: ["the pictures match closely", "both dated 1971"] },
  ];
  const livePairs = () => dupPairs.filter((d) => !hid.has(d.a) && !hid.has(d.b));
  const dupOut = (d: Dp) => {
    const side = (id: string, i: 0 | 1) => { const p = photos.find((x) => x.id === id)!; return { ...img(p), batch_id: p.batch_id, batch_title: d.titles[i], scanned_at: new Date(`${d.scanned[i]}T12:00`).getTime(), ready_at: p.ready_at, media: "print", date_label: d.reasons.includes("both dated 1971") ? "1971" : dateLabel(p), caption: null, sensitive: sens.has(id) }; };
    const sharper = d.sharper ? d[d.sharper] : null;
    return { a: side(d.a, 0), b: side(d.b, 1), distance: d.reasons[0].includes("exactly") ? 0 : 3, sharper, keep: sharper ?? d.a, reasons: d.reasons };
  };
  const albumPhotos = (id: string): P[] | null => {
    if (id.startsWith("batch:")) return batches.some((b) => b.id === id.slice(6)) ? fronts().filter((p) => p.batch_id === id.slice(6)).sort((a, b) => a.seq - b.seq) : null;
    if (id.startsWith("gallery:")) { const g = galleries.find((x) => x.id === id.slice(8)); return g ? galleryIds(g).map((pid) => photos.find((p) => p.id === pid)!) : null; }
    const a = albums.find((x) => x.id === id);
    return a ? a.photo_ids.map((pid) => photos.find((p) => p.id === pid)!).filter((p) => p && !p.discarded) : null;
  };
  const albumHead = (id: string) => {
    if (id.startsWith("batch:")) { const b = batches.find((x) => x.id === id.slice(6))!; return { id, title: b.title, kind: "batch", batch_id: b.id }; }
    if (id.startsWith("gallery:")) return { id, title: galleries.find((x) => x.id === id.slice(8))!.title, kind: "gallery", batch_id: null };
    const a = albums.find((x) => x.id === id)!;
    return { id, title: a.title, kind: a.kind ?? "manual", batch_id: null, ...(a.kind === "memory" ? { intro: a.intro ?? null } : {}) };
  };
  const img = (p: P) => ({ id: p.id, copies_v: p.copies_v, rotation: p.rotation });
  type Sh = { id: string; target_type: string; target_id: string; allow_download: boolean; expires_at: number; revoked_at: number | null; created_by: string; created_at: number; view_count: number; last_viewed_at: number | null; allow_comments: boolean };
  const shares: Sh[] = [];
  const shareTitle = (s: Sh) => (s.target_type === "album" ? (albumPhotos(s.target_id) ? albumHead(s.target_id).title : "(gone)") : (best(photos.find((p) => p.id === s.target_id)!, "caption")?.value ?? "A photo"));
  const shareView = (s: Sh) => {
    const ps = s.target_type === "album" ? albumPhotos(s.target_id) ?? [] : photos.filter((p) => p.id === s.target_id);
    const st = ps.map((p) => egress(p.id));
    return { ...s, title: shareTitle(s), visible: st.filter((x) => x === "allowed").length, pending: st.filter((x) => x === "pending").length, blocked: st.filter((x) => x === "blocked").length, visitor_comments: vcom.filter((c) => c.share_id === s.id && !c.removed).length };
  };
  // a request waiting since earlier (Milo shared a link with his photo in it)
  egress("p6", { share_id: null, purpose: "share", by: "milo@example.com" });
  egress("p3", { share_id: null, purpose: "download", by: "kat@example.com" });

  // ---- lane Q: visitors' comments on a shared link, and the facts read from them ----
  type Vc = { id: string; share_id: string; photo_id: string | null; name: string; text: string; status: string; created_at: number; removed: string | null; removed_by?: string; people: { name: string; relation: string | null; person_id: string | null; person_name: string | null }[] };
  const vcom: Vc[] = [];
  const withdrawn = new Map<string, { removal: string; prev: Pick<As, "status" | "pending" | "locked"> }>(); // assertion id -> what Undo puts back
  shares.push({ id: "sh0", target_type: "album", target_id: "mem1", allow_download: false, expires_at: Date.now() + 20 * 86400000, revoked_at: null, created_by: ME, created_at: Date.now() - 5 * 86400000, view_count: 7, last_viewed_at: Date.now() - 7200000, allow_comments: true });
  vcom.push(
    { id: "vc1", share_id: "sh0", photo_id: "p1", name: "Pat Visitor", text: "That's my aunt Jane Example at the Millbrook fair, summer 1974. I'm the one in the striped shirt!", status: "parsed", created_at: Date.now() - 5400000, removed: null,
      people: [{ name: "Jane Example", relation: "aunt", person_id: null, person_name: null }, { name: "Pat Visitor", relation: "the visitor", person_id: null, person_name: null }] },
    { id: "vc2", share_id: "sh0", photo_id: null, name: "Robin Guest", text: "What a lovely set of photos. Thank you for sharing!", status: "stored", created_at: Date.now() - 1800000, removed: null, people: [] },
  );
  const said = 'Pat Visitor wrote: "That\'s my aunt Jane Example at the Millbrook fair, summer 1974."';
  put("p1", "date_earliest", "1974-06-01", "claude", { pending: true, confidence: 0.3, evidence: [said, "summer 1974"], vc: "vc1" });
  put("p1", "date_latest", "1974-08-31", "claude", { pending: true, confidence: 0.3, evidence: [said, "summer 1974"], vc: "vc1" });
  put("p1", "place", { name: "Millbrook Fairgrounds", city: "Millbrook", state: "Ohio", country: "US" }, "claude", { pending: true, confidence: 0.3, evidence: [said, "the Millbrook fair"], vc: "vc1" });
  put("p1", "people", [{ name: "Jane Example", relation: "aunt" }, { name: "Pat Visitor", relation: "the visitor" }], "claude", { status: "accepted", locked: true, confidence: 0.3, evidence: [said], vc: "vc1" });
  const vstate = (a: As) => (a.status === "superseded" ? "replaced" : a.status === "rejected" ? "turned down" : a.locked ? "confirmed" : a.pending ? "waiting" : "shown");
  const vout = (c: Vc) => {
    const s = shares.find((x) => x.id === c.share_id)!;
    return {
      id: c.id, share_id: c.share_id, share_title: shareTitle(s), photo_id: c.photo_id, name: c.name, text: c.text, status: c.status, created_at: c.created_at,
      share_open: s.allow_comments && !s.revoked_at && s.expires_at > Date.now(), can_manage: s.created_by === ME, can_parse: false,
      facts: asr.filter((a) => a.vc === c.id).map((a) => ({ assertion_id: a.id, field: a.field, value: a.value, state: vstate(a) })), people: c.people,
    };
  };
  const vremove = (cs: Vc[], drop: boolean) => {
    const removal = `rm${Date.now().toString(36)}`;
    let n = 0, kept = 0;
    for (const a of asr.filter((x) => cs.some((c) => c.id === x.vc) && (x.status === "proposed" || x.status === "accepted"))) {
      if (a.locked && !drop) { kept++; continue; }
      withdrawn.set(a.id, { removal, prev: { status: a.status, pending: a.pending, locked: a.locked } });
      a.status = "superseded"; a.pending = false; n++;
    }
    for (const c of cs) { c.removed = removal; c.removed_by = ME; }
    return { removal_id: removal, removed: cs.length, withdrawn: n, kept_confirmed: kept };
  };

  const svg = (p: P, kind: string) => {
    const [w, h] = kind === "thumb" ? [p.w / 4, p.h / 4] : kind === "original" ? [p.w, p.h] : [p.w / 2, p.h / 2];
    // stored image: if sideways, the stored pixels are the upright picture turned by -rotation.
    const sw = p.sideways ? h : w, sh = p.sideways ? w : h;
    const inner = `<rect width="${w}" height="${h}" fill="hsl(${(Number(p.id.slice(1)) * 47) % 360} ${kind === "original" ? "12% 62%" : "40% 55%"})"/><text x="${w / 2}" y="${h / 2}" font-size="${h / 2}" text-anchor="middle" fill="#fff" font-family="sans-serif" dominant-baseline="central">F</text><text x="8" y="${h / 8}" font-size="${h / 9}" fill="#000">${p.id} ${p.w > p.h ? "land" : "port"}</text>`;
    const glyphs = faces.filter((f) => f.photo_id === p.id).map((f) => {
      const cx = (f.ux + f.uw / 2) * w, cy = (f.uy + f.uh / 2) * h, rx = (f.uw * w) / 2, ry = (f.uh * h) / 2;
      return `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="#f4d3b0" stroke="#7a5230" stroke-width="2"/><circle cx="${cx - rx / 3}" cy="${cy - ry / 5}" r="${rx / 9}" fill="#333"/><circle cx="${cx + rx / 3}" cy="${cy - ry / 5}" r="${rx / 9}" fill="#333"/><path d="M${cx - rx / 3} ${cy + ry / 3} Q${cx} ${cy + ry * 0.65} ${cx + rx / 3} ${cy + ry / 3}" stroke="#333" fill="none" stroke-width="2"/>`;
    }).join("");
    const inner2 = inner + glyphs;
    const g = p.sideways ? `<g transform="${p.rotation === 90 ? `translate(0 ${w}) rotate(-90)` : `translate(${h} 0) rotate(90)`}">${inner2}</g>` : inner2;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${sh}" viewBox="0 0 ${sw} ${sh}">${g}</svg>`;
  };

  /** dev only: a restored copy is drawn brighter, with "restored" written on it */
  const restoredSvg = (p: P, kind: string) => svg(p, kind).replace("40% 55%", isBw(p.id) ? "70% 50%" : "65% 58%").replace("</svg>", `<text x="8" y="40%" font-size="24" fill="#fff">restored</text></svg>`);
  const pub = (p: P) => ({ id: p.id, ready_at: p.ready_at, width: p.sideways ? p.h : p.w, height: p.sideways ? p.w : p.h, rotation: p.rotation, copies_v: p.copies_v, batch_id: p.batch_id, seq: p.seq, back_of: p.back_of, note: p.note ?? null, note_status: p.note_status ?? null, ...counts(p), caption: best(p, "caption")?.value ?? null, date_label: dateLabel(p), enrich_status: p.enrich_status ?? null, sensitive: sens.has(p.id),
    back_suggest: p.back_suggest ?? null, back_auto: p.back_auto ?? 0, camera: p.camera ?? null, taken_at: p.taken_at ?? null, gps_lat: p.gps_lat ?? null, gps_lon: p.gps_lon ?? null });
  /** dev only: word match on caption, date label, note and tagged names, like the Worker's search; null with no filters */
  // #15: a decade like "70s" / "1970s" comes out of the words; filler words are dropped (roughly as the Worker does)
  const mockUnderstood = (sp: URLSearchParams) => {
    const all = (sp.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const dm = all.map((w) => w.match(/^(?:(19|20))?(\d)0s$/)).find(Boolean);
    const STOP = ["at", "the", "in", "of", "a", "an", "and", "on", "with", "from"];
    return { decade: dm ? (dm[1] ? Number(dm[1] + dm[2] + "0") : 1900 + Number(dm[2]) * 10) : null,
             words: all.filter((w) => !/^(?:(19|20))?\d0s$/.test(w) && !STOP.includes(w)) };
  };
  // search by main colour (issue #1): what the homelab would name from each mock picture's hue (svg above); p3 is black
  // and white, p9 sepia
  const HUES: [number, string][] = [[15, "red"], [40, "orange"], [70, "yellow"], [165, "green"], [255, "blue"], [290, "purple"], [345, "pink"], [360, "red"]];
  const coloursOf = (p: P) => (p.id === "p3" ? ["bw"] : p.id === "p9" ? ["sepia"] : [HUES.find(([h]) => (Number(p.id.slice(1)) * 47) % 360 < h)![1]]);
  const colourCounts = () => Object.fromEntries(["red", "orange", "yellow", "green", "blue", "purple", "pink", "brown", "sepia", "bw"]
    .map((n) => [n, fronts().filter((p) => coloursOf(p).includes(n)).length]));
  const mockSearch = (sp: URLSearchParams) => {
    const u = mockUnderstood(sp), words = u.words;
    const person = sp.get("person"), decade = sp.get("decade") ? Number(sp.get("decade")) : u.decade;
    const place = sp.get("place"), event = sp.get("event"), tag = sp.get("tag"), colour = sp.get("colour");
    if (!words.length && sp.get("starred") !== "1" && sp.get("unnamed") !== "1" && !person && decade === null && !place && !event && !tag && !colour) return null;
    return fronts()
      .filter((p) => (!place || best(p, "place")?.ref === place) && (!event || best(p, "event")?.ref === event)
        && (!tag || (best(p, "tags")?.value ?? []).some((t: string) => t.toLowerCase() === tag)) && (!colour || coloursOf(p).includes(colour))
        && (sp.get("starred") !== "1" || stars.has(p.id)) && (decade === null || (p.year !== null && p.year >= decade && p.year <= decade + 9))
        && (!person || faces.some((f) => f.photo_id === p.id && f.person_id === person && (f.status === "confirmed" || f.status === "auto"))))
      .map(pub).filter((v) => (sp.get("unnamed") !== "1" || v.unidentified_count > 0)).filter((v) => {
        const names = faces.filter((f) => f.photo_id === v.id && f.person_id && f.status !== "ignored").map((f) => pname(f.person_id) ?? "");
        const text = [v.caption ?? "", v.date_label ?? "", v.note ?? "", ...names].join(" ").toLowerCase();
        return words.every((w) => text.includes(w));
      }).sort((a, b) => b.ready_at - a.ready_at);
  };
  // ---- lane J: smart galleries (#30), timeline (#14), slideshow (#35) ----
  type Gl = { id: string; title: string; filters: Record<string, any>; created_by: string; created_at: number; updated_at: number;
    takedowns: { id: string; photo_id: string; reason: string | null; status: string; requested_at: number }[];
    suggestions: { id: string; photo_id: string; text: string; status: string; created_at: number }[] };
  const galleries: Gl[] = [];
  galleries.push({ id: "g1", title: "The 1990s", filters: { decade: "1990" }, created_by: "neil@example.com", created_at: 1, updated_at: 1,
    takedowns: [{ id: "t1", photo_id: "p2", reason: "I'd rather this one stayed private", status: "pending", requested_at: Date.now() - 3600_000 }],
    suggestions: [{ id: "sg1", photo_id: "p1", text: "This is Aunt Rita's porch, not Grandma's. Summer 1995.", status: "open", created_at: Date.now() - 7200_000 }] });
  const galleryIds = (g: Gl) => {
    const sp = new URLSearchParams(Object.entries(g.filters).map(([k, v]) => [k, v === true ? "1" : String(v)]));
    const out = new Set(g.takedowns.filter((t) => t.status !== "restored").map((t) => t.photo_id));
    return (mockSearch(sp) ?? []).map((v) => v.id).filter((id) => !out.has(id));
  };
  const years = (p: P) => { const l = dateLabel(p); if (!l) return null; const [lo, hi = lo] = l.split("–").map(Number); return { year_lo: lo, year_hi: hi }; };
  const byDate = (ps: P[]) => ps.filter((p) => years(p)).map((p) => ({ ...pub(p), ...years(p)! })).sort((a, b) => (a.year_lo + a.year_hi) - (b.year_lo + b.year_hi))
    .concat(ps.filter((p) => !years(p)).map((p) => ({ ...pub(p), year_lo: null as any, year_hi: null as any })));
  const bview = (b: Bt) => ({ ...b, active: active === b.id, priors: b.priors });
  const parse = (b: Bt) => {
    b.priors_status = "parsing";
    b.parseAt = Date.now() + 5000;
  };
  const tick = () => {
    for (const b of batches)
      if (b.priors_status === "parsing" && b.parseAt && Date.now() > b.parseAt) {
        b.priors = { people: [{ name: "me", relation: "self" }, { name: "my siblings", relation: "siblings of me" }], place: { name: "the house we lived in", city: "Thornton", state: "Arizona", country: "US" }, date_earliest: "1972-01-01", date_latest: "1975-12-31", event: null };
        b.priors_status = "ready";
        b.parseAt = undefined;
      }
    // while a batch is active, a scan arrives every 6 s
    if (active && Date.now() - lastScan > 6000) {
      lastScan = Date.now();
      addPhoto(active, n % 3 === 0 ? 1100 : 800, n % 3 === 0 ? 800 : 1100);
      queue(photos[photos.length - 1], 10000);
    }
    for (const nt of notes)
      if (nt.status === "parsing" && nt.parseAt && Date.now() > nt.parseAt) {
        const props = fakeParse(nt);
        nt.status = props ? "ready" : "failed";
        nt.proposals = props;
      }
    for (const sg of sugs.filter((x) => x.at && Date.now() > x.at)) {
      sg.at = 0;
      const f = faces.find((q) => q.status === "unknown" && !sg.photo_ids.includes(q.photo_id)) ?? faces.find((q) => q.status === "unknown");
      if (f) Object.assign(f, { status: "suggested", person_id: sg.person_id, match_score: 0.62, match_basis: null, sugAt: Date.now() });
    }
    for (const p of photos)
      if (p.enrichAt && (p.enrich_status === "queued" || p.enrich_status === "running")) {
        if (Date.now() > p.enrichAt) runAI(p, p.enriched_at != null);
        else if (Date.now() > p.enrichAt - 5000) p.enrich_status = "running";
      }
  };
  let lastScan = Date.now();

  // ---- M5: records out, notes, the fake parse_note, apply (the contract in the m5-server branch: records.ts, remember.ts) ----
  const linkedTo = (field: string, id: string) => fronts().filter((p) => shownOf(p)[field]?.ref_id === id);
  const items = (ps: P[]) => [...ps].sort((a, b) => b.ready_at - a.ready_at).map(pub);
  const placeOut = (r: Pl) => ({ ...r, photo_count: linkedTo("place", r.id).length });
  const eventOut = (r: Ev) => { const pl = places.find((x) => x.id === r.place_id); return { ...r, place: pl ? { id: pl.id, name: pl.name, city: pl.city, state: pl.state } : null, photo_count: linkedTo("event", r.id).length }; };
  const placeDetail = (r: Pl) => ({ ...placeOut(r), events: events.filter((e) => e.place_id === r.id).map((e) => ({ id: e.id, name: e.name, date_earliest: e.date_earliest, date_latest: e.date_latest })), photos: items(linkedTo("place", r.id)) });
  const eventDetail = (r: Ev) => ({ ...eventOut(r), photos: items(linkedTo("event", r.id)) });
  const PLACE_KEYS = ["name", "aliases", "address", "city", "state", "country", "notes"];
  const EVENT_KEYS = ["name", "aliases", "date_earliest", "date_latest", "place_id", "notes"];
  const tidy = (k: string, v: any) => (k === "aliases" ? [...new Set((v ?? []).map((x: string) => x.trim()).filter(Boolean))] : typeof v === "string" ? v.trim() || null : v ?? null);
  /** Apply edits to a record; null when a key is unknown or the result breaks a rule. On a rename the old name becomes another name. */
  const editRecord = (r: any, b: any, keys: string[], type: string): string | null => {
    if (!b || typeof b !== "object" || Object.keys(b).some((k) => !keys.includes(k))) return "invalid body";
    const next = { ...r };
    for (const k of Object.keys(b)) next[k] = tidy(k, b[k]);
    if (type === "place" && !next.name && !next.city) return "a place needs a name or a city";
    if (type === "event" && !next.name) return "an event needs a name";
    if (type === "event" && next.date_earliest && next.date_latest && next.date_earliest > next.date_latest) return "date_earliest is after date_latest";
    if (type === "event" && next.place_id && !places.some((x) => x.id === next.place_id)) return "unknown place";
    if (r.name && next.name && norm(next.name) !== norm(r.name) && !next.aliases.some((a: string) => norm(a) === norm(r.name))) next.aliases = [...next.aliases, r.name];
    Object.assign(r, next, { status: "confirmed", updated_at: Date.now() });
    return null;
  };
  // ---- #38 hygiene and #26 bulk apply (the contract in worker/src/hygiene.ts and bulk.ts; matching kept simple here) ----
  people.push({ id: "kat2", display_name: "Kathleen", full_name: "Kat Rollins", nicknames: [], relation_to_me: null, birth_year: null, death_year: null, notes: null });
  for (const v of [{ name: "Grandma's house in Thornton AZ", city: null, state: null }, { name: null, city: "Monroe", state: "Arizona" }, { name: "Monroe", city: null, state: null }])
    places.push({ id: `pl${++recN}`, aliases: [], address: null, country: null, notes: null, status: "confirmed", created_by: ME, created_at: 0, updated_at: 0, ...v });
  const dismissedPairs = new Set<string>();
  const pairK = (kind: string, a: string, b: string) => `${kind}|${[a, b].sort().join("|")}`;
  const hw = (x: string | null | undefined, drop: string[] = []) =>
    (x ?? "").toLowerCase().replace(/['’.]/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((w) => w && !["the", "in", "at", "al", ...drop].includes(w));
  const placeWhy = (a: Pl, b: Pl): string[] | null => {
    const drop = [...hw(a.city), ...hw(b.city), ...hw(a.state), ...hw(b.state)];
    const [x, y] = [hw(a.name, drop), hw(b.name, drop)];
    if (norm(a.city) && norm(b.city) && norm(a.city) !== norm(b.city)) return null;
    if (!x.length || !y.length) return !x.length && !y.length && hw(a.city || a.name).join(" ") === hw(b.city || b.name).join(" ") ? ["the same town"] : null;
    const [sm, lg] = x.length <= y.length ? [x, y] : [y, x];
    return sm.every((w) => lg.includes(w)) && (sm.length >= 2 || sm.length === lg.length) ? [sm.length === lg.length ? "same name" : "similar names"] : null;
  };
  const personWhy = (a: Pe, b: Pe): string[] | null => {
    const n = (p: Pe) => [p.display_name, p.full_name, ...p.nicknames].filter(Boolean).map((x) => norm(x));
    const hit = n(a).find((x) => n(b).includes(x));
    return hit ? [`both called “${[a.display_name, a.full_name, ...a.nicknames].find((x) => norm(x) === hit)}”`] : null;
  };
  const pairsOf = <T extends { id: string }>(kind: string, list: T[], why: (a: T, b: T) => string[] | null, out: (x: T) => any) =>
    list.flatMap((a, i) => list.slice(i + 1).flatMap((b) => {
      const r = dismissedPairs.has(pairK(kind, a.id, b.id)) ? null : why(a, b);
      if (!r) return [];
      const [x, y] = out(b).photo_count > out(a).photo_count ? [b, a] : [a, b];
      return [{ a: out(x), b: out(y), reasons: r }];
    }));
  const personSide = (x: Pe) => { const r = prow(x); return { ...x, nicknames: x.nicknames, linked: linked(x.id), photo_count: r.confirmed_count, cover: r.cover }; };
  const hygiene = () => ({ places: pairsOf("place", places, placeWhy, placeOut), people: pairsOf("person", people, personWhy, personSide) });
  const RANKP = ["allow", "ask", "never"];
  const shifts = new Map<string, { items: { made: As[]; old: [As, string, boolean][] }[]; undone: boolean }>();
  const bulkApply = (b: any) => {
    const over = new Set<string>(b.overwrite ?? []);
    const applied: Record<string, number> = { date: 0, place: 0, event: 0, description: 0, person: 0 };
    const conflicts: any[] = [];
    let unchanged = 0;
    const ps = fronts().filter((p) => b.photo_ids.includes(p.id));
    const setField = (p: P, field: string, value: any, ref: string | null = null) => {
      for (const a of asr.filter((x) => x.photo_id === p.id && x.field === field && (x.source === "user" || x.pending))) { a.status = "superseded"; a.pending = false; }
      put(p.id, field, value, "user", { locked: true, ref });
    };
    for (const p of ps) {
      const decide = (field: string, same: boolean, locked: boolean, current: any) => {
        if (same && locked) { unchanged++; return false; } // the same AI value is written as yours
        if (!same && locked && !over.has(p.id)) { conflicts.push({ photo_id: p.id, field, current, photo: { id: p.id, copies_v: p.copies_v, rotation: p.rotation } }); return false; }
        applied[field]++;
        return true;
      };
      const lo = best(p, "date_earliest"), hi = best(p, "date_latest");
      if (b.date_earliest && decide("date", lo?.value === b.date_earliest && hi?.value === b.date_latest, !!(lo?.locked || hi?.locked), [lo?.value ?? null, hi?.value ?? null])) {
        setField(p, "date_earliest", b.date_earliest); setField(p, "date_latest", b.date_latest);
      }
      for (const field of ["place", "event"]) {
        const id = b[`${field}_id`], typed = b[field];
        if (id === undefined && typed === undefined) continue;
        const ref = id ?? (field === "place" ? linkPlace(typed, "confirmed") : linkEvent(typed, "confirmed"));
        const rec: any = (field === "place" ? places : events).find((x) => x.id === ref);
        const s = best(p, field);
        if (decide(field, s?.ref === ref, !!s?.locked, s ? valueOf(s) : null)) setField(p, field, field === "place" ? { name: rec.name, city: rec.city, state: rec.state, country: rec.country } : rec.name, ref);
      }
      const d = best(p, "description");
      if (b.description && decide("description", d?.value === b.description, !!d?.locked, d?.value ?? null)) setField(p, "description", b.description);
      if (b.person_id) {
        const had = faces.filter((f) => f.photo_id === p.id && f.person_id === b.person_id && ["confirmed", "suggested", "auto"].includes(f.status));
        if (had.some((f) => f.status === "confirmed")) unchanged++;
        else if (had.length) { applied.person++; had[0].status = "confirmed"; }
        else { applied.person++; faces.push({ id: `w${faces.length + 1}x${Date.now() % 1000}`, photo_id: p.id, x: 0, y: 0, w: 1, h: 1, ux: 0, uy: 0, uw: 1, uh: 1, status: "confirmed", person_id: b.person_id, match_score: null, match_basis: null, rejected: new Set(), manual: 1 }); }
      }
    }
    return { applied, unchanged, conflicts, missing: b.photo_ids.length - ps.length };
  };
  type Nt = { id: string; target_type: string; target_id: string; text: string; status: string; proposals: any[] | null; accepted: number[] | null; created_by: string; created_at: number; applied_by: string | null; applied_at: number | null; parseAt?: number; people: string[]; photos: Map<string, string> };
  const notes: Nt[] = [];
  const target = (type: string, id: string): any =>
    type === "batch" ? (id === "unsorted" ? null : batches.find((x) => x.id === id)) : type === "person" ? people.find((x) => x.id === id) : type === "place" ? places.find((x) => x.id === id) : type === "event" ? events.find((x) => x.id === id) : null;
  const labelOf = (type: string, t: any) => (t ? (type === "batch" ? t.title : type === "person" ? t.display_name : t.name ?? t.city) : null);
  const NEWR = /^new:(\d+)$/;
  const refsOf = (p: any): string[] =>
    p.kind === "update" ? ((p.target_type === "event" && p.field === "place_id") || (p.target_type === "batch" && p.field === "place") ? [p.value] : [])
      : p.kind === "new_event" ? [p.place_id] : p.kind === "link" ? [p.event_id, p.place_id] : [];
  const noteOut = (n: Nt) => {
    const plabel = (ref: any) => { const m = typeof ref === "string" ? NEWR.exec(ref) : null; return m ? n.proposals?.[Number(m[1])]?.name ?? null : labelOf("place", places.find((x) => x.id === ref)); };
    const currentOf = (p: any, t: any) => (!t ? null : p.target_type === "batch" ? (p.field === "place" ? t.priors?.place?.place_id ?? null : t.priors?.[p.field] ?? null) : t[p.field] ?? null);
    const proposals = n.proposals && n.proposals.map((p) => {
      if (p.kind === "link") return { ...p, place_label: plabel(p.place_id) };
      if (p.kind !== "update") return p;
      const t = target(p.target_type, p.target_id);
      const isRef = (p.target_type === "batch" && p.field === "place") || (p.target_type === "event" && p.field === "place_id");
      return { ...p, target_label: labelOf(p.target_type, t), current: currentOf(p, t), ...(isRef ? { place_label: plabel(p.value), current_place_label: plabel(currentOf(p, t)) } : {}) };
    });
    const { parseAt, people: _p, photos: _ph, ...rest } = n;
    return { ...rest, proposals };
  };
  const changedOf = (n: Nt) => {
    if (n.status !== "applied") return { changed: [], rechecking: 0 };
    const how = new Map<string, string>();
    const add = (id: string, h: string) => { if (!how.has(id)) how.set(id, h); };
    for (const [id, h] of n.photos) if (h === "linked") add(id, "linked");
    for (const f of faces) if (f.person_id && n.people.includes(f.person_id) && (f.status === "suggested" || f.status === "auto") && (f.sugAt ?? 0) >= n.applied_at!) add(f.photo_id, "suggested");
    let rechecking = 0;
    for (const [id] of n.photos) {
      const p = photos.find((x) => x.id === id)!;
      if (p.enrich_status === "done" && (p.enriched_at ?? 0) >= n.applied_at!) add(id, "rechecked");
      else if (p.enrich_status === "queued" || p.enrich_status === "running") rechecking++;
    }
    const ps = fronts().filter((p) => how.has(p.id));
    return { changed: items(ps).map((p) => ({ photo: p, how: how.get(p.id) })), rechecking };
  };
  const noteDetail = (n: Nt) => ({ ...noteOut(n), ...changedOf(n) });

  /** Stands in for the parse_note job: 2 to 4 plausible proposals from the words of the note. */
  const fakeParse = (n: Nt): any[] | null => {
    const t = n.text;
    if (/\bfail\b/i.test(t)) return null;
    const seqs = t.match(/\b(?:[A-Z][a-z]+ )+[A-Z][a-z]+\b/g) ?? [];
    const who = seqs.map((x) => x.replace(/^(?:(?:The|At|In|On|My|Her|His|Uncle|Aunt|Grandma|Grandpa|Cousin|Christmas|Easter) )+/, ""))
      .find((x) => x.includes(" ") && !/ (St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Lane|Ln)$/.test(x)) ?? "Bobby Smith";
    const rel = /neighbou?r/i.test(t) ? "neighbor" : t.match(/\b(brother|sister|cousin|uncle|aunt|friend)\b/i)?.[1].toLowerCase() ?? null;
    const born = t.match(/born (?:in )?(\d{4})/)?.[1];
    const year = t.match(/\b(19|20)\d\d\b/)?.[0];
    const addr = t.match(/\b\d+ [A-Z][a-z]+ (?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Lane|Ln)\b/)?.[0];
    const occ = t.match(/\b(Christmas|Thanksgiving|Easter|birthday|wedding)\b/i)?.[1];
    const quote = (re: RegExp) => t.split(/(?<=[.!?])\s+/).find((x) => re.test(x)) ?? t.slice(0, 120);
    const np = { kind: "new_person", display_name: who.split(" ")[0], full_name: who, relation_to_me: rel, birth_year: born && n.target_type !== "person" ? Number(born) : null, death_year: null, nicknames: null, evidence: [quote(new RegExp(who.split(" ")[0]))] };
    const id = n.target_id;
    if (n.target_type === "place") {
      const out: any[] = [{ kind: "update", target_type: "place", target_id: id, field: "address", value: addr ?? "123 Oak St", evidence: quote(/\d+ [A-Z]/) }, np];
      if (occ) out.push({ kind: "new_event", name: `${occ[0].toUpperCase() + occ.slice(1)} ${year ?? ""}`.trim(), date_earliest: year ? `${year}-${occ === "Christmas" ? "12-25" : "01-01"}` : null, date_latest: year ? `${year}-${occ === "Christmas" ? "12-25" : "12-31"}` : null, place_id: null, notes: null, evidence: quote(new RegExp(occ)) },
        { kind: "link", event_id: `new:${out.length}`, place_id: id, evidence: quote(new RegExp(occ)) });
      return out;
    }
    if (n.target_type === "batch") {
      const b = batches.find((x) => x.id === id)!;
      const out: any[] = [np, { kind: "new_place", name: addr ? `the ${addr.replace(/^\d+ /, "")} house` : "the Oak St house", aliases: [], address: addr ?? null, city: b.priors?.place?.city ?? null, state: b.priors?.place?.state ?? null, country: null, notes: null, evidence: quote(/house|St\b/) },
        { kind: "update", target_type: "batch", target_id: id, field: "place", value: "new:1", evidence: quote(/house|St\b/) }];
      if (year) out.push({ kind: "update", target_type: "batch", target_id: id, field: "date_earliest", value: `${year}-01-01`, evidence: quote(/\d{4}/) });
      return out;
    }
    if (n.target_type === "person") {
      const pe = people.find((x) => x.id === id)!;
      return [year ? { kind: "update", target_type: "person", target_id: id, field: "birth_year", value: Number(born ?? year), evidence: quote(/\d{4}/) }
        : { kind: "update", target_type: "person", target_id: id, field: "full_name", value: `${pe.display_name} ${who.split(" ").pop()}`, evidence: t.slice(0, 120) }, { ...np, display_name: who.split(" ")[0] }];
    }
    const pl = places.find((x) => x.name && t.toLowerCase().includes(x.name.toLowerCase()));
    return [
      year ? { kind: "update", target_type: "event", target_id: id, field: "date_earliest", value: `${year}-01-01`, evidence: quote(/\d{4}/) } : { kind: "update", target_type: "event", target_id: id, field: "notes", value: t.slice(0, 300), evidence: null },
      ...(year ? [{ kind: "update", target_type: "event", target_id: id, field: "date_latest", value: `${year}-12-31`, evidence: quote(/\d{4}/) }] : []),
      ...(pl ? [{ kind: "update", target_type: "event", target_id: id, field: "place_id", value: pl.id, evidence: quote(new RegExp(pl.name!)) }] : []),
      np,
    ];
  };
  const sugs: { at: number; person_id: string; photo_ids: string[] }[] = [];
  const applyNote = (n: Nt, accept: number[]): string | null => {
    const props = n.proposals ?? [];
    for (const i of accept) for (const ref of refsOf(props[i])) { const m = typeof ref === "string" ? NEWR.exec(ref) : null; if (m && !accept.includes(Number(m[1]))) return `proposal ${i} needs proposal ${m[1]}`; }
    const newIds = new Map<number, string>();
    const real = (v: any) => { const m = typeof v === "string" ? NEWR.exec(v) : null; return m ? newIds.get(Number(m[1])) ?? null : v; };
    const t = Date.now();
    const touched: Record<string, Set<string>> = { place: new Set(), event: new Set(), batch: new Set() };
    const newPeople: string[] = [];
    const before = new Map(fronts().map((p) => { const s = shownOf(p); return [p.id, JSON.stringify(["place", "event", "date_earliest", "date_latest"].map((f) => s[f]?.value ?? null))]; }));
    for (const i of accept) {
      const p = props[i];
      if (p.kind === "new_person") { const x: Pe = { id: `pe${people.length + 1}`, display_name: p.display_name, full_name: p.full_name ?? null, nicknames: p.nicknames ?? [], relation_to_me: p.relation_to_me ?? null, birth_year: p.birth_year ?? null, death_year: null, notes: null }; people.push(x); newPeople.push(x.id); }
      if (p.kind === "new_place") { const r: Pl = { id: `pl${++recN}`, name: p.name ?? null, aliases: p.aliases ?? [], address: p.address ?? null, city: p.city ?? null, state: p.state ?? null, country: p.country ?? null, notes: p.notes ?? null, status: "confirmed", created_by: ME, created_at: t, updated_at: t }; places.push(r); newIds.set(i, r.id); }
      if (p.kind === "new_event") { const r: Ev = { id: `ev${++recN}`, name: p.name, aliases: [], date_earliest: p.date_earliest ?? null, date_latest: p.date_latest ?? null, place_id: null, notes: p.notes ?? null, status: "confirmed", created_by: ME, created_at: t, updated_at: t }; events.push(r); newIds.set(i, r.id); }
    }
    for (const i of accept) {
      const p = props[i];
      if (p.kind === "new_event" && p.place_id) events.find((x) => x.id === newIds.get(i))!.place_id = real(p.place_id);
      if (p.kind === "link") { const e = events.find((x) => x.id === real(p.event_id)); if (e) { e.place_id = real(p.place_id); touched.event.add(e.id); } }
      if (p.kind !== "update") continue;
      const r = target(p.target_type, p.target_id);
      if (!r) return "a proposal names a record that does not exist";
      if (p.target_type === "person") { r[p.field] = p.value; if (!newPeople.includes(r.id)) newPeople.push(r.id); }
      else if (p.target_type === "batch") {
        r.priors = { ...(r.priors ?? { people: [], place: null, date_earliest: null, date_latest: null, event: null }) };
        r.priors_status = "edited";
        if (p.field === "place") { const pl = places.find((x) => x.id === real(p.value)); r.priors.place = pl ? { name: pl.name, city: pl.city, state: pl.state, country: pl.country, place_id: pl.id } : null; }
        else r.priors[p.field] = p.value;
        for (const ph of fronts().filter((x) => x.batch_id === r.id)) {
          const field = p.field === "place" ? "place" : p.field;
          const a = asr.find((x) => x.photo_id === ph.id && x.field === field && x.source === "batch_context");
          const v = p.field === "place" ? r.priors.place : p.value;
          if (a) { a.value = v; a.ref = p.field === "place" ? real(p.value) : null; } else put(ph.id, field, v, "batch_context", { ref: p.field === "place" ? real(p.value) : null });
        }
        touched.batch.add(r.id);
      } else {
        const err = editRecord(r, { [p.field]: p.field === "place_id" ? real(p.value) : p.value }, p.target_type === "place" ? PLACE_KEYS : EVENT_KEYS, p.target_type);
        if (err) return err;
        touched[p.target_type].add(r.id);
      }
    }
    const candidates = fronts().filter((p) => (shownOf(p).place?.ref_id && touched.place.has(shownOf(p).place.ref_id)) || (shownOf(p).event?.ref_id && touched.event.has(shownOf(p).event.ref_id)) || touched.batch.has(p.batch_id));
    const theirs = fronts().filter((p) => faces.some((f) => f.photo_id === p.id && f.status === "confirmed" && f.person_id && newPeople.includes(f.person_id)));
    const affected = [...new Set([...candidates, ...theirs])];
    n.photos = new Map();
    for (const p of candidates) {
      const s = shownOf(p);
      if (before.get(p.id) !== JSON.stringify(["place", "event", "date_earliest", "date_latest"].map((f) => s[f]?.value ?? null))) n.photos.set(p.id, "linked");
    }
    affected.forEach((p, i) => { if (!n.photos.has(p.id)) n.photos.set(p.id, "recheck"); p.stale = true; queue(p, 6000 + i * 2000); });
    // level 2 stand-in: a face in another photo gets a suggestion of the first new person after 4 s
    if (newPeople.length) sugs.push({ at: t + 4000, person_id: newPeople[0], photo_ids: affected.map((p) => p.id) });
    n.people = newPeople;
    n.accepted = [...accept].sort((a, b) => a - b);
    n.status = "applied"; n.applied_by = ME; n.applied_at = t;
    return null;
  };

  // ---- remote upload (slice MR): the "homelab" picks an upload up after 4 s and adds it after 8 s.
  // A file named with "bad" fails (Try again fixes it); one named with "dup" is already in the vault.
  type Up = { id: string; batch_id: string; name: string; bytes: number; at: number; state: string; photo_id: string | null; duplicate: boolean; error: string | null; retried?: boolean };
  const uploads: Up[] = [];
  const keys: { id: string; label: string; batch_id: string; created_at: number; last_used_at: number | null; off?: boolean }[] = [];
  // lane P: scan station keys and the one batch this member scans into
  const stationKeys: { id: string; label: string; created_at: number; last_used_at: number | null; off?: boolean }[] = [];
  let scanTarget: string | null = null;
  let upN = 0;
  const advanceUploads = () => {
    for (const u of uploads) {
      if (u.state === "done" || u.state === "failed") continue;
      const age = Date.now() - u.at;
      if (age < 4000) u.state = "queued";
      else if (age < 8000) u.state = "processing";
      else if (/bad/i.test(u.name) && !u.retried) { u.state = "failed"; u.error = "not a readable image"; }
      else if (/dup/i.test(u.name)) { u.state = "done"; u.duplicate = true; u.photo_id = "p1"; }
      else { addPhoto(u.batch_id, 800, 1100); u.state = "done"; u.photo_id = photos[photos.length - 1].id; }
    }
  };

  // ---- scanner control (#2): the mock "homelab" applies a command 2 s after it was sent; a flatbed scan adds 2 photos
  const station = { loop: "running", state: "waiting", resolution: 300, last_scan_at: Date.now() - 90_000 as number | null, scans: 4, error: null as string | null, error_at: null as number | null,
    flatbed: { configured: true, film: true }, next_back: false, reported_at: Date.now(), online: true };
  const scanCmds: { id: string; command: string; args: any; by: string; state: string; error: string | null; created_at: number }[] = [];
  const advanceScanner = () => {
    station.reported_at = Date.now();
    for (const c of scanCmds) {
      if (c.state !== "queued" || Date.now() - c.created_at < 2000) continue;
      c.state = "done";
      if (c.command === "start") { station.loop = "running"; station.state = "waiting"; }
      if (c.command === "stop") { station.loop = "stopped"; station.state = "unknown"; }
      if (c.command === "settings") station.resolution = c.args.resolution;
      if (c.command === "back") station.next_back = c.args.on;
      if (c.command === "flatbed" && active) { addPhoto(active, 800, 1100); addPhoto(active, 1100, 800); }
    }
  };

  // the homelab "reads" a photo's note after 2 s; people are capitalised words
  const setNote = (p: P, note: string | null) => {
    p.note = (note ?? "").trim() || null;
    p.note_status = p.note ? "parsing" : null;
    p.facts = [];
    if (p.note) setTimeout(() => {
      const names = [...new Set<string>(p.note!.match(/\b[A-Z][a-z]+\b/g) ?? [])].map((name) => ({ name, relation: null }));
      const yr = p.note!.match(/\b(19|20)\d\d\b/)?.[0];
      p.facts = [
        ...(names.length ? [{ field: "people", value: names, source: "user", locked: false }] : []),
        ...(yr ? [{ field: "date_earliest", value: `${yr}-01-01`, source: "user", locked: false }, { field: "date_latest", value: `${yr}-12-31`, source: "user", locked: false }] : []),
      ];
      p.note_status = "parsed";
    }, 2000);
  };
  // ---- help queues (lane I): ask-the-family questions, feed skips, the help tally ----
  const logins = [{ email: ME, person: null as string | null }, { email: "kat@example.com", person: "kat" }, { email: "milo@example.com", person: "sal" }];
  type Qn = { id: string; photo_id: string; text: string; asked_by: string; ask_to: string | null; status: "open" | "answered"; answer: string | null; answered_by: string | null; created_at: number; answered_at: number | null };
  const questions: Qn[] = [
    { id: "q1", photo_id: "p3", text: "Who is the little one in the front?", asked_by: "kat@example.com", ask_to: ME, status: "open", answer: null, answered_by: null, created_at: Date.now() - 3600_000, answered_at: null },
    { id: "q2", photo_id: "p4", text: "Was this the year we went to the lake?", asked_by: "milo@example.com", ask_to: null, status: "open", answer: null, answered_by: null, created_at: Date.now() - 7200_000, answered_at: null },
  ];
  const skips = new Map<string, number>();
  let homeSeen = 0; // Home's notices: the newest one shown (settings 'home_seen:<email>' on the server)
  let actSeen = 0; // the Activity bell: the newest event seen (settings 'activity_seen:<email>' on the server)
  const actStart = Date.now();
  /** Activity lines as GET /api/activity groups them (activity.ts), pinned to when the mock started. */
  const activity = () => {
    const min = 60_000, hr = 60 * min, ph = (...ids: string[]) => ids.map((id) => img(photos.find((p) => p.id === id)!));
    const all = [
      { key: "mention:107", kind: "mention", at: actStart - 10 * min, text: "Kat mentioned you on a photo", quote: "@neil do you remember who took this one?", emojis: [], actors: ["Kat"], person_id: null, photos: ph("p3"), photo_count: 1, pref: "activity_mention" },
      { key: "face_confirmed:106", kind: "face_confirmed", at: actStart - 20 * min, text: "3 new photos of you, tagged by Kat", quote: null, emojis: [], actors: ["Kat"], person_id: "otto", photos: ph("p1", "p2", "p5"), photo_count: 3, pref: "activity_face_confirmed" },
      { key: "reaction:105", kind: "reaction", at: actStart - 2 * hr, text: "Sal and 2 others reacted to a photo of you", quote: null, emojis: ["❤️", "😂"], actors: ["Sal", "Nell", "Bea"], person_id: null, photos: ph("p2"), photo_count: 1, pref: "activity_reaction" },
      { key: "comment:104", kind: "comment", at: actStart - 5 * hr, text: "Nell commented on a photo of you", quote: "That's the old blue car! We drove it to the lake every summer.", emojis: [], actors: ["Nell"], person_id: null, photos: ph("p5"), photo_count: 1, pref: "activity_comment" },
      { key: "edit:103", kind: "edit", at: actStart - 26 * hr, text: "Otto updated the date and place of 2 photos of you", quote: null, emojis: [], actors: ["Otto"], person_id: null, photos: ph("p7", "p9"), photo_count: 2, pref: "activity_edit" },
      { key: "comment:102", kind: "comment", at: actStart - 74 * hr, text: "Bea commented on 2 photos you commented on", quote: null, emojis: [], actors: ["Bea"], person_id: null, photos: ph("p3", "p4"), photo_count: 2, pref: "activity_comment" },
      { key: "answer:101", kind: "answer", at: actStart - 146 * hr, text: "Kat answered a question about a photo of you", quote: null, emojis: [], actors: ["Kat"], person_id: null, photos: ph("p6"), photo_count: 1, pref: "activity_comment" },
    ];
    return all.filter((i) => (notify as any)[i.pref]).map(({ pref: _, ...i }) => ({ ...i, unread: i.at > actSeen }));
  };
  let badgeSeen = false; // kudos: my "first face" badge is new until the feed shows it
  const helpLog: { email: string; kind: string; n: number; at: number }[] = [
    { email: ME, kind: "face", n: 3, at: Date.now() - 86_400_000 }, { email: "kat@example.com", kind: "date", n: 9, at: Date.now() - 2 * 3600_000 },
  ];
  // in-app feedback: reports waiting for an admin, and issues "filed" to a fake GitHub
  type Fb = { id: string; kind: "bug" | "idea"; body: string; page: string | null; author_email: string; created_at: number; status: "new" | "filed" | "dismissed"; issue_url: string | null; handled_by: string | null; handled_at: number | null };
  const feedback: Fb[] = [
    { id: "fb1", kind: "bug", body: "The date box on Grandma's wedding photo won't save.\nI typed 1962 and it went back to blank.", page: "#/photo/p3", author_email: "kat@example.com", created_at: Date.now() - 5 * 3600_000, status: "new", issue_url: null, handled_by: null, handled_at: null },
    { id: "fb2", kind: "idea", body: "Could we print an album as a little book?", page: "#/albums", author_email: "milo@example.com", created_at: Date.now() - 26 * 3600_000, status: "new", issue_url: null, handled_by: null, handled_at: null },
  ];
  let issueN = 41;
  // a shoebox of loose prints with no date or place yet (#28)
  batches.push({ id: "b2", title: "Shoebox from the attic", context: "", physical_source: "shoebox", priors: null, priors_status: "none", created_at: 2 });
  for (let i = 0; i < 5; i++) addPhoto("b2", i % 2 ? 1100 : 800, i % 2 ? 800 : 1100);
  // Connections: two family lines that mostly stay apart, joined by a wedding photo and one other (fictional people)
  for (const [id, name, rel] of [["cn-ella", "Ella", "daughter"], ["cn-june", "June", "sister-in-law"], ["cn-otis", "Otis", null], ["cn-rollins", "Rollins", "father-in-law"],
    ["cn-nora", "Nora", null], ["cn-hal", "Hal", null], ["cn-ivy", "Ivy", null], ["cn-bea", "Bea", null]] as const)
    people.push({ id, display_name: name, full_name: null, nicknames: [], relation_to_me: rel, birth_year: id === "cn-bea" ? 1962 : null, death_year: null, notes: null }); // two Beas, told apart by year (#8)
  for (const who of [["kat", "cn-ella", "cn-june"], ["kat", "cn-ella"], ["kat", "cn-ella", "sal"], ["cn-june", "cn-otis"], ["cn-june", "cn-otis", "cn-ella"], ["ruby", "kat", "cn-june"],
    ["kat", "cn-ella", "sal", "cn-june"], ["cn-rollins", "cn-nora"], ["cn-rollins", "cn-nora", "cn-hal"], ["cn-hal", "cn-ivy"], ["cn-nora", "cn-ivy", "cn-bea"],
    ["cn-rollins", "cn-nora", "cn-bea"], ["cn-hal", "cn-ivy", "cn-bea"], ["kat", "cn-rollins", "cn-nora"], ["sal", "cn-hal"], ["cn-ella", "kat"]]) {
    addPhoto("unsorted", 1100, 800, false, 0, 1980 + photos.length);
    who.forEach((pid, i) => addFace(photos[photos.length - 1].id, (i + 1) / (who.length + 1), 0.4, 0.22, "confirmed", pid));
  }
  // a group photo with six faces nobody has named and one that is (compact people line, "Who are these 6?")
  people.push({ id: "ella-r", display_name: "Ella Rollins", full_name: null, nicknames: [], relation_to_me: "cousin", birth_year: 1970, death_year: null, notes: null });
  addPhoto("unsorted", 1100, 800, false, 0, 1979);
  const groupPhoto = photos[photos.length - 1].id;
  [0.1, 0.24, 0.38, 0.62, 0.76, 0.9].forEach((x, i) => addFace(groupPhoto, x, i % 2 ? 0.35 : 0.55, 0.16));
  addFace(groupPhoto, 0.5, 0.45, 0.18, "confirmed", "ella-r");
  // @mentions (comments.ts): the members the app knows, and each photo's typed captions, newest last (caption history)
  const members = () => [...logins, { email: "otto@example.com", person: "otto" }, { email: "nell@example.com", person: "nell" }].map((a, i) => {
    const pe = people.find((x) => x.id === (a.email === ME ? myPerson : a.person));
    return { id: i + 1, name: pe?.display_name ?? a.email.split("@")[0], person_id: pe?.id ?? null, birth_year: pe?.birth_year ?? null, relation_to_me: pe?.relation_to_me ?? null, me: a.email === ME };
  });
  const MENTION = /@\[([^\]\n]{1,100})\]\(u:(\d{1,12})\)/g;
  const plainMentions = (t: string) => t.replace(MENTION, (_x, l: string) => `@${l}`);
  const capHist = new Map<string, { id: number; caption: string; by: string; created_at: number }[]>();
  let capN = 0;
  const pushCaption = (pid: string, caption: string, by: string) => capHist.set(pid, [...(capHist.get(pid) ?? []), { id: ++capN, caption, by, created_at: Date.now() }]);
  pushCaption(groupPhoto, "Reunion at the lake", "Kat");
  pushCaption(groupPhoto, "Rollins family reunion, Lake Morton", "Sal");
  photos.find((p) => p.id === groupPhoto)!.facts = [{ field: "caption", value: "Rollins family reunion, Lake Morton", source: "user", locked: true }];
  // the scroll feed (#/feed): photos of "me" (the linked person, else Otto), close family, faces to name, no date, a
  // sensitive one, and comments and reactions to show (fictional people)
  {
    const add = (year: number | null, who: [string | null, string][], caption?: string, w = 1100, h = 800) => {
      addPhoto("unsorted", w, h, false, 0, year);
      const id = photos[photos.length - 1].id;
      who.forEach(([pid, st], i) => addFace(id, (i + 1) / (who.length + 1), 0.42, 0.22, st, pid, st === "suggested" ? basis(1994, 28) : null));
      if (year) { put(id, "date_earliest", `${year}-01-01`); put(id, "date_latest", `${year}-12-31`); }
      if (caption) put(id, "caption", caption);
      return id;
    };
    const ago = (h: number) => Date.now() - h * 3600_000;
    const s1 = add(1995, [["otto", "confirmed"], ["sal", "confirmed"]], "Otto and Sal on the dock at Lake Morton");
    const s2 = add(null, [["otto", "confirmed"]], "Otto in a cap and gown", 800, 1100);
    const s3 = add(1997, [["otto", "confirmed"], ["sal", "suggested"]], "Building a sandcastle");
    add(1988, [["otto", "suggested"], [null, "unknown"]], "Two friends by a red car");
    const s5 = add(2001, [["sal", "confirmed"], [null, "unknown"]], "Sal's first day of school");
    const s6 = add(1999, [["otto", "confirmed"]]);
    sens.set(s6, { by: "kat@example.com", at: ago(30) });
    const s7 = add(1979, [["kat", "confirmed"], ["ruby", "confirmed"]], "Kat and Ruby at the county fair");
    for (let i = 0; i < 8; i++) add(i % 3 ? 1956 + i * 4 : null, i % 2 ? [[null, "unknown"]] : []);
    // a crowded reunion photo: ten named people, two of them called Kat (the feed's one-line people summary)
    for (const [id, name] of [["sc-katm", "Kat Marsh"], ["sc-theo", "Theo Marsh-Whitfield"], ["sc-mae", "Mae Whitfield"], ["sc-ida", "Ida Rollins"]])
      people.push({ id, display_name: name, full_name: null, nicknames: [], relation_to_me: null, birth_year: null, death_year: null, notes: null });
    add(1998, (["kat", "sc-katm", "otto", "sal", "ruby", "nell", "cn-ella", "sc-theo", "sc-mae", "sc-ida"] as const).map((x): [string, string] => [x, "confirmed"]), "The whole family at the lake reunion");
    comments.push(
      { id: "c90", photo: s1, author: "milo@example.com", author_name: "Milo", text: "That old dock is still there!", created_at: ago(50), noted: false },
      { id: "c91", photo: s1, author: "kat@example.com", author_name: "Kat", text: "Sal was so little here.", created_at: ago(26), noted: false },
      { id: "c92", photo: s1, author: "nell@example.com", author_name: "Nell", text: "I want this one framed 😍", created_at: ago(3), noted: false },
      { id: "c93", photo: s5, author: "kat@example.com", author_name: "Kat", text: "Look at that backpack.", created_at: ago(8), noted: false },
      { id: "c94", photo: s7, author: "bea@example.com", author_name: "Bea", text: "Ruby won a ribbon for her pie that year.", created_at: ago(72), noted: false },
    );
    reactions.push(
      { photo: s1, emoji: "❤️", who: "milo@example.com", name: "Milo" }, { photo: s1, emoji: "❤️", who: "kat@example.com", name: "Kat" },
      { photo: s1, emoji: "😢", who: "nell@example.com", name: "Nell" }, { photo: s2, emoji: "🙏", who: "kat@example.com", name: "Kat" },
      { photo: s3, emoji: "😂", who: "milo@example.com", name: "Milo" }, { photo: s7, emoji: "❤️", who: ME, name: "Neil" }, { photo: s7, emoji: "😮", who: "bea@example.com", name: "Bea" },
    );
  }
  const scrollSeen = new Map<string, number>(); // photo id -> when the dev user scrolled past it
  const scrollSnaps = new Map<string, string[]>(); // a scroll's ranked photo ids, by its cursor key

  return {
    name: "recollect-dev-mock",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? "/", "http://x");
        if (!url.pathname.startsWith("/api/") && !url.pathname.startsWith("/img/")) return next();
        tick();
        const send = (o: unknown, code = 200) => {
          res.statusCode = code;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(o));
        };
        let body: any = {};
        let size = 0;
        if (req.method !== "GET") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          size = Buffer.concat(chunks).length;
          try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch {}
        }
        const path = url.pathname, m = req.method;
        let r: RegExpMatchArray | null;
        // requests to join and invite links. /?as=outsider: signed in through Access but not on the family list, so only
        // /api/join/* answers. Invite demo: /join?ref=DemoInvite123&as=outsider ("Invited by Sal").
        const outsider = new URL(String(req.headers.referer ?? "http://x/"), "http://x").searchParams.get("as") === "outsider";
        if (path === "/api/join/status" && m === "GET") return send(outsider ? { member: false, request: myJoin } : { member: true, request: null });
        if (path === "/api/join/request" && m === "POST") {
          if (!outsider) return send({ error: "already_member" }, 409);
          if (myJoin?.status === "declined") return send({ error: "declined" }, 409);
          const name = String(body.name ?? "").trim();
          if (!name || name.length > 80 || !body.relation) return send({ error: "invalid body" }, 400);
          myJoin = { name, relation: body.relation, detail: body.detail || null, message: body.message || null, status: "pending", created_at: myJoin?.created_at ?? Date.now() };
          const jr = joinReqs.find((x) => x.email === OUTSIDER), inv = inviteCodes[body.ref] ?? null;
          const row = { email: OUTSIDER, ...myJoin, invited_by: inv ?? jr?.invited_by ?? null };
          if (jr) Object.assign(jr, row); else joinReqs.push(row);
          return send({ ok: true });
        }
        if ((r = path.match(/^\/api\/join\/ref\/([\w-]+)$/)) && m === "GET") {
          const inv = inviteCodes[r[1]], u = users.find((x) => x.email === inv);
          return send(u ? { known: true, name: people.find((x) => x.id === u.person_id)?.display_name ?? null } : { known: false, name: null });
        }
        if (outsider && path.startsWith("/api/")) return send({ error: "not_a_member", email: OUTSIDER }, 403);
        if (path === "/api/invite" && m === "GET") return send({ code: "MyInvite1234", url: `${url.protocol}//${req.headers.host}/join?ref=MyInvite1234` });
        if (path === "/api/admin/join-requests" && m === "GET")
          return send({ requests: joinReqs.filter((x) => x.status === "pending").map((x) => ({ ...x, inviter_name: (() => { const u = users.find((y) => y.email === x.invited_by); return people.find((p) => p.id === u?.person_id)?.display_name ?? null; })() })) });
        if (path === "/api/admin/join-requests/decline-uninvited" && m === "POST") {
          const ds = joinReqs.filter((x) => x.status === "pending" && !x.invited_by);
          for (const x of ds) x.status = "declined";
          return send({ declined: ds.length });
        }
        if ((r = path.match(/^\/api\/admin\/join-requests\/([^/]+)\/(approve|decline)$/)) && m === "POST") {
          const jr = joinReqs.find((x) => x.email === decodeURIComponent(r![1]) && x.status === "pending");
          if (!jr) return send({ error: "not found" }, 404);
          if (r[2] === "approve") {
            if (body.person_id && users.some((u) => u.person_id === body.person_id)) return send({ error: "person already linked to another account" }, 409);
            users.push({ email: jr.email, role: "member", person_id: body.person_id ?? null, created_at: Date.now() });
          }
          jr.status = r[2] === "approve" ? "approved" : "declined";
          if (jr.email === OUTSIDER && myJoin) myJoin.status = jr.status === "declined" ? "declined" : myJoin.status;
          return send({ ok: true });
        }
        advanceScanner();
        if (path === "/api/scanner" && m === "GET") return send({ station, commands: scanCmds.slice(-5).reverse() });
        if (path === "/api/scanner/commands" && m === "POST") {
          if (!["start", "stop", "settings", "flatbed", "back"].includes(body.command)) return send({ error: "unknown command" }, 400);
          const { command, ...args } = body;
          for (const c of scanCmds) if (c.state === "queued" && (c.command === command || (["start", "stop"].includes(c.command) && ["start", "stop"].includes(command)))) { c.state = "failed"; c.error = "replaced by a newer command"; }
          scanCmds.push({ id: `sc${scanCmds.length + 1}`, command, args, by: ME, state: "queued", error: null, created_at: Date.now() });
          return send({ id: `sc${scanCmds.length}`, state: "queued" });
        }
        // ---- remote upload routes ----
        advanceUploads();
        if ((r = path.match(/^\/api\/batches\/(\w+)\/uploads$/))) {
          if (m === "PUT") {
            const name = url.searchParams.get("name") ?? "";
            if (!/\.(jpe?g|png|tiff?)$/i.test(name)) return send({ error: "only JPEG, PNG and TIFF files can be uploaded" }, 415);
            const u: Up = { id: `u${++upN}`, batch_id: r[1], name, bytes: size, at: Date.now(), state: "queued", photo_id: null, duplicate: false, error: null };
            uploads.push(u);
            return send({ id: u.id, state: "queued" });
          }
          return send({ uploads: uploads.filter((u) => u.batch_id === r![1]).reverse().map(({ at, retried, batch_id, ...u }) => ({ ...u, created_by: ME, created_at: at })) });
        }
        if (path === "/api/uploads/status") {
          const c = (s: string) => uploads.filter((u) => u.state === s).length;
          return send({ queued: c("queued"), processing: c("processing"), failed: c("failed") });
        }
        if ((r = path.match(/^\/api\/uploads\/(\w+)\/retry$/)) && m === "POST") {
          const u = uploads.find((x) => x.id === r![1]);
          if (!u || u.state !== "failed") return send({ error: "only a failed upload can be tried again" }, 409);
          Object.assign(u, { state: "queued", at: Date.now(), error: null, retried: true });
          return send({ id: u.id, state: "queued" });
        }
        if (path === "/api/upload-keys" && m === "GET") return send({ keys: keys.filter((k) => !k.off).reverse().map(({ off, ...k }) => ({ ...k, batch_title: batches.find((b) => b.id === k.batch_id)?.title })) });
        if (path === "/api/upload-keys" && m === "POST") {
          if (!body.label?.trim()) return send({ error: "invalid body" }, 400);
          const k = { id: `k${keys.length + 1}`, label: body.label.trim(), batch_id: body.batch_id, created_at: Date.now(), last_used_at: null };
          keys.push(k);
          return send({ ...k, key: "rk_mockKey" + Math.random().toString(36).slice(2, 14) });
        }
        if (path === "/api/scan-target") {
          if (m === "PUT") {
            if (body.batch_id !== null && !batches.some((b) => b.id === body.batch_id && b.id !== "unsorted")) return send({ error: "choose a batch first" }, 400);
            scanTarget = body.batch_id;
          }
          const b = batches.find((x) => x.id === scanTarget);
          return send({ batch_id: b?.id ?? null, title: b?.title ?? null, ...(m === "GET" ? { keys: stationKeys.filter((k) => !k.off).length } : {}) });
        }
        if (path === "/api/station-keys" && m === "GET") return send({ keys: stationKeys.filter((k) => !k.off).reverse().map(({ off, ...k }) => k) });
        if (path === "/api/station-keys" && m === "POST") {
          if (!body.label?.trim()) return send({ error: "invalid body" }, 400);
          const k = { id: `s${stationKeys.length + 1}`, label: body.label.trim(), created_at: Date.now(), last_used_at: null };
          stationKeys.push(k);
          return send({ ...k, key: "rs_mockKey" + Math.random().toString(36).slice(2, 14) });
        }
        if ((r = path.match(/^\/api\/station-keys\/(\w+)$/)) && m === "DELETE") {
          const k = stationKeys.find((x) => x.id === r![1] && !x.off);
          if (!k) return send({ error: "not found" }, 404);
          k.off = true;
          return send({ ok: true });
        }
        if ((r = path.match(/^\/api\/upload-keys\/(\w+)$/)) && m === "DELETE") {
          const k = keys.find((x) => x.id === r![1] && !x.off);
          if (!k) return send({ error: "not found" }, 404);
          k.off = true;
          return send({ ok: true });
        }
        // ---- "Adjust photo" (Adjust.tsx). Dev only: p5 is drawn with a strong magenta cast, like a 2000s print; its edited
        // copies are drawn without the cast and cropped. ?as=scanner is treated as Kat (confirmed in p1 and p5), ?as=member as
        // a member in none, plain / as the admin. Members can adjust only after the admin switch is on (Admin page).
        {
          const asP = new URL(String(req.headers.referer ?? "http://x/"), "http://x").searchParams.get("as");
          const cur = (pid: string) => { const l = photoEdits.get(pid) ?? []; const e = l[l.length - 1]; return e?.params ? e : null; };
          const baked = (pid: string) => { const e = cur(pid); return !!e && Date.now() - e.created_at > 3000; };
          const castSvg = (p: P, kind: string, edited: boolean) => {
            let s = svg(p, kind);
            if (p.id === "p5") s = s.replace(/fill="hsl\([^"]+\)"/, 'fill="#e2ddd5"');
            if (p.id === "p5" && !edited) s = s.replace(/(<svg[^>]*>)/, '$1<filter id="cast"><feColorMatrix type="matrix" values="1.12 0 0 0 0.02  0 0.72 0 0 0  0 0 1.04 0 0.02  0 0 0 1 0"/></filter><g filter="url(#cast)">').replace("</svg>", "</g></svg>");
            const c = edited ? cur(p.id)?.params?.crop : null;
            if (!c) return s;
            const [, W, H] = s.match(/<svg[^>]*width="([\d.]+)" height="([\d.]+)"/)!.map(Number);
            return s.replace(/width="[\d.]+" height="[\d.]+" viewBox="[^"]+"/, `width="${c.w * W}" height="${c.h * H}" viewBox="${c.x * W} ${c.y * H} ${c.w * W} ${c.h * H}"`);
          };
          if ((r = path.match(/^\/img\/(thumb|web)\/(p5|\w+)$/)) && (r[2] === "p5" || baked(r[2]))) {
            const p = photos.find((x) => x.id === r![2]);
            if (p) { res.setHeader("content-type", "image/svg+xml"); return res.end(castSvg(p, r[1], baked(p.id) && url.searchParams.get("base") !== "1")); }
          }
          if ((r = path.match(/^\/img\/edit\/(\w+)\/full$/))) {
            const p = photos.find((x) => x.id === r![1]);
            if (!p || !baked(p.id)) return send({ error: "not found" }, 404);
            const st = sens.has(p.id) ? "blocked" : egress(p.id, { share_id: null, purpose: "download", by: ME });
            if (st !== "allowed") return send({ error: st === "blocked" ? "someone in this photo does not allow it to leave" : "waiting for someone in this photo to allow it", state: st }, 403);
            res.setHeader("content-type", "image/svg+xml");
            return res.end(castSvg(p, "original", true));
          }
          const isAdmin = asP !== "scanner" && asP !== "member";
          if (path === "/api/adjust-setting") {
            if (m === "PUT") { if (!isAdmin) return send({ error: "forbidden" }, 403); adjustByPeople = !!body.by_people; }
            return send({ by_people: adjustByPeople });
          }
          if ((r = path.match(/^\/api\/photos\/(\w+)\/edits(\/revert)?$/))) {
            const p = photos.find((x) => x.id === r![1]);
            if (!p) return send({ error: "not found" }, 404);
            const kat = faces.some((f) => f.photo_id === p.id && f.person_id === "kat" && f.status === "confirmed");
            const can = !sens.has(p.id) && !hid.has(p.id) && !p.discarded && (isAdmin || (adjustByPeople && asP === "scanner" && kat));
            const confirmed = faces.filter((f) => f.photo_id === p.id && f.status === "confirmed").map((f) => ({ x: f.x, y: f.y, w: f.w, h: f.h, name: pname(f.person_id) }));
            const cuts = (c: any) => c && !isAdmin ? confirmed.filter((f) => f.x < c.x - 0.002 || f.y < c.y - 0.002 || f.x + f.w > c.x + c.w + 0.002 || f.y + f.h > c.y + c.h + 0.002) : [];
            const list = photoEdits.get(p.id) ?? photoEdits.set(p.id, []).get(p.id)!;
            const by = asP === "scanner" ? "Kat" : "Neil";
            if (m === "GET") {
              const c = cur(p.id);
              return send({ can_edit: can, why_not: can ? null : "Only the people in this photo and admins can edit it.", crop_guard: !isAdmin, faces: can ? confirmed : [], current: c, bake: c ? (baked(p.id) ? "ready" : "baking") : null,
                copies_v: p.copies_v + (baked(p.id) ? 1 : 0), edited: baked(p.id), history: [...list].reverse() });
            }
            if (!can) return send({ error: "Only the people in this photo and admins can edit it." }, 403);
            const crop = r[2] ? list.find((e) => e.id === body.to)?.params?.crop : body.params?.crop;
            if (JSON.stringify(crop) !== JSON.stringify(cur(p.id)?.params?.crop) && cuts(crop).length) return send({ error: `This crop would cut out ${cuts(crop).map((f) => f.name).join(" and ")}. Ask an admin if it should.` }, 400);
            if (list.filter((e) => e.by === by && Date.now() - e.created_at < 3600000).length >= 20) return send({ error: "That's 20 changes to this photo in an hour; try again later." }, 429);
            const id = `ed${Date.now()}`;
            if (r[2]) {
              const to = body.to ? list.find((e) => e.id === body.to) : null;
              if (body.to && !to) return send({ error: "not found" }, 404);
              list.push({ id, kind: "revert", params: to?.params ?? null, base: "enhanced", reverts_to: to?.id ?? null, by, created_at: Date.now() });
            } else {
              const params = { ...(body.params?.adjust && Object.keys(body.params.adjust).length ? { adjust: body.params.adjust } : {}), ...(body.params?.crop ? { crop: body.params.crop } : {}) };
              if (!Object.keys(params).length) return send({ error: "Nothing to save: use Back to the original to undo every change." }, 400);
              list.push({ id, kind: "edit", params, base: body.base ?? "enhanced", reverts_to: null, by, created_at: Date.now() });
            }
            p.copies_v++;
            return send({ id, bake: cur(p.id) ? "baking" : null });
          }
        }
        if ((r = path.match(/^\/img\/(thumb|web|original)\/(\w+)$/))) { // the original is drawn faded, like an untouched scan
          const p = photos.find((x) => x.id === r![2]);
          if (!p) return send({ error: "not found" }, 404);
          if (r[1] === "original" && url.searchParams.get("view") !== "1") {
            const st = egress(p.id, { share_id: null, purpose: "download", by: ME });
            if (st !== "allowed") return send({ error: st === "blocked" ? "someone in this photo does not allow it to leave" : "waiting for someone in this photo to allow it", state: st }, 403);
          }
          res.setHeader("content-type", r[1] === "original" && url.searchParams.get("view") !== "1" ? "image/jpeg" : "image/svg+xml");
          return res.end(keptOf.has(p.id) && r[1] !== "original" ? restoredSvg(p, r[1]) : svg(p, r[1]));
        }
        // ---- #7 restoration ----
        for (const x of restorations) if (x.status === "working" && Date.now() - x.at > 3000) x.status = "ready";
        const rview = (x: Rs) => { const p = photos.find((q) => q.id === x.photo_id)!; const up = x.request.fixes.includes("upscale") ? 2 : 1; return { ...x, created_by: ME, created_at: x.at, error: null, width: (p.sideways ? p.h : p.w) * up, height: (p.sideways ? p.w : p.h) * up, settings: x.status === "ready" || x.status === "kept" ? { v: 1, base: x.request.base } : null }; };
        if ((r = path.match(/^\/api\/photos\/(\w+)\/restore(?:\/(undo)|\/(\w+)\/(keep|discard))?$/))) {
          const pid = r[1], live = restorations.filter((x) => x.photo_id === pid && x.status !== "dropped").reverse();
          if (m === "GET") { const k = live.find((x) => x.id === keptOf.get(pid)), c = live.find((x) => x.status !== "kept"); return send({ kept: k ? rview(k) : null, candidate: c ? rview(c) : null, bw: isBw(pid), fixes: ["dust", "fade", "colorize", "upscale"] }); }
          if (r[2] === "undo") { if (!keptOf.has(pid)) return send({ error: "This photo already shows its plain copy." }, 409); restorations.find((x) => x.id === keptOf.get(pid))!.status = "dropped"; keptOf.delete(pid); photos.find((q) => q.id === pid)!.copies_v++; return send({ ok: true }); }
          if (r[4]) {
            const x = live.find((q) => q.id === r![3]);
            if (!x) return send({ error: "not found" }, 404);
            if (r[4] === "discard") { x.status = "dropped"; return send({ ok: true }); }
            if (x.status !== "ready") return send({ error: "This restoration is not ready to keep." }, 409);
            const old = keptOf.get(pid); if (old) restorations.find((q) => q.id === old)!.status = "dropped";
            x.status = "kept"; keptOf.set(pid, x.id); photos.find((q) => q.id === pid)!.copies_v++;
            return send({ ok: true });
          }
          if (body.fixes?.includes("colorize") && !isBw(pid)) return send({ error: "Colors can only be added to a black-and-white photo." }, 400);
          for (const x of live) if (x.status !== "kept") x.status = "dropped";
          const x: Rs = { id: `rs${restorations.length + 1}`, photo_id: pid, status: "working", request: { fixes: body.fixes ?? [], base: body.base ?? "enhanced", ...(Object.keys(body.adjust ?? {}).length ? { adjust: body.adjust } : {}) }, at: Date.now() };
          restorations.push(x);
          return send({ restoration: rview(x) });
        }
        if ((r = path.match(/^\/img\/restore\/(\w+)\/(before|after|full)$/))) {
          const x = restorations.find((q) => q.id === r![1]), p = x && photos.find((q) => q.id === x.photo_id);
          if (!p) return send({ error: "not found" }, 404);
          if (r[2] === "full" && (sens.has(p.id) || egress(p.id) !== "allowed")) return send({ error: "someone in this photo does not allow it to leave", state: "blocked" }, 403);
          res.setHeader("content-type", "image/svg+xml");
          return res.end(r[2] === "before" ? svg(p, "web") : restoredSvg(p, "web"));
        }
        // ---- #38 hygiene, #26 bulk apply ----
        if (path === "/api/hygiene" && m === "GET") return send(hygiene());
        if (path === "/api/hygiene/count" && m === "GET") { const h = hygiene(); return send({ places: h.places.length, people: h.people.length, total: h.places.length + h.people.length }); }
        if (path === "/api/hygiene/dismiss" && m === "POST") { dismissedPairs.add(pairK(body.kind, body.a, body.b)); return send({ ok: true }); }
        if ((r = path.match(/^\/api\/people\/(\w+)\/merge$/)) && m === "POST") {
          const from = people.find((x) => x.id === r![1]), into = people.find((x) => x.id === body.into && x.id !== r![1]);
          if (!from) return send({ error: "not found" }, 404);
          if (!into) return send({ error: "into must be another existing person" }, 400);
          if (linked(from.id) && linked(into.id)) return send({ error: "both people have their own sign-in, so they are not the same person" }, 409);
          for (const f of faces) if (f.person_id === from.id) f.person_id = into.id;
          for (const k of ["full_name", "relation_to_me", "birth_year", "death_year", "notes", "steward_email"] as const) if ((into as any)[k] == null) (into as any)[k] = (from as any)[k];
          for (const nck of [from.display_name, from.full_name, ...from.nicknames]) if (nck && ![into.display_name, into.full_name, ...into.nicknames].some((x) => norm(x) === norm(nck))) into.nicknames.push(nck);
          if (from.egress_pref != null || into.egress_pref != null) into.egress_pref = [prefOf(from), prefOf(into)].sort((x, y) => RANKP.indexOf(y) - RANKP.indexOf(x))[0];
          if (accounts[from.id]) { accounts[into.id] = accounts[from.id]; delete accounts[from.id]; }
          if (myPerson === from.id) myPerson = into.id;
          for (const nt of notes) if (nt.target_type === "person" && nt.target_id === from.id) nt.target_id = into.id;
          people.splice(people.indexOf(from), 1);
          return send(into);
        }
        if (path === "/api/photos/bulk" && m === "POST") {
          if (!Array.isArray(body.photo_ids) || !body.photo_ids.length) return send({ error: "invalid body" }, 400);
          if ((body.date_earliest || body.date_latest) && !(body.date_earliest && body.date_latest && body.date_earliest <= body.date_latest)) return send({ error: "a date range needs date_earliest and date_latest, in order" }, 400);
          return send(bulkApply(body));
        }
        // #1 item 4 batch date shift: moves unlocked shown dates by whole years as yours; undo once
        if (path === "/api/photos/shift-dates" && m === "POST") {
          const y = body.years;
          if (!Array.isArray(body.photo_ids) || !body.photo_ids.length || !Number.isInteger(y) || !y || Math.abs(y) > 100) return send({ error: "invalid body" }, 400);
          const skipped = { locked: 0, undated: 0 }, items: { made: As[]; old: [As, string, boolean][] }[] = [];
          const move = (d: string) => { const s = String(+d.slice(0, 4) + y).padStart(4, "0") + d.slice(4); return s.endsWith("-02-29") && new Date(`${s}T00:00:00Z`).getUTCDate() !== 29 ? s.slice(0, 8) + "28" : s; };
          for (const p of fronts().filter((q) => body.photo_ids.includes(q.id))) {
            const ends = (["date_earliest", "date_latest"] as const).map((f) => [f, best(p, f)] as const).filter(([, a]) => a);
            if (ends.some(([, a]) => a!.locked)) { skipped.locked++; continue; }
            if (!ends.length) { skipped.undated++; continue; }
            const it = { made: [] as As[], old: [] as [As, string, boolean][] };
            for (const [f, a] of ends) {
              for (const x of asr.filter((x) => x.photo_id === p.id && x.field === f && ((x.source === "user" && x.status !== "superseded") || x.pending))) { it.old.push([x, x.status, x.pending]); x.status = "superseded"; x.pending = false; }
              it.made.push(put(p.id, f, move(a!.value), "user", { locked: true }));
            }
            items.push(it);
          }
          if (!items.length) return send({ shifted: 0, skipped, shift_id: null });
          const id = `sh${shifts.size + 1}`;
          shifts.set(id, { items, undone: false });
          return send({ shifted: items.length, skipped, shift_id: id });
        }
        if ((r = path.match(/^\/api\/photos\/shift-dates\/(\w+)\/undo$/)) && m === "POST") {
          const sh = shifts.get(r[1]);
          if (!sh) return send({ error: "not found" }, 404);
          if (sh.undone) return send({ error: "already undone" }, 409);
          sh.undone = true;
          const go = sh.items.filter((it) => it.made.every((a) => best(fronts().find((p) => p.id === a.photo_id)!, a.field) === a));
          for (const it of go) { for (const a of it.made) a.status = "superseded"; for (const [a, st, pend] of it.old) { a.status = st; a.pending = pend; } }
          return send({ undone: go.length, skipped: sh.items.length - go.length });
        }
        // ---- the scroll feed (#/feed): the Worker's ranking (scroll.ts), simplified; a cursor is "<scroll>:<offset>" ----
        if (path === "/api/scroll/seen" && m === "POST") {
          if (!Array.isArray(body.photo_ids) || !body.photo_ids.length || body.photo_ids.length > 50) return send({ error: "invalid body" }, 400);
          for (const id of body.photo_ids) scrollSeen.set(id, Date.now());
          return send({ ok: true });
        }
        if (path === "/api/scroll" && m === "GET") {
          const meP = myPerson ?? "otto"; // the dev user is not linked to a person: rank as Otto
          const near = (x: string) => {
            const out = new Set<string>();
            for (const l of links) {
              if (l.kind === "spouse" && (l.a === x || l.b === x)) out.add(l.a === x ? l.b : l.a);
              if (l.kind === "parent" && l.a === x) out.add(l.b);
              if (l.kind === "parent" && l.b === x) { out.add(l.a); for (const s of links) if (s.kind === "parent" && s.a === l.a) out.add(s.b); }
            }
            out.delete(x);
            return out;
          };
          const close = near(meP), wider = new Set([...close].flatMap((c) => [...near(c)]).filter((x) => x !== meP && !close.has(x)));
          const cur = url.searchParams.get("cursor");
          let key: string, at = 0;
          if (cur) { [key] = cur.split(":"); at = Number(cur.split(":")[1]); if (!scrollSnaps.has(key)) return send({ error: "bad cursor" }, 400); }
          else {
            const tier = (p: P) => {
              const ps = faces.filter((f) => f.photo_id === p.id && f.status === "confirmed").map((f) => f.person_id!);
              return ps.includes(meP) ? 3 : ps.some((x) => close.has(x)) ? 2 : ps.some((x) => wider.has(x)) ? 1 : 0;
            };
            const score = (p: P) => {
              const t = tier(p), help = sens.has(p.id) ? 0 : (counts(p).unidentified_count > 0 ? 1 : 0) + (dateLabel(p) ? 0 : 1);
              const busy = Math.min(10, comments.filter((c) => c.photo === p.id).length + reactions.filter((x) => x.photo === p.id).length) * 3;
              return t * 100 + busy + help * (t ? 10 : 20);
            };
            key = `s${scrollSnaps.size + 1}`;
            scrollSnaps.set(key, fronts().filter((p) => !((scrollSeen.get(p.id) ?? 0) > Date.now() - 3 * 86_400_000))
              .map((p) => [p, score(p)] as const).sort((a, b) => b[1] - a[1] || a[0].id.localeCompare(b[0].id)).map(([p]) => p.id));
          }
          const snap = scrollSnaps.get(key)!;
          const skipped = (k: string) => (skips.get(k) ?? 0) > Date.now();
          const card = (p: P) => {
            const fs = faces.filter((f) => f.photo_id === p.id), x = pub(p);
            const crop = (f: Fc) => ({ face_id: f.id, photo_id: p.id, copies_v: p.copies_v, rotation: p.rotation, x: f.x, y: f.y, w: f.w, h: f.h });
            const sg = fs.filter((f) => f.status === "suggested" && !skipped(`face:${f.id}`)).sort((a, b) => (b.match_score ?? 0) - (a.match_score ?? 0))[0];
            const uk = fs.find((f) => f.status === "unknown" && !f.manual && !skipped(`face:${f.id}`));
            const cs = comments.filter((c) => c.photo === p.id).sort((a, b) => b.created_at - a.created_at);
            const rs = reactions.filter((y) => y.photo === p.id);
            return {
              id: p.id, copies_v: p.copies_v, rotation: p.rotation, width: x.width, height: x.height, caption: x.caption, date_label: x.date_label, sensitive: sens.has(p.id),
              people: [...new Map(fs.filter((f) => f.status === "confirmed").sort((a, b) => a.x - b.x).map((f) => [f.person_id!, { id: f.person_id!, name: pname(f.person_id) }])).values()],
              reactions: EMOJIS.map((e) => ({ emoji: e, count: rs.filter((y) => y.emoji === e).length, mine: rs.some((y) => y.emoji === e && y.who === ME) })).filter((y) => y.count),
              comments: { count: cs.length, newest: cs[0] ? { author_name: cs[0].author_name ?? cs[0].author.split("@")[0], text: plainMentions(cs[0].text), created_at: cs[0].created_at, mine: cs[0].author === ME } : null },
              question: sens.has(p.id) ? null : sg ? { kind: "face", face: crop(sg), person: { id: sg.person_id, name: pname(sg.person_id) } }
                : !dateLabel(p) && !skipped(`date:${p.id}`) ? { kind: "date" } : uk ? { kind: "who", face: crop(uk) } : null,
            };
          };
          const page = snap.slice(at, at + 10).map((id) => photos.find((p) => p.id === id)!).filter((p) => p && fronts().includes(p));
          return send({ photos: page.map(card), next: at + 10 < snap.length ? `${key}:${at + 10}` : null, emojis: EMOJIS });
        }
        // ---- family extras: pets, family tree, comments, voice review ----
        if (path === "/api/pets" && m === "GET") return send({ pets: pets.map(petOut) });
        if (path === "/api/pets" && m === "POST") {
          if (!String(body.name ?? "").trim()) return send({ error: "invalid body" }, 400);
          const x = { id: `pt${pets.length + 1}`, name: body.name.trim(), species: body.species ?? null, birth_year: body.birth_year ?? null, death_year: body.death_year ?? null, notes: body.notes ?? null };
          pets.push(x);
          return send(petOut(x));
        }
        if ((r = path.match(/^\/api\/pets\/(\w+)$/))) {
          const x = pets.find((q) => q.id === r![1]);
          if (!x) return send({ error: "not found" }, 404);
          if (m === "GET") return send({ pet: petOut(x), photos: petTags.filter((t) => t.pet === x.id).map((t) => photos.find((p) => p.id === t.photo)!).map((p) => ({ id: p.id, copies_v: p.copies_v, rotation: p.rotation, sensitive: sens.has(p.id) })) });
          if (m === "PATCH") { for (const k of ["name", "species", "birth_year", "death_year", "notes"] as const) if (body[k] !== undefined) (x as any)[k] = body[k] === "" ? null : body[k]; return send(petOut(x)); }
          if (m === "DELETE") { pets.splice(pets.indexOf(x), 1); for (let i = petTags.length - 1; i >= 0; i--) if (petTags[i].pet === x.id) petTags.splice(i, 1); return send({ ok: true }); }
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)\/pets(?:\/(\w+))?$/))) {
          const p = photos.find((q) => q.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          const mini = (x: { id: string; name: string; species: string | null }) => ({ id: x.id, name: x.name, species: x.species });
          const tagged = () => petTags.filter((t) => t.photo === p.id).map((t) => mini(pets.find((q) => q.id === t.pet)!));
          if (r[2] && m === "PUT") { if (!pets.some((q) => q.id === r![2])) return send({ error: "not found" }, 404); if (!petTags.some((t) => t.photo === p.id && t.pet === r![2])) petTags.push({ photo: p.id, pet: r[2] }); return send({ pets: tagged() }); }
          if (r[2] === "dismiss" && m === "POST") { petDismissed.add(p.id); return send({ ok: true }); }
          if (r[2] && m === "DELETE") { const i = petTags.findIndex((t) => t.photo === p.id && t.pet === r![2]); if (i >= 0) petTags.splice(i, 1); return send({ pets: tagged() }); }
          if (!r[2] && m === "GET") {
            const now = tagged();
            const tags: string[] = (best(p, "tags")?.value ?? []).map((x: string) => x.toLowerCase());
            const animal = ["dog", "cat"].find((a) => tags.includes(a));
            let suggestion: any = null;
            if (animal && !now.length && !petDismissed.has(p.id)) { const same = pets.filter((q) => q.species === animal); suggestion = { animal, pets: (same.length ? same : pets).map(mini) }; }
            return send({ pets: now, suggestion });
          }
        }
        if ((r = path.match(/^\/api\/people\/(\w+)\/family(?:\/(parent|child|spouse)\/(\w+))?$/))) {
          const id = r[1];
          if (!people.some((q) => q.id === id)) return send({ error: "not found" }, 404);
          if (r[2] && m === "DELETE") {
            const [a, b] = r[2] === "parent" ? [r[3], id] : r[2] === "child" ? [id, r[3]] : [id, r[3]];
            const i = links.findIndex((l) => l.kind === (r![2] === "spouse" ? "spouse" : "parent") && ((l.a === a && l.b === b) || (r![2] === "spouse" && l.a === b && l.b === a)));
            if (i >= 0) links.splice(i, 1);
          }
          if (!r[2] && m === "POST") {
            if (!["parent", "child", "spouse"].includes(body.relation) || !people.some((q) => q.id === body.person_id) || body.person_id === id) return send({ error: "invalid body" }, 400);
            const [a, b] = body.relation === "parent" ? [body.person_id, id] : body.relation === "child" ? [id, body.person_id] : [id, body.person_id];
            if (!links.some((l) => l.kind === (body.relation === "spouse" ? "spouse" : "parent") && l.a === a && l.b === b)) links.push({ kind: body.relation === "spouse" ? "spouse" : "parent", a, b, source: "user" });
          }
          if (m === "GET" || m === "POST" || m === "DELETE") return send(familyOf(id));
        }
        if (path === "/api/gedcom/preview" && m === "POST") {
          if (typeof body.text !== "string" || !body.text.trim()) return send({ error: "that does not look like a family tree file" }, 400);
          const kat = people.find((q) => q.id === "kat")!;
          return send({
            families: 2, warnings: ["One date could not be read and was left out."],
            individuals: [
              { xref: "@I1@", name: "Kathleen Anne Smith", sex: "F", birth_year: 1968, death_year: null, matches: [{ person_id: kat.id, display_name: kat.display_name, full_name: kat.full_name, birth_year: kat.birth_year, death_year: null, reasons: ["same first name", "same birth year"] }] },
              { xref: "@I2@", name: "Harold Smith", sex: "M", birth_year: 1940, death_year: 2011, matches: [] },
              { xref: "@I3@", name: "Dorothy Smith", sex: "F", birth_year: 1943, death_year: null, matches: [] },
            ],
          });
        }
        if (path === "/api/gedcom/import" && m === "POST") {
          const c = body.choices ?? {};
          const vals = Object.values(c) as any[];
          return send({ created: vals.filter((v) => v === "new").length, linked: vals.filter((v) => v && typeof v === "object").length, relationships: 2, skipped: vals.filter((v) => v === "skip").length });
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)\/comments(?:\/(\w+)(\/note)?)?$/))) {
          const p = photos.find((q) => q.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          const out = (c: Cm) => ({ id: c.id, author: c.author, author_name: c.author_name, text: c.text, created_at: c.created_at, noted: c.noted, mine: c.author === ME });
          if (!r[2] && m === "GET") {
            const rs = reactions.filter((x) => x.photo === p.id);
            return send({ visitor_comments: vcom.filter((c) => c.photo_id === p.id && !c.removed).map(vout), comments: comments.filter((c) => c.photo === p.id).map(out), emojis: EMOJIS, reactions: EMOJIS.map((e) => ({ emoji: e, list: rs.filter((x) => x.emoji === e) })).filter((x) => x.list.length).map((x) => ({ emoji: x.emoji, count: x.list.length, mine: x.list.some((y) => y.who === ME), names: x.list.map((y) => y.name) })) });
          }
          if (!r[2] && m === "POST") {
            const t = String(body.text ?? "").trim();
            if (!t || plainMentions(t).length > 1000 || t.length > 2000) return send({ error: "invalid body" }, 400);
            const known = members().map((x) => x.id);
            const kept = [...new Set([...t.matchAll(MENTION)].map((x) => Number(x[2])))].filter((id) => known.includes(id)).slice(0, 10);
            const text = t.replace(MENTION, (x, l: string, id: string) => (kept.includes(Number(id)) ? x : `@${l}`));
            const c: Cm = { id: `c${++cn}`, photo: p.id, author: ME, author_name: "Neil", text, created_at: Date.now(), noted: false };
            comments.push(c);
            return send(out(c));
          }
          const c = comments.find((x) => x.id === r![2] && x.photo === p.id);
          if (r[2] && !c) return send({ error: "not found" }, 404);
          if (c && !r[3] && m === "DELETE") { comments.splice(comments.indexOf(c), 1); return send({ ok: true }); }
          if (c && r[3] && m === "POST") {
            const line = `${c.author_name ?? c.author} said: ${c.text}`;
            const next = p.note ? `${p.note}\n${line}` : line;
            if (next.length > 2000) return send({ error: "the note would be too long" }, 409);
            c.noted = true;
            setNote(p, next);
            return send({ note: p.note, note_status: p.note_status });
          }
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)\/reactions$/)) && m === "POST") {
          const p = photos.find((q) => q.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          if (!EMOJIS.includes(body.emoji)) return send({ error: "invalid body" }, 400);
          const i = reactions.findIndex((x) => x.photo === p.id && x.emoji === body.emoji && x.who === ME);
          if (i >= 0) reactions.splice(i, 1); else reactions.push({ photo: p.id, emoji: body.emoji, who: ME, name: "Neil" });
          const rs = reactions.filter((x) => x.photo === p.id);
          return send({ reactions: EMOJIS.map((e) => ({ emoji: e, list: rs.filter((x) => x.emoji === e) })).filter((x) => x.list.length).map((x) => ({ emoji: x.emoji, count: x.list.length, mine: x.list.some((y) => y.who === ME), names: x.list.map((y) => y.name) })) });
        }
        if (path === "/api/voice-review" && m === "GET") {
          const b = url.searchParams.get("batch");
          const list = fronts().filter((p) => !b || p.batch_id === b).slice(0, 40).map((p) => {
            const q = ((best(p, "open_questions")?.value ?? []) as string[]).find((x) => !(p.note ?? "").includes(`Q: ${x}`)) ?? null;
            return { id: p.id, copies_v: p.copies_v, rotation: p.rotation, width: p.sideways ? p.h : p.w, height: p.sideways ? p.w : p.h, sensitive: sens.has(p.id), caption: best(p, "caption")?.value ?? null, question: q, note: p.note ?? null };
          });
          return send({ photos: list.sort((x, y) => Number(!!y.question) - Number(!!x.question)) });
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)\/note\/append$/)) && m === "POST") {
          const p = photos.find((q) => q.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          const t = String(body.text ?? "").trim();
          if (!t || t.length > 1000) return send({ error: "invalid body" }, 400);
          const next = p.note ? `${p.note}\n${t}` : t;
          if (next.length > 2000) return send({ error: "the note is full" }, 409);
          setNote(p, next);
          return send({ note: p.note, note_status: p.note_status });
        }
        // ---- M5 routes ----
        if (path === "/api/places" && m === "GET")
          return send({ places: [...places].sort((a, b) => Number(!a.name) - Number(!b.name) || (a.name ?? "").localeCompare(b.name ?? "") || (a.city ?? "").localeCompare(b.city ?? "")).map(placeOut) });
        if (path === "/api/events" && m === "GET")
          return send({ events: [...events].sort((a, b) => Number(!a.date_earliest) - Number(!b.date_earliest) || (a.date_earliest ?? "").localeCompare(b.date_earliest ?? "") || a.name.localeCompare(b.name)).map(eventOut) });
        if ((path === "/api/places" || path === "/api/events") && m === "POST") {
          const type = path === "/api/places" ? "place" : "event", t = Date.now();
          const r: any = type === "place"
            ? { id: `pl${++recN}`, name: null, aliases: [], address: null, city: null, state: null, country: null, notes: null, status: "confirmed", created_by: ME, created_at: t, updated_at: t }
            : { id: `ev${++recN}`, name: null, aliases: [], date_earliest: null, date_latest: null, place_id: null, notes: null, status: "confirmed", created_by: ME, created_at: t, updated_at: t };
          const err = editRecord(r, body, type === "place" ? PLACE_KEYS : EVENT_KEYS, type);
          if (err) return send({ error: err }, 400);
          (type === "place" ? places : events).push(r);
          return send(type === "place" ? placeDetail(r) : eventDetail(r));
        }
        if ((r = path.match(/^\/api\/(place|event)s\/(\w+)(\/merge)?$/))) {
          const type = r[1], list: any[] = type === "place" ? places : events;
          const rec = list.find((x) => x.id === r![2]);
          if (!rec) return send({ error: "not found" }, 404);
          const out = (x: any) => send(type === "place" ? placeDetail(x) : eventDetail(x));
          if (!r[3] && m === "GET") return out(rec);
          if (!r[3] && m === "PATCH") {
            const err = editRecord(rec, body, type === "place" ? PLACE_KEYS : EVENT_KEYS, type);
            if (err) return send({ error: err }, 400);
            for (const p of linkedTo(type, rec.id)) p.stale = true;
            return out(rec);
          }
          if (r[3] && m === "POST") {
            const into = list.find((x) => x.id === body.into && x.id !== rec.id);
            if (!into) return send({ error: `into must be another existing ${type}` }, 400);
            for (const a of asr) if (a.field === type && a.ref === rec.id) a.ref = into.id;
            for (const nt of notes) if (nt.target_type === type && nt.target_id === rec.id) nt.target_id = into.id;
            if (type === "place") {
              for (const e of events) if (e.place_id === rec.id) e.place_id = into.id;
              for (const b of batches) if (b.priors?.place?.place_id === rec.id) b.priors.place.place_id = into.id;
            }
            for (const a of [rec.name, ...rec.aliases]) if (a && norm(a) !== norm(into.name) && !into.aliases.some((x: string) => norm(x) === norm(a))) into.aliases.push(a);
            for (const k of type === "place" ? ["address", "city", "state", "country", "notes"] : ["date_earliest", "date_latest", "place_id", "notes"]) if (into[k] == null && rec[k] != null) into[k] = rec[k];
            into.status = "confirmed"; into.updated_at = Date.now();
            list.splice(list.indexOf(rec), 1);
            return out(into);
          }
        }
        if (path === "/api/notes" && m === "POST") {
          if (!["batch", "person", "place", "event"].includes(body.target_type) || typeof body.text !== "string" || !body.text.trim() || body.text.length > 2000) return send({ error: "invalid body" }, 400);
          if (!target(body.target_type, body.target_id)) return send({ error: "not found" }, 404);
          const nt: Nt = { id: `n${notes.length + 1}`, target_type: body.target_type, target_id: body.target_id, text: body.text.trim(), status: "parsing", proposals: null, accepted: null, created_by: ME, created_at: Date.now(), applied_by: null, applied_at: null, parseAt: Date.now() + 4000, people: [], photos: new Map() };
          notes.push(nt);
          return send(noteOut(nt));
        }
        if (path === "/api/notes" && m === "GET") {
          const tt = url.searchParams.get("target_type"), ti = url.searchParams.get("target_id");
          if (!tt || !ti) return send({ error: "target_type and target_id are required" }, 400);
          return send({ notes: notes.filter((x) => x.target_type === tt && x.target_id === ti).sort((a, b) => b.created_at - a.created_at).map(noteOut) });
        }
        if ((r = path.match(/^\/api\/notes\/(\w+)(\/apply)?$/))) {
          const nt = notes.find((x) => x.id === r![1]);
          if (!nt) return send({ error: "not found" }, 404);
          if (!r[2] && m === "GET") return send(noteDetail(nt));
          if (r[2] && m === "POST") {
            if (nt.status !== "ready") return send({ error: "this note is not waiting for confirmation" }, 409);
            const acc = body.accept;
            if (!Array.isArray(acc) || new Set(acc).size !== acc.length || !acc.every((i: any) => Number.isInteger(i) && i >= 0 && i < (nt.proposals?.length ?? 0))) return send({ error: "invalid body" }, 400);
            const err = applyNote(nt, acc);
            if (err) return send({ error: err }, err.startsWith("proposal") ? 400 : 409);
            return send(noteDetail(nt));
          }
        }
        // ---- #39 overnight check, #12 look-alike photos, #31 memories ----
        if (path === "/api/backfill" && m === "GET") { const rs = runs(); return send({ window: "1:00–6:00 am", last: rs[0], runs: rs }); }
        if (path === "/api/backfill/fixes" && m === "GET") {
          const run = url.searchParams.get("run"), ph = url.searchParams.get("photo");
          return send({ fixes: fixes.filter((x) => !x.reverted_at && (run ? x.run_id === run : ph ? x.photo_id === ph : false)).map(fixOut) });
        }
        if (path === "/api/backfill/revert" && m === "POST") {
          const hit = fixes.filter((x) => !x.reverted_at && (body.all || (body.run_id && x.run_id === body.run_id) || (Array.isArray(body.photo_ids) && body.photo_ids.includes(x.photo_id))));
          for (const x of hit) x.reverted_at = Date.now();
          return send({ reverted: hit.length });
        }
        if (path === "/api/scenes" && m === "GET") return send({ total: scenes.length, suggestions: scenes.map((s) => ({ photo: img(photos.find((p) => p.id === s.photo_id)!), from: img(photos.find((p) => p.id === s.from_id)!), field: s.field, value: s.value, label: s.label, current: s.current, score: s.score })) });
        if (path === "/api/scenes/count" && m === "GET") return send({ count: scenes.length });
        if (path === "/api/duplicates" && m === "GET") { const l = livePairs(); return send({ total: l.length, pairs: l.map(dupOut) }); }
        if (path === "/api/duplicates/count" && m === "GET") return send({ count: livePairs().length });
        if (path === "/api/duplicates/resolve" && m === "POST") {
          const i = dupPairs.findIndex((d) => [d.a, d.b].sort().join() === [body.a, body.b].sort().join());
          if (i < 0 || !["keep", "both", "different"].includes(body.action) || (body.action === "keep" && body.keep !== body.a && body.keep !== body.b)) return send({ error: "invalid body" }, 400);
          dupPairs.splice(i, 1);
          if (body.action === "keep") { const other = body.keep === body.a ? body.b : body.a; hid.set(other, { by: ME, at: Date.now() }); return send({ ok: true, hidden: other, copied: { date: 0, place: 0, event: 0, description: 0, person: 0 }, conflicts: 0 }); }
          return send({ ok: true });
        }
        if ((path === "/api/scenes/accept" || path === "/api/scenes/dismiss") && m === "POST") {
          const i = scenes.findIndex((s) => s.photo_id === body.photo_id && s.from_id === body.from_id && s.field === body.field);
          if (i >= 0) scenes.splice(i, 1);
          return send({ ok: true });
        }
        if (path === "/api/memories" && m === "GET") return send({ memories: albums.filter((a) => a.kind === "memory").map((a) => { const ps = albumPhotos(a.id)!; return { id: a.id, title: a.title, intro: a.intro ?? null, photo_count: ps.length, cover: ps[0] ? img(ps[0]) : null }; }) });
        if (path === "/api/memories/refresh" && m === "POST") return send({ queued: true });
        // ---- M4 routes ----
        if (path === "/api/albums" && m === "GET") {
          const batchAlbums = batches.map((b) => ({ b, ps: albumPhotos(`batch:${b.id}`)! })).filter((x) => x.ps.length)
            .map(({ b, ps }) => ({ id: `batch:${b.id}`, title: b.title, kind: "batch", batch_id: b.id, photo_count: ps.length, cover: img(ps[0]), updated_at: b.created_at }));
          const manual = albums.map((a) => { const ps = albumPhotos(a.id)!; return { id: a.id, title: a.title, kind: a.kind ?? "manual", intro: a.intro ?? null, batch_id: null, photo_count: ps.length, cover: ps[0] ? img(ps[0]) : null, updated_at: a.updated_at }; });
          return send({ albums: [...manual, ...batchAlbums].sort((a, b) => b.updated_at - a.updated_at) });
        }
        if (path === "/api/albums" && m === "POST") {
          if (!body.title?.trim()) return send({ error: "title required" }, 400);
          const a: Al = { id: `al${++alN}`, title: body.title.trim(), photo_ids: [...new Set<string>(body.photo_ids ?? [])].filter((x) => fronts().some((p) => p.id === x)).slice(0, 2000), created_at: Date.now(), updated_at: Date.now() };
          albums.push(a);
          return send({ album: albumHead(a.id) });
        }
        if ((r = decodeURIComponent(path).match(/^\/api\/albums\/([\w:]+)(\/photos)?$/))) {
          const id = r[1], ps = albumPhotos(id);
          if (!ps) return send({ error: "not found" }, 404);
          const a = albums.find((x) => x.id === id);
          if (!r[2] && m === "GET") return send({ album: albumHead(id), photos: ps.map((p) => ({ ...pub(p), egress: egress(p.id) })) });
          if (!a) return send({ error: "batch albums follow their batch" }, 400);
          a.updated_at = Date.now();
          if (!r[2] && m === "PATCH") { a.title = body.title?.trim() || a.title; return send({ album: albumHead(id) }); }
          if (!r[2] && m === "DELETE") { for (const s of shares.filter((x) => x.target_type === "album" && x.target_id === id)) s.revoked_at ??= Date.now(); albums.splice(albums.indexOf(a), 1); return send({ ok: true }); }
          if (r[2] && m === "POST") {
            const ids: string[] = body.photo_ids ?? [];
            if (body.remove) { const before = a.photo_ids.length; a.photo_ids = a.photo_ids.filter((x) => !ids.includes(x)); return send({ count: before - a.photo_ids.length, photo_count: a.photo_ids.length }); }
            const add = [...new Set(ids)].filter((x) => !a.photo_ids.includes(x) && fronts().some((p) => p.id === x)).slice(0, Math.max(0, 2000 - a.photo_ids.length));
            a.photo_ids.push(...add);
            return send({ count: add.length, photo_count: a.photo_ids.length });
          }
        }
        if (path === "/api/shares" && m === "POST") {
          if (!(body.target_type === "album" ? albumPhotos(String(body.target_id)) : body.target_type === "photo" && fronts().some((p) => p.id === body.target_id))) return send({ error: "unknown target" }, 400);
          const s: Sh = { id: `sh${shares.length + 1}`, target_type: body.target_type, target_id: body.target_id, allow_download: !!body.allow_download && !String(body.target_id).startsWith("gallery:"), expires_at: Date.now() + (body.expires_days ?? 30) * 86400000, revoked_at: null, created_by: ME, created_at: Date.now(), view_count: 0, last_viewed_at: null, allow_comments: body.allow_comments !== false };
          shares.push(s);
          // the mock has no public page, so creating a link stands in for its first view: pending photos ask their people
          for (const p of s.target_type === "album" ? albumPhotos(s.target_id) ?? [] : photos.filter((x) => x.id === s.target_id)) egress(p.id, { share_id: s.id, purpose: "share", by: ME });
          return send({ share: shareView(s), url: `http://localhost/s/mock${Math.random().toString(36).slice(2, 12)}` });
        }
        if (path === "/api/shares" && m === "GET") {
          const tt = url.searchParams.get("target_type"), ti = url.searchParams.get("target_id");
          return send({ shares: shares.filter((s) => (!tt || s.target_type === tt) && (!ti || s.target_id === ti)).sort((a, b) => b.created_at - a.created_at).map(shareView) });
        }
        if ((r = path.match(/^\/api\/shares\/(\w+)\/(visitor-comments(\/remove)?|comments)$/))) {
          const s = shares.find((x) => x.id === r![1]);
          if (!s) return send({ error: "not found" }, 404);
          if (r[2] === "comments" && m === "PATCH") { s.allow_comments = !!body.allow_comments; return send({ allow_comments: s.allow_comments }); }
          if (r[2] === "visitor-comments" && m === "GET")
            return send({ allow_comments: s.allow_comments, can_manage: s.created_by === ME, comments: vcom.filter((c) => c.share_id === s.id && !c.removed).sort((a, b) => b.created_at - a.created_at).map(vout) });
          if (r[3] && m === "POST") return send(vremove(vcom.filter((c) => c.share_id === s.id && !c.removed), !!body.drop_confirmed));
        }
        if ((r = path.match(/^\/api\/share-comments\/(\w+)\/remove$/)) && m === "POST") {
          const c = vcom.find((x) => x.id === r![1] && !x.removed);
          return c ? send(vremove([c], !!body.drop_confirmed)) : send({ error: "not found" }, 404);
        }
        if (path === "/api/share-comments/undo" && m === "POST") {
          const cs = vcom.filter((c) => c.removed === body.removal_id);
          if (!cs.length) return send({ error: "not found" }, 404);
          for (const [id, w] of withdrawn) if (w.removal === body.removal_id) { Object.assign(asr.find((a) => a.id === id)!, w.prev); withdrawn.delete(id); }
          for (const c of cs) c.removed = null;
          return send({ restored: cs.length });
        }
        if ((r = path.match(/^\/api\/shares\/(\w+)\/revoke$/)) && m === "POST") {
          const s = shares.find((x) => x.id === r![1]);
          if (!s) return send({ error: "not found" }, 404);
          s.revoked_at ??= Date.now();
          return send({ ok: true });
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)\/egress$/))) {
          if (!photos.some((p) => p.id === r![1])) return send({ error: "not found" }, 404);
          if (m === "PUT") {
            const k = `${r[1]}|${body.person_id}`;
            if (body.decision == null) overrides.delete(k);
            else {
              overrides.set(k, body.decision);
              for (const q of requests.filter((x) => x.photo_id === r![1] && x.person_id === body.person_id && x.status === "pending")) q.status = body.decision === "allow" ? "approved" : "denied";
            }
          }
          return send(egressView(r[1]));
        }
        if (path === "/api/requests" && m === "GET")
          return send({ requests: openRequests().map((q) => ({ id: q.id, photo: img(photos.find((p) => p.id === q.photo_id)!), person: { id: q.person_id, name: pname(q.person_id) }, purpose: q.purpose, share_title: q.share_id ? shareTitle(shares.find((s) => s.id === q.share_id)!) : null, requested_by: q.requested_by, from: pname(logins.find((a) => a.email === q.requested_by)?.person ?? null) ?? q.requested_by, created_at: q.created_at })) });
        if (path === "/api/requests/bulk" && m === "POST") {
          const done: string[] = [], skipped: { id: string; error: string }[] = [];
          for (const id of body.ids) {
            const q = requests.find((x) => x.id === id);
            if (!q) { skipped.push({ id, error: "not found" }); continue; }
            if (q.status !== "pending") { skipped.push({ id, error: "already decided" }); continue; }
            if (body.decision === "approve" && !openRequests().includes(q)) { skipped.push({ id, error: "no longer waiting" }); continue; }
            q.status = body.decision === "approve" ? "approved" : "denied";
            overrides.set(`${q.photo_id}|${q.person_id}`, body.decision === "approve" ? "allow" : "deny");
            done.push(id);
          }
          return send({ done, skipped });
        }
        if ((r = path.match(/^\/api\/requests\/(\w+)$/)) && m === "POST") {
          const q = requests.find((x) => x.id === r![1] && x.status === "pending");
          if (!q) return send({ error: "not found" }, 404);
          q.status = body.decision === "approve" ? "approved" : "denied";
          overrides.set(`${q.photo_id}|${q.person_id}`, body.decision === "approve" ? "allow" : "deny");
          return send({ ok: true });
        }
        // #40 Home: what's new (everything in the mock counts as "this week"); GET /api/attention is with the help queues below
        if (path === "/api/home" && m === "GET") {
          const live = fronts().sort((a, b) => b.ready_at - a.ready_at);
          const named = people.map((pe) => ({ id: pe.id, name: pe.display_name, photos: new Set(faces.filter((f) => f.person_id === pe.id && f.status === "confirmed").map((f) => f.photo_id)).size })).filter((x) => x.photos).sort((a, b) => b.photos - a.photos).slice(0, 3);
          return send({
            name: people.find((x) => x.id === myPerson)?.display_name ?? null, added: live.length, recent: live.slice(0, 8).map((p) => ({ ...img(p), sensitive: sens.has(p.id) })),
            enriched: live.filter((p) => p.enriched_at).length, named,
            places: places.slice(-2).map(({ id, name, city, state }) => ({ id, name, city, state })), events: events.slice(-1).map(({ id, name }) => ({ id, name })),
            notes: notes.filter((x) => x.status === "applied").slice(-2).map((x) => ({ id: x.id, text: x.text, target_type: x.target_type, target_id: x.target_id, photos: x.photos.size })),
          });
        }
        // who the mock signs you in as: open the app at /?as=member (a member who never scanned), /?as=scanner (a member who
        // has scanned) or plain / (the admin). Read from the page's address, which the browser sends as the Referer.
        const as = new URL(String(req.headers.referer ?? "http://x/"), "http://x").searchParams.get("as");
        // the quick start tour, kept per mock sign-in (/, ?as=member, ?as=scanner) until the dev server restarts
        const tour = tours.get(as ?? "") ?? { shown: 0, done: false };
        tours.set(as ?? "", tour);
        if (path === "/api/me") return send({ email: ME, role: as === "member" || as === "scanner" ? "member" : "admin", has_scanned: as !== "member", show_tour: !tour.done && tour.shown < 3 });
        if (path === "/api/tour/shown" && m === "POST") { tour.shown++; return send({ ok: true }); }
        if (path === "/api/tour/done" && m === "POST") { tour.done = true; return send({ ok: true }); }
        if (path === "/api/members" && m === "GET") return send({ members: members() });
        if ((r = path.match(/^\/api\/photos\/(\w+)\/caption\/(history|restore)$/))) {
          if (as === "member" || as === "scanner") return send({ error: "only an admin can see or restore earlier captions" }, 403);
          const p = photos.find((x) => x.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          const hs = capHist.get(p.id) ?? [];
          if (r[2] === "history" && m === "GET") return send({ history: hs.map((h, i) => ({ ...h, current: i === hs.length - 1 && best(p, "caption")?.source === "user" })).reverse() });
          if (r[2] === "restore" && m === "POST") {
            const h = hs.find((x) => x.id === body.assertion_id);
            if (!h) return send({ error: "not a caption of this photo" }, 400);
            if (best(p, "caption")?.source === "user" && best(p, "caption")?.value === h.caption) return send({ caption: h.caption, unchanged: true });
            p.facts = [...(p.facts ?? []).filter((a: any) => a.field !== "caption"), { field: "caption", value: h.caption, source: "user", locked: true }];
            pushCaption(p.id, h.caption, "Neil");
            return send({ caption: h.caption });
          }
        }
        if (path === "/api/hidden") return send({ photos: photos.filter((p) => hid.has(p.id) && !p.discarded).map((p) => ({ ...pub(p), hidden_by: hid.get(p.id)!.by, hidden_at: hid.get(p.id)!.at })) });
        if ((r = path.match(/^\/api\/photos\/(\w+)\/(hide|unhide|sensitive)$/)) && (m === "POST" || m === "DELETE")) {
          const id = r[1], act = r[2];
          if (!photos.some((x) => x.id === id)) return send({ error: "not found" }, 404);
          if (act === "hide") hid.set(id, { by: ME, at: Date.now() });
          else if (act === "unhide") hid.delete(id);
          else if (m === "POST") sens.set(id, { by: ME, at: Date.now() });
          else sens.delete(id);
          return send({ privacy: privacyOf(id) });
        }
        if (path === "/api/notify" && (m === "GET" || m === "PUT")) {
          if (m === "PUT") for (const k of Object.keys(notify)) if (typeof body[k] === "boolean") (notify as any)[k] = body[k];
          return send({ sending: false, prefs: notify });
        }
        if (path === "/api/push/key") return send({ key: null }); // phone notifications not set up in the mock
        if ((path === "/api/push/subscribe" || path === "/api/push/unsubscribe") && m === "POST") return send({ ok: true });
        if (path === "/api/notify/preview") return send({ subject: "Someone wants to share a photo of you", text: "Hi,\n\nSal would like to share a photo you are in.\nOpen Recollect to say yes or no:\nhttps://recollect.example/#/review/requests\n" });
        if (path === "/api/feedback" && m === "POST") {
          const text = typeof body.body === "string" ? body.body.trim() : "";
          if (!["bug", "idea"].includes(body.kind) || !text || text.length > 4000) return send({ error: "invalid body" }, 400);
          const f: Fb = { id: `fb${feedback.length + 1}`, kind: body.kind, body: text, page: /^#\/\S{0,200}$/.test(body.page ?? "") ? body.page : null, author_email: ME, created_at: Date.now(), status: "new", issue_url: null, handled_by: null, handled_at: null };
          feedback.push(f);
          return send({ id: f.id });
        }
        if (path === "/api/admin/feedback" && m === "GET")
          return send({ feedback: [...feedback.filter((f) => f.status === "new").sort((a, b) => b.created_at - a.created_at), ...feedback.filter((f) => f.status !== "new").sort((a, b) => b.handled_at! - a.handled_at!)], github: true });
        if ((r = path.match(/^\/api\/admin\/feedback\/(\w+)\/(file|dismiss)$/)) && m === "POST") {
          const f = feedback.find((x) => x.id === r![1] && x.status === "new");
          if (!f) return send({ error: "not found" }, 404);
          if (r[2] === "file" && (!String(body.title ?? "").trim() || !String(body.body ?? "").trim())) return send({ error: "invalid body" }, 400);
          Object.assign(f, { status: r[2] === "file" ? "filed" : "dismissed", issue_url: r[2] === "file" ? `https://github.com/iamneilroberts/recollect/issues/${++issueN}` : null, handled_by: ME, handled_at: Date.now() });
          return send(r[2] === "file" ? { issue_url: f.issue_url } : { ok: true });
        }
        if (path.startsWith("/api/admin/")) {
          const peopleList = () => people.map((x) => ({ id: x.id, display_name: x.display_name, steward_email: x.steward_email ?? null, linked_email: users.find((u) => u.person_id === x.id)?.email ?? null }));
          const uview = (u: typeof users[number]) => ({ ...u, person_name: people.find((x) => x.id === u.person_id)?.display_name ?? null });
          const sync = () => { for (const k of Object.keys(accounts)) delete accounts[k]; for (const u of users) if (u.person_id && u.email !== ME) accounts[u.person_id] = u.email; };
          if (path === "/api/admin/users" && m === "GET") return send({ users: users.map(uview), people: peopleList() });
          if (path === "/api/admin/users" && m === "POST") {
            const email = String(body.email ?? "").trim().toLowerCase();
            if (!/^\S+@\S+\.\S+$/.test(email) || !["admin", "member"].includes(body.role)) return send({ error: "enter an email and a role" }, 400);
            if (users.some((u) => u.email === email)) return send({ error: "that person already has an account" }, 409);
            if (body.person_id && users.some((u) => u.person_id === body.person_id)) return send({ error: "that person is already linked to someone" }, 409);
            const u = { email, role: body.role as string, person_id: (body.person_id ?? null) as string | null, created_at: Date.now() };
            users.push(u); sync();
            return send({ user: uview(u) });
          }
          if ((r = path.match(/^\/api\/admin\/users\/([^/]+)$/))) {
            const email = decodeURIComponent(r[1]), u = users.find((x) => x.email === email);
            if (!u) return send({ error: "not found" }, 404);
            if (m === "PATCH") {
              if (body.role && body.role !== "admin" && u.role === "admin" && users.filter((x) => x.role === "admin").length < 2) return send({ error: "there must be at least one admin" }, 409);
              if (body.person_id && users.some((x) => x !== u && x.person_id === body.person_id)) return send({ error: "that person is already linked to someone else" }, 409);
              if (body.role) u.role = body.role;
              if (body.person_id !== undefined) u.person_id = body.person_id;
              sync();
              return send({ user: uview(u) });
            }
            if (m === "DELETE") {
              if (email === ME) return send({ error: "you can't remove yourself" }, 400);
              users.splice(users.indexOf(u), 1); sync();
              return send({ ok: true });
            }
          }
        }
        if (path === "/api/users/me" && m === "GET") return send({ email: "neil@example.com", role: as === "member" || as === "scanner" ? "member" : "admin", person_id: myPerson });
        if (path === "/api/users/me" && m === "PATCH") { myPerson = body.person_id ?? null; return send({ person_id: myPerson }); }
        if (path === "/api/people" && m === "GET") return send([...people].sort((a, b) => a.display_name.localeCompare(b.display_name)).map(prow));
        if (path === "/api/people" && m === "POST") { const x: Pe = { id: `pe${people.length + 1}`, display_name: body.display_name, full_name: null, nicknames: [], relation_to_me: body.relation_to_me ?? null, birth_year: body.birth_year ?? null, death_year: null, notes: null }; people.push(x); return send(x); }
        if ((r = path.match(/^\/api\/people\/(\w+)\/cover$/)) && m === "PUT") {
          const pe = people.find((x) => x.id === r![1]);
          if (!pe) return send({ error: "not found" }, 404);
          pe.cover_face_id = body.face_id;
          return send({ cover_face_id: pe.cover_face_id });
        }
        if ((r = path.match(/^\/api\/people\/(\w+)$/))) {
          const x = people.find((q) => q.id === r![1]);
          if (!x) return send({ error: "not found" }, 404);
          if (m === "PATCH") {
            if (typeof body.steward_email === "string") {
              body.steward_email = body.steward_email.trim().toLowerCase();
              if (!users.some((u) => u.email === body.steward_email)) return send({ error: "steward must be a member" }, 400);
            }
            Object.assign(x, body);
            return send(x);
          }
          const eg = { egress_pref: x.egress_pref ?? null, effective_pref: prefOf(x), steward_email: x.steward_email ?? null, can_edit_egress: true };
          const pf = (st: string) => faces.filter((f) => f.person_id === x.id && f.status === st);
          const byTime = (a: Fc, b: Fc) => mid(photos.find((p) => p.id === a.photo_id)!) - mid(photos.find((p) => p.id === b.photo_id)!);
          return send({ ...x, ...eg, confirmed: pf("confirmed").sort(byTime).map(tile), suggested: pf("suggested").map(tile) });
        }
        if (path === "/api/faces/bulk" && m === "POST") {
          for (const f of faces.filter((q) => body.face_ids.includes(q.id) && (q.status === "suggested" || q.status === "auto"))) {
            if (body.action === "confirm") f.status = "confirmed";
            else { f.rejected.add(f.person_id!); f.status = "unknown"; f.person_id = null; f.match_score = null; f.match_basis = null; }
          }
          return send({ ok: true });
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)\/faces$/)) && m === "POST") { // a face placed by hand, always named
          let pid = body.person_id;
          if (!pid) { const x: Pe = { id: `pe${people.length + 1}`, full_name: null, nicknames: [], death_year: null, notes: null, display_name: body.person.display_name, relation_to_me: body.person.relation_to_me ?? null, birth_year: body.person.birth_year ?? null }; people.push(x); pid = x.id; }
          const f: Fc = { id: `m${faces.length + 1}x${Date.now() % 1000}`, photo_id: r[1], x: body.x, y: body.y, w: body.w, h: body.h, ux: body.x, uy: body.y, uw: body.w, uh: body.h, status: "confirmed", person_id: pid, match_score: null, match_basis: null, rejected: new Set(), manual: 1 };
          faces.push(f);
          return send({ face: { id: f.id, status: "confirmed", person_id: pid, manual: 1 } });
        }
        if ((r = path.match(/^\/api\/faces\/(\w+)$/)) && m === "POST") {
          const f = faces.find((q) => q.id === r![1]);
          if (!f) return send({ error: "not found" }, 404);
          if (body.expect !== undefined && body.expect !== f.status) return send({ error: "someone just answered this one", status: f.status }, 409);
          const reset = () => { f.status = "unknown"; f.person_id = null; f.match_score = null; f.match_basis = null; };
          const a = body.action;
          if (a === "confirm") { f.status = "confirmed"; f.person_id = body.person_id; f.match_basis = null; }
          else if (a === "new_person") { const x: Pe = { id: `pe${people.length + 1}`, full_name: null, nicknames: [], death_year: null, notes: null, display_name: body.person.display_name, relation_to_me: body.person.relation_to_me ?? null, birth_year: body.person.birth_year ?? null }; people.push(x); f.status = "confirmed"; f.person_id = x.id; f.match_basis = null; }
          else if (a === "reject") { if (f.person_id) f.rejected.add(f.person_id); reset(); }
          else if (a === "ignore") { reset(); f.status = "ignored"; }
          else if (a === "clear" && f.manual) faces.splice(faces.indexOf(f), 1);
          else if (a === "unignore" || a === "clear") reset();
          else return send({ error: "bad action" }, 400);
          return send({ ok: true, face: { id: f.id, status: f.status, person_id: f.person_id } });
        }
        if (path === "/api/review") {
          const list = toNameFronts().filter((p) => counts(p).unidentified_count > 0).sort((a, b) => counts(b).unidentified_count - counts(a).unidentified_count || b.ready_at - a.ready_at).map(pub);
          return send({ photos: list, totals: { photos: list.length, unidentified: facesToName(), auto: faces.filter((f) => f.status === "auto").length, requests: openRequests().length } });
        }
        // auto-tags: every suggestion scores 0.55 + a little; the level flips them between suggested and auto
        if (path === "/api/auto" && m === "GET") {
          const open = faces.filter((f) => f.status === "suggested" || f.status === "auto");
          const groups = people.map((pe) => ({ id: pe.id, display_name: pe.display_name, relation_to_me: pe.relation_to_me, faces: faces.filter((f) => f.status === "auto" && f.person_id === pe.id).map(tile) })).filter((g) => g.faces.length);
          return send({ threshold: autoLevel, min_samples: 3, min_margin: 0.05, scores: open.map((f) => f.match_score!).sort((a, b) => b - a), people: groups });
        }
        // ---- unknown-face groups (issue #9) ----
        const liveGroups = () => {
          const by = new Map<string, Fc[]>();
          for (const f of faces) { const g = faceGroup.get(f.id); if (g && f.status === "unknown") by.set(g, [...(by.get(g) ?? []), f]); }
          return [...by].filter(([, fs]) => fs.length >= 2).sort(([, a], [, b]) => b.length - a.length)
            .map(([id, fs]) => ({ id, size: fs.length, faces: fs.map((f) => { const { year_lo: _a, year_hi: _b, match_score: _c, match_basis: _d, ...t } = tile(f); return t; }) }));
        };
        const groupTotals = () => {
          const gs = liveGroups();
          return { groups: gs.length, grouped_faces: gs.reduce((t, g) => t + g.size, 0), to_name: facesToName() };
        };
        if (path === "/api/face-groups/count") return send(groupTotals());
        if (path === "/api/face-groups/singles") {
          const grouped = new Set(liveGroups().flatMap((g: any) => g.faces.map((f: any) => f.face_id)));
          const shown = new Set(fronts().map((p) => p.id));
          return send({ faces: faces.filter((f) => f.status === "unknown" && shown.has(f.photo_id) && !grouped.has(f.id)).map(tile) });
        }
        if (path === "/api/face-groups" && m === "GET") {
          const one = url.searchParams.get("group"), preview = url.searchParams.get("preview") === "1";
          const gs = liveGroups().filter((g) => !one || g.id === one).map((g) => (preview ? { ...g, faces: g.faces.slice(0, 1) } : g));
          return send({ groups: gs, totals: groupTotals() });
        }
        if (path === "/api/face-groups/name" && m === "POST") {
          let pid: string = body.person_id;
          if (!pid) { const x: Pe = { id: `pe${people.length + 1}`, full_name: null, nicknames: [], death_year: null, notes: null, display_name: body.person.display_name.trim(), relation_to_me: body.person.relation_to_me ?? null, birth_year: body.person.birth_year ?? null }; people.push(x); pid = x.id; }
          let named = 0;
          for (const f of faces.filter((q) => body.face_ids.includes(q.id) && ["unknown", "suggested", "auto"].includes(q.status) && !q.manual && !q.rejected.has(pid))) {
            Object.assign(f, { status: "confirmed", person_id: pid, match_basis: null });
            faceGroup.delete(f.id);
            named++;
          }
          for (const f of faces.filter((q) => (body.not_ids ?? []).includes(q.id))) {
            f.rejected.add(pid);
            faceGroup.delete(f.id);
            if (f.person_id === pid && f.status !== "confirmed") Object.assign(f, { status: "unknown", person_id: null, match_score: null, match_basis: null });
          }
          return send({ person_id: pid, named, skipped: body.face_ids.length - named });
        }
        // ---- help queues (lane I) ----
        {
          const shown = fronts().filter((p) => !sens.has(p.id)); // the feed and Home counts skip hidden and sensitive photos
          const photoOf = (p: P) => { const x = pub(p); return { id: p.id, copies_v: p.copies_v, rotation: p.rotation, width: x.width, height: x.height }; };
          const accName = (email: string | null) => (email ? pname(logins.find((a) => a.email === email)?.person ?? null) ?? email : null);
          const forMe = (q: Qn) => q.status === "open" && (q.ask_to === ME || (q.ask_to === null && q.asked_by !== ME)) && shown.some((p) => p.id === q.photo_id);
          const aiQs = shown.flatMap((p) => { const v = best(p, "open_questions")?.value; return (Array.isArray(v) ? v : []).filter((t: string) => !(p.note ?? "").includes(`Q: ${t}`)).map((t: string) => ({ p, t })); });
          const missing = (p: P, f: "date" | "place") => (f === "date" ? !best(p, "date_earliest") && !best(p, "date_latest") : !best(p, "place"));
          const changeCards = () => {
            const out = new Map<string, any>();
            for (const p of shown) for (const c of pendingOf(p)) {
              const key = `change:${p.id}:${c.field.startsWith("date_") ? "date" : c.field}`;
              if (!out.has(key)) out.set(key, { kind: "change", key, photo: photoOf(p), changes: [] });
              out.get(key).changes.push({ ...c, photo_id: p.id, confidence: asr.find((a) => a.id === c.assertion_id)!.confidence });
            }
            return [...out.values()];
          };
          if (path === "/api/home/notices" && m === "GET") {
            const items = [
              // an admin's own and stewarded requests only, as on the server
              ...openRequests().filter((q) => q.person_id === myPerson || people.find((x) => x.id === q.person_id)?.steward_email === ME).map((q) => ({ kind: "request", id: q.id, photo: img(photos.find((p) => p.id === q.photo_id)!), person: { id: q.person_id, name: pname(q.person_id) }, purpose: q.purpose, share_title: q.share_id ? shareTitle(shares.find((s) => s.id === q.share_id)!) : null, requested_by: q.requested_by, from: accName(q.requested_by), created_at: q.created_at })),
              ...questions.filter((q) => forMe(q) && !((skips.get(`q:${q.id}`) ?? 0) > Date.now())).map((q) => ({ kind: "question", id: q.id, photo: img(photos.find((p) => p.id === q.photo_id)!), text: q.text, from: accName(q.asked_by), created_at: q.created_at })),
            ].sort((a, b) => b.created_at - a.created_at).map((x) => ({ ...x, new: x.created_at > homeSeen }));
            return send({ seen: homeSeen, items });
          }
          if (path === "/api/home/notices/seen" && m === "POST") { homeSeen = Math.max(homeSeen, Math.min(body.at, Date.now())); return send({ ok: true }); }
          if (path === "/api/activity" && m === "GET") return send({ seen: actSeen, items: activity(), next: null });
          if (path === "/api/activity/count" && m === "GET") return send({ unread: activity().filter((i) => i.unread).length });
          if (path === "/api/activity/seen" && m === "POST") { actSeen = Math.max(actSeen, Math.min(body.at, Date.now())); return send({ ok: true }); }
          if (path === "/api/attention") {
            const dup = hygiene();
            const n = {
              asked: questions.filter(forMe).length, requests: openRequests().length,
              faces: facesToName(), changes: changeCards().length,
              basics: shown.filter((p) => missing(p, "date") || missing(p, "place")).length, questions: aiQs.length,
              duplicates: dup.places.length + dup.people.length,
            };
            const cards = [
              { kind: "asked", title: "Answer family questions", count: n.asked, href: "#/feed/questions", sub: "Someone asked you about a photo" },
              { kind: "requests", title: "Allow sharing", count: n.requests, href: "#/review/requests", sub: "Someone asked to share a photo" },
              { kind: "faces", title: "Name faces", count: n.faces, href: "#/feed/faces", sub: "Who is in these photos?" },
              { kind: "changes", title: "Check AI guesses", count: n.changes, href: "#/feed/changes", sub: "Recollect thinks it found a better answer" },
              { kind: "basics", title: "Add dates and places", count: n.basics, href: "#/feed/basics", sub: "Photos with no date or place yet" },
              { kind: "questions", title: "Answer photo questions", count: n.questions, href: "#/feed/questions", sub: "Things Recollect wondered about" },
              { kind: "duplicates", title: "Possible duplicates", count: n.duplicates, href: "#/tidy", sub: "Places or people that may be the same" },
              { kind: "same_print", title: "Same print scanned twice?", count: livePairs().length, href: "#/review/duplicates", sub: "Two scans that look alike" },
            ];
            return send({ cards: cards.filter((c) => c.count > 0) });
          }
          if (path === "/api/feed" && m === "GET") {
            const kind = url.searchParams.get("kind") ?? "all";
            const live = liveGroups();
            const inGroup = new Set(live.flatMap((g) => g.faces.map((f) => f.face_id)));
            const crop = (f: Fc) => { const p = photos.find((x) => x.id === f.photo_id)!; return { face_id: f.id, photo_id: p.id, copies_v: p.copies_v, rotation: p.rotation, x: f.x, y: f.y, w: f.w, h: f.h }; };
            const onShown = (f: Fc) => shown.some((p) => p.id === f.photo_id);
            const mixed = (lists: any[][]) => { const out: any[] = []; for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]); return out; };
            const build: Record<string, () => any[]> = {
              questions: () => [
                ...questions.filter(forMe).map((q) => ({ kind: "question", key: `q:${q.id}`, photo: photoOf(photos.find((p) => p.id === q.photo_id)!), question: { id: q.id, text: q.text, from: accName(q.asked_by), to_me: q.ask_to === ME } })),
                ...aiQs.map(({ p, t }) => ({ kind: "question", key: `aiq:${p.id}:${t.length}`, photo: photoOf(p), question: { id: null, text: t, from: null, to_me: false } })),
              ],
              faces: () => mixed([
                faces.filter((f) => f.status === "suggested" && onShown(f)).sort((a, b) => (b.match_score ?? 0) - (a.match_score ?? 0))
                  .map((f) => ({ kind: "face", mode: "suggested", key: `face:${f.id}`, photo: photoOf(photos.find((p) => p.id === f.photo_id)!), face: crop(f), person: { id: f.person_id, name: pname(f.person_id) } })),
                live.map((g) => ({ kind: "face", mode: "group", key: `group:${g.id}`, photo: photoOf(photos.find((p) => p.id === g.faces[0].photo_id)!), face: g.faces[0], group: { id: g.id, size: g.size, faces: g.faces.slice(0, 12) } })),
                faces.filter((f) => f.status === "unknown" && !f.manual && onShown(f) && !inGroup.has(f.id))
                  .map((f) => ({ kind: "face", mode: "single", key: `face:${f.id}`, photo: photoOf(photos.find((p) => p.id === f.photo_id)!), face: crop(f) })),
              ]),
              changes: changeCards,
              basics: () => (["date", "place"] as const).flatMap((field) => {
                const byBatch = new Map<string, P[]>();
                for (const p of shown) if (missing(p, field)) byBatch.set(p.batch_id, [...(byBatch.get(p.batch_id) ?? []), p]);
                return [...byBatch].flatMap(([bid, ps]) => {
                  const runs: P[][] = [];
                  for (const p of ps.sort((a, b) => a.seq - b.seq)) { const run = runs[runs.length - 1]; if (run && p.seq - run[run.length - 1].seq <= 4 && run.length < 12) run.push(p); else runs.push([p]); }
                  const b = batches.find((x) => x.id === bid)!;
                  return runs.map((run) => ({ kind: "basics", key: `basics:${field}:${run[0].id}`, field, photo: photoOf(run[0]), batch: { id: bid, title: b.title, missing: ps.length }, photos: run.map(photoOf) }));
                });
              }).sort((a, b) => b.batch.missing - a.batch.missing || b.photos.length - a.photos.length),
            };
            if (kind !== "all" && !build[kind]) return send({ error: "unknown kind" }, 400);
            const bat = url.searchParams.get("batch"); // a goal's link: one batch's faces or basics
            if (bat !== null && kind !== "faces" && kind !== "basics") return send({ error: "batch works with faces or basics" }, 400);
            const now = Date.now();
            const lists = (kind === "all" ? Object.keys(build) : [kind]).map((k) => build[k]().filter((c) => !((skips.get(c.key) ?? 0) > now) && (bat === null || photos.find((p) => p.id === c.photo.id)?.batch_id === bat)));
            return send({ cards: mixed(lists).slice(0, 30) });
          }
          if (path === "/api/goals" && m === "GET") {
            const bid = url.searchParams.get("batch_id");
            const list = goals.filter((g) => (bid ? g.batch_id === bid : g.done_at === null || g.done_at > Date.now() - 7 * 86_400_000)).map(goalOut);
            return send({ goals: list.sort((a, b) => Number(a.done_at !== null) - Number(b.done_at !== null)) });
          }
          if (path === "/api/goals" && m === "POST") {
            if (!batches.some((b) => b.id === body.batch_id)) return send({ error: "not found" }, 404);
            if (!["faces", "dates", "places"].includes(body.kind)) return send({ error: "invalid body" }, 400);
            if (goals.some((g) => g.batch_id === body.batch_id && g.kind === body.kind && g.done_at === null)) return send({ error: "This batch already has that goal." }, 409);
            { const t = goalOut({ id: "", batch_id: body.batch_id, kind: body.kind, created_by: ME, created_at: 0, done_at: null }); if (t.total > 0 && t.done >= t.total) return send({ error: "Already done" }, 409); }
            const g: Goal = { id: `g${goals.length + 1}x${Date.now() % 1000}`, batch_id: body.batch_id, kind: body.kind, created_by: ME, created_at: Date.now(), done_at: null };
            goals.push(g);
            return send(goalOut(g));
          }
          if ((r = path.match(/^\/api\/goals\/(\w+)$/)) && m === "DELETE") {
            const i = goals.findIndex((g) => g.id === r![1]);
            if (i < 0) return send({ error: "not found" }, 404);
            goals.splice(i, 1);
            return send({ ok: true });
          }
          if (path === "/api/feed/skip" && m === "POST") { skips.set(body.key, Date.now() + 3 * 86_400_000); return send({ ok: true }); }
          const stats = (tz: number) => {
            const DAY = 86_400_000, shift = tz * 60_000, today = Math.floor((Date.now() - shift) / DAY), mine = helpLog.filter((h) => h.email === ME);
            const by: Record<string, number> = { face: 0, change: 0, question: 0, date: 0, place: 0 };
            for (const h of mine) if (Math.floor((h.at - shift) / DAY) === today) by[h.kind] += h.n;
            const days = new Set(mine.map((h) => Math.floor((h.at - shift) / DAY)));
            let streak = 0;
            for (let d = days.has(today) ? today : today - 1; days.has(d); d--) streak++;
            return { today: { total: Object.values(by).reduce((a, b) => a + b, 0), ...by }, streak, family_week: helpLog.filter((h) => h.at > Date.now() - 7 * DAY).reduce((t, h) => t + h.n, 0) };
          };
          if (path === "/api/help/stats") return send(stats(Number(url.searchParams.get("tz") ?? 0)));
          if (path === "/api/help/log" && m === "POST") { helpLog.push({ email: ME, kind: body.kind, n: body.n, at: Date.now() }); return send(stats(body.tz ?? 0)); }
          // kudos: the family's week, badges
          const BADGE = {
            first_face: { id: "first_face", title: "First face", about: "Named a face for the first time" },
            detective: { id: "detective", title: "Detective", about: "Answered a question that had waited more than 30 days" },
            time_traveller: { id: "time_traveller", title: "Time traveler", about: "Dated photos from 5 different decades" },
          };
          const earnedAt = Date.now() - 2 * 86_400_000;
          if (path === "/api/kudos" && m === "GET") {
            const kat = accName("kat@example.com")!, sal = accName("milo@example.com")!, me = accName(ME)!.split("@")[0];
            const mine = helpLog.filter((h) => h.email === ME).reduce((t, h) => t + h.n, 0);
            return send({
              week: {
                from: Date.now() - 3 * 86_400_000, to: Date.now() + 4 * 86_400_000,
                totals: { faces: 48 + mine, dates: 12, places: 9, questions: 3 },
                categories: [
                  { id: "keeper", title: "Memory keeper", people: [{ name: kat, n: 21 }] },
                  { id: "faces", title: "Faces named", people: [{ name: kat, n: 30, fresh: 12 }, { name: me, n: 15 + mine, fresh: 2 }, { name: sal, n: 3, fresh: 3 }] },
                  { id: "dates", title: "Dates added", people: [{ name: kat, n: 4, fresh: 2 }, { name: sal, n: 2, fresh: 0 }] },
                  { id: "places", title: "Places added", people: [{ name: sal, n: 3, fresh: 1 }] },
                  { id: "questions", title: "Questions answered", people: [{ name: kat, n: 2 }, { name: me, n: 1 }] },
                ],
                solved: { name: kat, days: 45 },
              },
              badges: [{ ...BADGE.first_face, earned_at: earnedAt, new: !badgeSeen }],
            });
          }
          if (path === "/api/kudos/seen" && m === "POST") { if ((body.badges ?? []).includes("first_face")) badgeSeen = true; return send({ ok: true }); }
          // the leaderboard (fictional helpers): in faces, 11 people above me so my place shows under the top 10
          if (path === "/api/leaderboard" && m === "GET") {
            const period = url.searchParams.get("period") ?? "week", k = period === "week" ? 1 : period === "month" ? 4 : 20;
            const rank = (rows: [string, number, string?][]) => {
              const s = rows.map(([name, n, detail]) => ({ name, score: n * k, detail: detail ?? null, you: name === "You" })).sort((a, b) => b.score - a.score);
              return s.map((e) => ({ ...e, person_id: null, rank: 1 + s.findIndex((x) => x.score === e.score), name: e.you ? "neil" : e.name }));
            };
            const cat = (id: string, title: string, about: string, rows: [string, number, string?][]) => {
              const all = rank(rows);
              return { id, title, about, people: all.length, top: all.filter((e) => e.rank <= 10), you: all.find((e) => e.you) ?? null };
            };
            return send({
              period, from: 0,
              categories: [
                cat("faces", "Faces named", "Every face you name helps everyone find photos of that person. A face you name from memory counts 3 points; a yes to a suggestion counts 1.",
                  [["Kat", 34, "20 faces · 7 from memory"], ["Sal", 30], ["Otto", 28], ["Nell", 25], ["Bea", 22], ["Ella", 20], ["Ivy", 18], ["Ada", 15], ["Max", 12], ["Leo", 12], ["Joy", 9], ["You", 3, "3 faces"]]),
                cat("dates", "Dates and places", "Dates and places put photos on the family's timeline and map. One for a photo that had none counts 3 points; anything else you add or say yes to counts 1.",
                  [["Sal", 14, "3 dates · 2 places"], ["You", 9, "3 dates"], ["Kat", 9]]),
                cat("questions", "Questions answered", "Each answer settles something the family, or Recollect, wondered about a photo. One point per answer to someone else's question.", [["Kat", 2], ["You", 1]]),
                cat("captions", "Captions", "A caption keeps the story behind a photo for everyone who sees it later. One point per photo you write a caption for.", [["Otto", 4]]),
                cat("talk", "Comments and reactions", "Comments and reactions keep the family talking about the photos. One point per photo you comment on, and one per photo you react to.",
                  [["Nell", 12, "comments on 4 photos · reactions on 8 photos"], ["You", 6, "comments on 2 photos · reactions on 4 photos"], ["Bea", 5]]),
                cat("scans", "Photos added", "Every photo you upload or scan is one more the family can see and help with. One point per photo.", [["You", 40], ["Sal", 12]]),
              ],
              badges: {
                earned: [{ ...BADGE.first_face, earned_at: earnedAt }],
                next: [
                  { id: "streak_7", title: "Seven days", about: "Helped out 7 days in a row", have: 4, need: 7 },
                  { id: "time_traveller", ...BADGE.time_traveller, have: 2, need: 5 },
                  { id: "faces_100", title: "100 faces", about: "Named or confirmed 100 faces", have: 3, need: 100 },
                  { ...BADGE.detective, have: 0, need: 1 },
                ],
              },
            });
          }
          if (path === "/api/leaderboard/strip" && m === "GET")
            return send({
              best: { id: "dates", title: "Dates and places", rank: 2, score: 9 }, ever: true, next: null,
              card: { id: "faces", title: "Faces named", top: [{ rank: 1, name: "Kat", person_id: null, score: 34, detail: null, you: false }, { rank: 2, name: "Sal", person_id: null, score: 30, detail: null, you: false }, { rank: 3, name: "Otto", person_id: null, score: 28, detail: null, you: false }, { rank: 12, name: "neil", person_id: null, score: 3, detail: null, you: true }] },
              moved: { id: "dates", title: "Dates and places", rank: 2, was: 4 },
            });
          if ((r = path.match(/^\/api\/people\/(\w+)\/badges$/))) {
            const list = r[1] === "kat" ? [BADGE.first_face, BADGE.detective, BADGE.time_traveller] : r[1] === "sal" ? [BADGE.first_face] : [];
            return send({ badges: list.map((b) => ({ ...b, earned_at: earnedAt })) });
          }
          if (path === "/api/questions/recipients") return send({ recipients: logins.filter((a) => a.email !== ME).map((a) => ({ email: a.email, name: pname(a.person) })) });
          if (path === "/api/questions" && m === "POST") {
            const text = String(body.text ?? "").replace(/\s+/g, " ").trim();
            if (!text || !shown.some((p) => p.id === body.photo_id)) return send({ error: "invalid body" }, 400);
            const q: Qn = { id: `q${questions.length + 1}`, photo_id: body.photo_id, text, asked_by: ME, ask_to: body.to ?? null, status: "open", answer: null, answered_by: null, created_at: Date.now(), answered_at: null };
            questions.push(q);
            return send(q);
          }
          if ((r = path.match(/^\/api\/photos\/(\w+)\/questions$/))) {
            const list = questions.filter((q) => q.photo_id === r![1]).sort((a, b) => Number(a.status === "answered") - Number(b.status === "answered") || b.created_at - a.created_at);
            return send({ questions: list.map((q) => ({ ...q, asked_by_name: accName(q.asked_by), ask_to_name: accName(q.ask_to), answered_by_name: accName(q.answered_by) })) });
          }
          if ((r = path.match(/^\/api\/photos\/(\w+)\/answer$/)) && m === "POST") {
            const p = shown.find((x) => x.id === r![1]);
            const answer = String(body.answer ?? "").replace(/\s+/g, " ").trim();
            if (!p || !answer) return send({ error: "invalid body" }, 400);
            const q = body.question_id ? questions.find((x) => x.id === body.question_id && x.photo_id === p.id) : null;
            if (body.question_id && !q) return send({ error: "not found" }, 404);
            const note = `${p.note ? p.note + "\n" : ""}Q: ${q ? q.text : body.question} A: ${answer}`;
            if (note.length > 2000) return send({ error: "the photo's note is full" }, 409);
            setNote(p, note);
            const first = !q || q.status === "open";
            if (q && first) Object.assign(q, { status: "answered", answer, answered_by: ME, answered_at: Date.now() });
            return send({ ok: true, note, first });
          }
        }
        if (path === "/api/auto/level" && m === "PUT") {
          autoLevel = body.threshold;
          for (const f of faces.filter((q) => q.status === "suggested" || q.status === "auto")) f.status = autoLevel !== null && f.match_score! >= autoLevel ? "auto" : "suggested";
          return send({ threshold: autoLevel, auto: faces.filter((f) => f.status === "auto").length });
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)$/)) && m === "GET") {
          const p = photos.find((x) => x.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          const bk = photos.find((q) => q.back_of === p.id && !q.discarded);
          const sf = p.back_suggest ? photos.find((q) => q.id === p.back_suggest) : undefined;
          return send({ privacy: privacyOf(p.id), photo: pub(p), back: bk ? pub(bk) : null, suggested_front: sf ? pub(sf) : null, assertions: p.facts ?? [], year_lo: p.year, year_hi: p.year, faces: faces.filter((f) => f.photo_id === p.id).map(fview), starred: stars.has(p.id), shown: shownOf(p), pending: pendingOf(p), enrich: { status: p.enrich_status ?? null, enriched_at: p.enriched_at ?? null, stale: !!p.stale }, auto_fixes: fixes.filter((x) => x.photo_id === p.id && !x.reverted_at).map(fixOut), credits: creditsOf(p) }); // same shape as the Worker
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)\/star$/)) && m === "PUT") {
          if (!photos.some((x) => x.id === r![1])) return send({ error: "not found" }, 404);
          if (body.starred) stars.add(r[1]); else stars.delete(r[1]);
          return send({ starred: !!body.starred });
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)\/fields$/)) && m === "PATCH") {
          const p = photos.find((x) => x.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          if (!FIELDS.includes(body.field)) return send({ error: `unknown field ${body.field}` }, 422);
          if (body.accept) {
            const a = asr.find((x) => x.id === body.accept && x.photo_id === p.id && x.field === body.field);
            if (!a) return send({ error: "no such value" }, 404);
            a.locked = true; a.status = "accepted";
            return send({ ok: true });
          }
          const key = body.field === "place" ? "place_id" : body.field === "event" ? "event_id" : null;
          let value = body.value, ref: string | null = null;
          if (key && body[key] !== undefined) { // M5: picked an existing record
            const rec: any = (body.field === "place" ? places : events).find((x) => x.id === body[key]);
            if (!rec) return send({ error: `unknown ${body.field}` }, 400);
            value = body.field === "place" ? { name: rec.name, city: rec.city, state: rec.state, country: rec.country } : rec.name;
            ref = rec.id; rec.status = "confirmed";
          } else {
            if (body.value == null || body.value === "") return send({ error: "value required" }, 422);
            ref = body.field === "place" ? linkPlace(value, "confirmed") : body.field === "event" ? linkEvent(value, "confirmed") : null;
          }
          for (const a of asr.filter((x) => x.photo_id === p.id && x.field === body.field && x.source === "user")) a.status = "superseded";
          for (const a of asr.filter((x) => x.photo_id === p.id && x.field === body.field && x.pending)) { a.pending = false; a.status = "superseded"; }
          put(p.id, body.field, value, "user", { locked: true, ref });
          return send({ shown: shownOf(p) });
        }
        if (path === "/api/enrich" && m === "POST") {
          const fronts = photos.filter((p) => !p.discarded && !p.back_of);
          const pick = body.photo_ids ? fronts.filter((p) => body.photo_ids.includes(p.id)) : body.batch_id ? fronts.filter((p) => p.batch_id === body.batch_id) : body.stale ? fronts.filter((p) => p.stale) : [];
          pick.slice(0, 500).forEach((p, i) => queue(p, 8000 + i * 1500));
          return send({ queued: Math.min(pick.length, 500) });
        }
        if (path === "/api/changes" && m === "GET") {
          const b = url.searchParams.get("batch_id"), fromShared = url.searchParams.get("from") === "shared";
          const changes = photos.filter((p) => !p.discarded && (!b || p.batch_id === b)).flatMap((p) =>
            pendingOf(p).filter((c) => !fromShared || c.origin).map((c) => ({ ...c, photo_id: p.id, confidence: asr.find((a) => a.id === c.assertion_id)!.confidence, photo: { id: p.id, copies_v: p.copies_v, rotation: p.rotation } })));
          return send({ changes, stale: photos.filter((p) => p.stale && !p.discarded).length });
        }
        if (path === "/api/changes" && m === "POST") {
          let changed = 0;
          for (const a of asr.filter((x) => x.pending && body.assertion_ids.includes(x.id))) {
            changed++;
            a.pending = false;
            if (body.action === "accept") { a.locked = true; a.status = "accepted"; } else a.status = "rejected";
          }
          return send({ changed });
        }
        // ---- lane J routes ----
        if ((r = path.match(/^\/img\/export\/(\w+)$/))) {
          const p = photos.find((x) => x.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          if (egress(p.id) !== "allowed") return send({ error: "someone in this photo does not allow it to leave" }, 403);
          res.setHeader("content-type", "image/svg+xml");
          return res.end(svg(p, "web"));
        }
        if (path === "/api/explore") { // like the Worker: every pick must match; counts over the matching photos
          const K = ["person", "decade", "place", "event", "tag", "batch"], sp = url.searchParams, grp = sp.get("group");
          const keys = (p: P): Record<string, string[]> => {
            const y = years(p), s = shownOf(p);
            return {
              person: [...new Set(faces.filter((f) => f.photo_id === p.id && f.status === "confirmed" && f.person_id).map((f) => f.person_id!))],
              decade: y ? [String(Math.floor((y.year_lo + y.year_hi) / 20) * 10)] : [], place: s.place?.ref_id ? [s.place.ref_id] : [], event: s.event?.ref_id ? [s.event.ref_id] : [],
              tag: [...new Set<string>((best(p, "tags")?.value ?? []).map((t: string) => t.toLowerCase()))], batch: [p.batch_id],
            };
          };
          const name = (k: string, v: string) => (k === "person" ? pname(v) : k === "place" ? (places.find((x) => x.id === v)?.name ?? places.find((x) => x.id === v)?.city) : k === "event" ? events.find((x) => x.id === v)?.name : k === "batch" ? batches.find((x) => x.id === v)?.title : k === "decade" ? `${v}s` : v) ?? v;
          const mid = (p: P) => { const y = years(p); return y ? y.year_lo + y.year_hi : Infinity; };
          const hits = fronts().map((p) => ({ p, k: keys(p) })).filter((h) => K.every((k) => sp.getAll(k).every((v) => h.k[k].includes(v)))).sort((a, b) => mid(a.p) - mid(b.p));
          const facets = Object.fromEntries(K.map((k) => {
            const n = new Map(sp.getAll(k).map((v) => [v, 0]));
            for (const h of hits) for (const v of h.k[k]) n.set(v, (n.get(v) ?? 0) + 1);
            return [k, [...n].map(([id, c]) => ({ id, name: name(k, id), n: c })).sort((a, b) => (k === "decade" ? Number(a.id) - Number(b.id) : b.n - a.n))];
          }));
          const g = new Map<string | null, string[]>();
          if (grp) for (const h of hits) for (const v of h.k[grp].length ? h.k[grp] : [null]) g.set(v, [...(g.get(v) ?? []), h.p.id]);
          const groups = grp ? [...g].map(([key, ids]) => ({ key, label: key === null ? ({ decade: "No date", person: "No one named", place: "No place", event: "No event" } as Record<string, string>)[grp] : name(grp, key), photo_ids: ids }))
            .sort((a, b) => (a.key === null ? 1 : b.key === null ? -1 : grp === "decade" ? Number(a.key) - Number(b.key) : b.photo_ids.length - a.photo_ids.length)) : undefined;
          return send({ facets, photos: hits.map((h) => pub(h.p)), total: hits.length, groups });
        }
        // Lifelines: dated photos per person (confirmed faces on listed photos)
        if (path === "/api/lifelines") {
          const ph = fronts().flatMap((p) => { const y = years(p); return y ? [{ p, y }] : []; });
          const photos = ph.map(({ p, y }) => ({ id: p.id, copies_v: p.copies_v, rotation: p.rotation, sensitive: sens.has(p.id), ...y,
            person_ids: [...new Set(faces.filter((f) => f.photo_id === p.id && f.status === "confirmed" && f.person_id).map((f) => f.person_id!))] })).filter((p) => p.person_ids.length);
          const dated = new Set(photos.flatMap((p) => p.person_ids));
          const shown = people.filter((x) => dated.has(x.id));
          return send({ people: shown.map((x) => ({ id: x.id, name: x.display_name, birth_year: x.birth_year, death_year: x.death_year })), photos, not_shown: people.length - shown.length });
        }
        // Connections: who appears with whom (confirmed faces on listed photos)
        if (path === "/api/connections" || path === "/api/connections/photos") {
          const seen = new Set(fronts().map((p) => p.id));
          const onPhoto = new Map<string, Set<string>>();
          for (const f of faces) if (f.status === "confirmed" && f.person_id && seen.has(f.photo_id)) onPhoto.set(f.photo_id, (onPhoto.get(f.photo_id) ?? new Set()).add(f.person_id));
          if (path === "/api/connections/photos") {
            const a = url.searchParams.get("a") ?? "", b = url.searchParams.get("b") ?? "";
            const ids = [...onPhoto].filter(([, s]) => s.has(a) && s.has(b)).map(([id]) => id);
            return send({ photos: fronts().filter((p) => ids.includes(p.id)).map(pub) });
          }
          const cnt = new Map<string, number>(), pairs = new Map<string, number>();
          for (const s of onPhoto.values()) {
            const ids = [...s].sort();
            ids.forEach((x, i) => { cnt.set(x, (cnt.get(x) ?? 0) + 1); for (const y of ids.slice(i + 1)) pairs.set(`${x}|${y}`, (pairs.get(`${x}|${y}`) ?? 0) + 1); });
          }
          return send({
            people: people.filter((x) => cnt.has(x.id)).map((x) => ({ id: x.id, name: x.display_name, n: cnt.get(x.id)!, cover: prow(x).cover })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)),
            pairs: [...pairs].map(([k, c]) => ({ a: k.split("|")[0], b: k.split("|")[1], n: c })).sort((a, b) => b.n - a.n),
          });
        }
        if (path === "/api/year" || /^\/api\/year\/\d{4}$/.test(path)) { // like the Worker: photos in or overlapping the year, certain ones first
          const dated = fronts().map((p) => ({ p, y: years(p) })).filter((h) => h.y && h.y.year_hi - h.y.year_lo <= 10) as { p: P; y: { year_lo: number; year_hi: number } }[];
          const ys = [...new Set(dated.flatMap((h) => Array.from({ length: h.y.year_hi - h.y.year_lo + 1 }, (_, i) => h.y.year_lo + i)))].sort((a, b) => a - b);
          const yr = path === "/api/year" ? (url.searchParams.get("pick") === "random" ? ys[Math.floor(Math.random() * ys.length)] : ys[0]) : Number(path.slice(10));
          const hits = dated.filter((h) => h.y.year_lo <= yr && yr <= h.y.year_hi).map((h) => ({ ...h, maybe: h.y.year_lo !== h.y.year_hi })).sort((a, b) => Number(a.maybe) - Number(b.maybe));
          const ids = new Set(hits.map((h) => h.p.id));
          const tally = (xs: (string | undefined)[]) => { const m = new Map<string, number>(); for (const x of xs) if (x) m.set(x, (m.get(x) ?? 0) + 1); return [...m]; };
          const pp = tally(faces.filter((f) => f.status === "confirmed" && f.person_id && ids.has(f.photo_id)).map((f) => f.person_id!)).map(([id, n]) => { const pr = people.find((x) => x.id === id) as { birth_year?: number | null; death_year?: number | null } | undefined; const by = pr?.birth_year ?? null, dy = pr?.death_year ?? null; return { id, name: pname(id)!, n, age: by !== null && yr >= by && (dy === null || yr <= dy) ? yr - by : null }; });
          const pl = tally(hits.map((h) => shownOf(h.p).place?.ref_id)).map(([id, n]) => ({ id, name: places.find((x) => x.id === id)?.name ?? places.find((x) => x.id === id)?.city ?? id, n }));
          const ev = tally(hits.map((h) => shownOf(h.p).event?.ref_id)).map(([id, n]) => ({ id, name: events.find((x) => x.id === id)?.name ?? id, n }));
          return send({
            year: yr, prev: [...ys].reverse().find((y) => y < yr) ?? null, next: ys.find((y) => y > yr) ?? null, years: ys.map((year) => ({ year, n: dated.filter((h) => h.y.year_lo <= year && year <= h.y.year_hi).length })),
            total: hits.length, photos: hits.slice(0, Number(url.searchParams.get("limit")) || 600).map((h) => ({ ...pub(h.p), maybe: h.maybe })), people: pp, places: pl, events: ev,
          });
        }
        if (path === "/api/timeline") {
          const all = fronts();
          return send({ photos: byDate(all.filter((p) => years(p))), undated: all.filter((p) => !years(p)).length });
        }
        if (path === "/api/map") {
          const home = places.find((x) => x.city === "Thornton");
          if (home && home.lat === undefined) { home.lat = 30.548; home.lon = -88.175; }
          const sp = url.searchParams;
          const from = sp.get("from") ? Number(sp.get("from")) : null, to = sp.get("to") ? Number(sp.get("to")) : null, who = sp.get("person");
          const span = fronts().map(years).filter(Boolean) as { year_lo: number; year_hi: number }[];
          const keep = (p: P) => {
            if (who && !faces.some((f) => f.photo_id === p.id && f.person_id === who && f.status === "confirmed")) return false;
            if (from === null && to === null) return true;
            const y = years(p);
            return !!y && y.year_hi >= (from ?? -Infinity) && y.year_lo <= (to ?? Infinity);
          };
          return send({ years: span.length ? { min: Math.min(...span.map((y) => y.year_lo)), max: Math.max(...span.map((y) => y.year_hi)) } : null,
            places: places.map((pl) => { const ps = linkedTo("place", pl.id).filter(keep); return { id: pl.id, name: pl.name, city: pl.city, state: pl.state, country: pl.country, lat: pl.lat ?? null, lon: pl.lon ?? null, photo_count: ps.length, cover: ps[0] ? img(ps[0]) : null }; })
              .filter((x) => x.photo_count > 0 || x.lat !== null) });
        }
        if ((r = path.match(/^\/api\/places\/(\w+)\/position$/)) && m === "PUT") {
          const pl = places.find((x) => x.id === r![1]);
          if (!pl) return send({ error: "not found" }, 404);
          pl.lat = body.lat; pl.lon = body.lon;
          return send({ ok: true, lat: body.lat, lon: body.lon });
        }
        if (path === "/api/slideshow") {
          const al = url.searchParams.get("album"), pe = url.searchParams.get("person");
          const ps = al ? albumPhotos(al) : pe ? fronts().filter((p) => faces.some((f) => f.photo_id === p.id && f.person_id === pe && ["confirmed", "auto"].includes(f.status))) : null;
          if (!ps) return send({ error: "not found" }, 404);
          const ok = ps.filter((p) => egress(p.id) !== "blocked");
          return send({ title: al ? albumHead(al).title : pname(pe), photos: byDate(ok), left_out: ps.length - ok.length });
        }
        // #23 zips: the plan is real (200 a part); the zip itself is a stand-in text file
        if (path === "/api/zip" && m === "POST") {
          const n = body.album_id ? albumPhotos(String(body.album_id))?.length : Array.isArray(body.photo_ids) ? body.photo_ids.length : null;
          if (n == null) return send({ error: "not found" }, 404);
          return send({ photos: n, parts: Array.from({ length: Math.ceil(n / 200) }, (_, i) => ({ part: i + 1, photos: Math.min(200, n - i * 200) })) });
        }
        if (path === "/img/zip") {
          res.setHeader("content-type", "text/plain");
          res.setHeader("content-disposition", 'attachment; filename="recollect-mock.txt"');
          return res.end("Mock: the real Worker sends a zip of the photos here.\n");
        }
        if (path === "/api/exports" && m === "POST") {
          const ps = albumPhotos(String(body.album_id));
          if (!ps) return send({ error: "not found" }, 404);
          const st = ps.map((p) => egress(p.id, { share_id: null, purpose: "download", by: ME }));
          return send({ title: albumHead(body.album_id).title, photos: ps.filter((_, i) => st[i] === "allowed").map(pub), blocked: st.filter((x) => x === "blocked").length, pending: st.filter((x) => x === "pending").length });
        }
        if (path === "/api/galleries" && m === "GET")
          return send({ galleries: galleries.map((g) => { const ids = galleryIds(g); const c = photos.find((p) => p.id === ids[0]); return { ...g, takedowns: undefined, suggestions: undefined, photo_count: ids.length, cover: c ? img(c) : null, open_suggestions: g.suggestions.filter((x) => x.status === "open").length, pending_takedowns: g.takedowns.filter((x) => x.status === "pending").length }; }) });
        if (path === "/api/galleries" && m === "POST") {
          const f = Object.fromEntries(Object.entries(body.filters ?? {}).filter(([, v]) => v));
          if (!body.title?.trim() || !Object.keys(f).length) return send({ error: "invalid body" }, 400);
          const g: Gl = { id: `g${galleries.length + 1}`, title: body.title.trim(), filters: f, created_by: ME, created_at: Date.now(), updated_at: Date.now(), takedowns: [], suggestions: [] };
          galleries.unshift(g);
          return send({ gallery: g });
        }
        if ((r = path.match(/^\/api\/galleries\/(\w+)(?:\/(takedowns|suggestions)\/(\w+)(\/done)?)?$/))) {
          const g = galleries.find((x) => x.id === r![1]);
          if (!g) return send({ error: "not found" }, 404);
          if (r[2] === "takedowns") { const t = g.takedowns.find((x) => x.id === r![3])!; t.status = body.decision === "keep" ? "kept" : "restored"; return send({ ok: true }); }
          if (r[2] === "suggestions") { g.suggestions.find((x) => x.id === r![3])!.status = "done"; return send({ ok: true }); }
          if (m === "PATCH") { g.title = body.title?.trim() || g.title; return send({ gallery: g }); }
          if (m === "DELETE") { galleries.splice(galleries.indexOf(g), 1); return send({ ok: true }); }
          const ph = (id: string) => { const p = photos.find((x) => x.id === id)!; return img(p); };
          return send({
            gallery: g, photos: galleryIds(g).map((id) => photos.find((p) => p.id === id)!).map((p) => ({ ...pub(p), egress: egress(p.id) })),
            takedowns: g.takedowns.filter((t) => t.status !== "restored").map((t) => ({ ...t, photo: ph(t.photo_id) })),
            suggestions: g.suggestions.filter((x) => x.status === "open").map((x) => ({ ...x, photo: ph(x.photo_id) })),
          });
        }
        if (path === "/api/colours/counts") return send({ counts: colourCounts() });
        if (path === "/api/search/suggest") {
          // like the Worker: word starts in the label, then inside it, then in other text; then by photos. Counts come from mockSearch.
          const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
          if (q.length < 2) return send({ suggestions: [] });
          const at = (t: string | null | undefined) => (t ?? "").toLowerCase().indexOf(q);
          const start = (t: string, i: number) => (i === 0 || !/[\p{L}\p{N}]/u.test(t[i - 1]) ? 0 : 1);
          const count = (f: Record<string, string>) => mockSearch(new URLSearchParams(f))?.length ?? 0;
          const out: any[] = [];
          const add = (kind: string, id: string, label: string, other: (string | null)[], f: Record<string, string>) => {
            const t = at(label) >= 0 ? null : other.find((x) => at(x) >= 0);
            if (t === undefined) return;
            out.push({ kind, id, label, match: t ?? undefined, count: count(f), r: t ? 2 + start(t, at(t)) : start(label, at(label)) });
          };
          for (const p of places) add("place", p.id, (p.name ?? p.city)!, [...p.aliases, p.name ? p.city : null], { place: p.id });
          for (const e of events) {
            const y = e.date_earliest?.slice(0, 4);
            add("event", e.id, y && !e.name.includes(y) ? `${e.name}, ${y}` : e.name, e.aliases, { event: e.id });
          }
          for (const p of people) add("person", p.id, p.display_name, [p.full_name, ...p.nicknames, p.relation_to_me, p.notes], { person: p.id });
          for (const t of new Set(fronts().flatMap((p) => (best(p, "tags")?.value ?? []).map((x: string) => x.toLowerCase()))))
            if (t.includes(q)) out.push({ kind: "tag", label: t, count: count({ tag: t }), r: start(t, t.indexOf(q)) });
          return send({ suggestions: out.filter((x) => x.count > 0).sort((a, b) => a.r - b.r || b.count - a.count || a.label.localeCompare(b.label)).slice(0, 6).map(({ r, ...x }) => x) });
        }
        if (path === "/api/search") {
          const hits = mockSearch(url.searchParams);
          return send({ photos: hits ?? [], total: hits?.length ?? 0, understood: mockUnderstood(url.searchParams) });
        }
        if (path === "/api/photos") return send({ photos: fronts().map(pub).sort((a, b) => b.ready_at - a.ready_at), next: null });
        if (path === "/api/batches" && m === "GET")
          return send({ batches: [...batches].sort((a, b) => (a.id === "unsorted" ? 1 : b.id === "unsorted" ? -1 : b.created_at - a.created_at)).map((b) => ({ ...b, active: active === b.id, photo_count: photos.filter((p) => p.batch_id === b.id && !p.discarded).length })) });
        if (path === "/api/batches" && m === "POST") {
          const b: Bt = { id: `b${batches.length}`, title: body.title, context: body.context ?? "", physical_source: body.physical_source ?? null, media: body.media ?? "print", priors: null, priors_status: "none", created_at: Date.now() };
          if (b.context.trim()) parse(b);
          batches.push(b);
          return send(bview(b));
        }
        if ((r = path.match(/^\/api\/batches\/(\w+)(\/\w+)?$/))) {
          const b = batches.find((x) => x.id === r![1]);
          if (!b) return send({ error: "not found" }, 404);
          const sub = r[2];
          if (!sub && m === "GET") return send(bview(b));
          if (!sub && m === "PATCH") {
            if (body.title !== undefined) b.title = body.title;
            if (body.physical_source !== undefined) b.physical_source = body.physical_source;
            if (body.media !== undefined) b.media = body.media;
            if (body.context !== undefined && body.context !== b.context) { b.context = body.context; if (b.priors_status !== "edited" && b.context.trim()) parse(b); }
            if (body.priors) { b.priors = body.priors; b.priors_status = "edited"; }
            return send(bview(b));
          }
          if (sub === "/recopy") { // redo the copies after a kind change: the mock "homelab" does one every 1.5 s
            const now = Date.now(), kind = b.media ?? "print";
            for (const [pid, j] of redoing) if (j.at <= now) { photoMedia.set(pid, j.media); redoing.delete(pid); }
            const other = photos.filter((p) => p.batch_id === b.id && (photoMedia.get(p.id) ?? "print") !== kind);
            if (m === "POST") other.filter((p) => !redoing.has(p.id)).forEach((p, i) => redoing.set(p.id, { media: kind, at: now + 1500 * (i + 1) }));
            return send({ to_redo: other.filter((p) => !redoing.has(p.id)).length, kept: 0, working: other.filter((p) => redoing.has(p.id)).length });
          }
          if (sub === "/parse") { parse(b); return send(bview(b)); }
          if (sub === "/start") { active = b.id; lastScan = Date.now() - 5000; return send(bview(b)); }
          if (sub === "/stop") { if (active === b.id) active = null; return send(bview(b)); }
          if (sub === "/photos" && m === "POST") {
            const ids = new Set<string>(body.photo_ids);
            const moving = photos.filter((p) => p.batch_id !== b.id && (ids.has(p.id) || (p.back_of && ids.has(p.back_of)) || photos.some((q) => ids.has(q.id) && q.back_of === p.id)));
            let seq = Math.max(0, ...photos.filter((p) => p.batch_id === b.id).map((p) => p.seq));
            for (const p of moving) { p.batch_id = b.id; p.seq = ++seq; }
            return send({ moved: moving.length, batch_id: b.id });
          }
          if (sub === "/photos") return send({ photos: photos.filter((p) => p.batch_id === b.id && !p.discarded && !hid.has(p.id)).sort((a, b) => b.seq - a.seq).map(pub) });
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)$/)) && m === "PATCH") {
          const p = photos.find((x) => x.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          if (body.rotation !== undefined) p.rotation = body.rotation;
          if (body.discarded !== undefined) p.discarded = !!body.discarded;
          if (body.back_of !== undefined) Object.assign(p, { back_of: body.back_of, back_suggest: null, back_auto: 0 });
          if (body.back_suggest === null) p.back_suggest = null; // "No, not a back" (#4)
          if (body.caption !== undefined) {
            p.facts = (p.facts ?? []).filter((a: any) => a.field !== "caption");
            const t = (body.caption ?? "").trim();
            if (t) { p.facts.push({ field: "caption", value: t, source: "user", locked: true }); pushCaption(p.id, t, "Neil"); }
          }
          if (body.note !== undefined) setNote(p, body.note);
          return send(pub(p));
        }
        send({ error: "not found" }, 404);
      });
    },
  };
}
