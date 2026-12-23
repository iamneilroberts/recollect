// Dev-only mock of the Worker API (vite serve with MOCK=1). Never imported by src/, so never in dist.
import type { Plugin } from "vite";

type P = { id: string; batch_id: string; seq: number; back_of: string | null; discarded: boolean; rotation: number; copies_v: number; w: number; h: number; sideways: boolean; ready_at: number; year: number | null; note?: string | null; note_status?: string | null; facts?: any[]; enrich_status?: string | null; enriched_at?: number | null; stale?: boolean; enrichAt?: number };
type As = { id: string; photo_id: string; field: string; value: any; source: string; locked: boolean; status: string; pending: boolean; confidence: number | null; evidence: string[]; at: number };
type Fc = { id: string; photo_id: string; x: number; y: number; w: number; h: number; ux: number; uy: number; uw: number; uh: number; status: string; person_id: string | null; match_score: number | null; match_basis: any; rejected: Set<string>; manual?: number };
type Pe = { id: string; display_name: string; full_name: string | null; nicknames: string[]; relation_to_me: string | null; birth_year: number | null; death_year: number | null; notes: string | null; egress_pref?: string | null; steward_email?: string | null };
type Bt = { id: string; title: string; context: string; physical_source: string | null; priors: any; priors_status: string; created_at: number; parseAt?: number };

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
  people.push({ id: "kat", display_name: "Kat", full_name: "Kat Rollins", nicknames: ["Katty"], relation_to_me: "wife", birth_year: 1968, death_year: null, notes: null });
  people.push({ id: "sal", display_name: "Sal", full_name: null, nicknames: [], relation_to_me: "son", birth_year: 1992, death_year: null, notes: null });
  people.push({ id: "ruby", display_name: "Ruby", full_name: null, nicknames: [], relation_to_me: "grandmother", birth_year: 1931, death_year: null, notes: null, egress_pref: "never" });
  addPhoto("unsorted", 800, 1100, false, 0, 1994); // portrait
  addPhoto("unsorted", 1100, 800, false, 0, 1996); // landscape
  addPhoto("unsorted", 800, 1100, true, 90, 1998); // stored sideways, rotation fixes it
  addPhoto("unsorted", 1100, 800, true, 270, 2003);
  addPhoto("b1", 800, 1100, false, 0, 1975);
  addPhoto("unsorted", 1100, 800, false, 0, 2015);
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
  addFace("p6", 0.35, 0.5, 0.2, "confirmed", "kat");
  addFace("p6", 0.7, 0.5, 0.2, "confirmed", "sal");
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
  const shownOf = (p: P) => {
    const o: Record<string, any> = {};
    for (const f of FIELDS) { const a = best(p, f); if (a) o[f] = { value: a.value, source: a.source, locked: a.locked, assertion_id: a.id, confidence: a.confidence, evidence: a.evidence }; }
    return o;
  };
  const cur = (p: P, field: string) => { const a = best(p, field); return a ? { value: a.value, source: a.source } : null; };
  const pendingOf = (p: P) => asr.filter((a) => a.photo_id === p.id && a.pending).map((a) => ({ assertion_id: a.id, field: a.field, value: a.value, evidence: a.evidence, current: cur(p, a.field) }));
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
    applyAI(p, "date_earliest", `${y}-01-01`, ["Print border and colour cast fit the era"]);
    applyAI(p, "date_latest", `${y2}-12-31`, ["Print border and colour cast fit the era"]);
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
    // a re-run that disagrees: held as pending changes
    applyAI(p2, "date_earliest", "1994-06-01", ["Sal looks about 2 (born 1992)", "Birthday cake with 2 candles"]);
    applyAI(p2, "date_latest", "1994-06-30", ["Sal looks about 2 (born 1992)"]);
    applyAI(p3, "place", { name: "Brightwater Gardens", city: "Monroe", state: "Arizona", country: "US" }, ["The sign behind them reads BRIGHTWATER"]);
    p4.stale = true; // new info since it was checked
    put("p5", "place", b1priors.place, "batch_context", { confidence: 0.9 });
    put("p5", "date_earliest", b1priors.date_earliest, "batch_context");
    put("p5", "date_latest", b1priors.date_latest, "batch_context");
    p5.enrich_status = null;
    queue(p6, 12000);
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
    const t = c[0] ? tile(c[0]) : null;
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
  type Al = { id: string; title: string; photo_ids: string[]; created_at: number; updated_at: number };
  const albums: Al[] = [];
  let alN = 0;
  const fronts = () => photos.filter((p) => !p.discarded && !p.back_of);
  const albumPhotos = (id: string): P[] | null => {
    if (id.startsWith("batch:")) return batches.some((b) => b.id === id.slice(6)) ? fronts().filter((p) => p.batch_id === id.slice(6)).sort((a, b) => a.seq - b.seq) : null;
    const a = albums.find((x) => x.id === id);
    return a ? a.photo_ids.map((pid) => photos.find((p) => p.id === pid)!).filter((p) => p && !p.discarded) : null;
  };
  const albumHead = (id: string) => {
    if (id.startsWith("batch:")) { const b = batches.find((x) => x.id === id.slice(6))!; return { id, title: b.title, kind: "batch", batch_id: b.id }; }
    const a = albums.find((x) => x.id === id)!;
    return { id, title: a.title, kind: "manual", batch_id: null };
  };
  const img = (p: P) => ({ id: p.id, copies_v: p.copies_v, rotation: p.rotation });
  type Sh = { id: string; target_type: string; target_id: string; allow_download: boolean; expires_at: number; revoked_at: number | null; created_by: string; created_at: number; view_count: number; last_viewed_at: number | null };
  const shares: Sh[] = [];
  const shareTitle = (s: Sh) => (s.target_type === "album" ? (albumPhotos(s.target_id) ? albumHead(s.target_id).title : "(gone)") : (best(photos.find((p) => p.id === s.target_id)!, "caption")?.value ?? "A photo"));
  const shareView = (s: Sh) => {
    const ps = s.target_type === "album" ? albumPhotos(s.target_id) ?? [] : photos.filter((p) => p.id === s.target_id);
    const st = ps.map((p) => egress(p.id));
    return { ...s, title: shareTitle(s), visible: st.filter((x) => x === "allowed").length, pending: st.filter((x) => x === "pending").length, blocked: st.filter((x) => x === "blocked").length };
  };
  // a request waiting since earlier (Milo shared a link with his photo in it)
  egress("p6", { share_id: null, purpose: "share", by: "milo@example.com" });

  const svg = (p: P, kind: string) => {
    const [w, h] = kind === "thumb" ? [p.w / 4, p.h / 4] : [p.w / 2, p.h / 2];
    // stored image: if sideways, the stored pixels are the upright picture turned by -rotation.
    const sw = p.sideways ? h : w, sh = p.sideways ? w : h;
    const inner = `<rect width="${w}" height="${h}" fill="hsl(${(Number(p.id.slice(1)) * 47) % 360} 40% 55%)"/><text x="${w / 2}" y="${h / 2}" font-size="${h / 2}" text-anchor="middle" fill="#fff" font-family="sans-serif" dominant-baseline="central">F</text><text x="8" y="${h / 8}" font-size="${h / 9}" fill="#000">${p.id} ${p.w > p.h ? "land" : "port"}</text>`;
    const glyphs = faces.filter((f) => f.photo_id === p.id).map((f) => {
      const cx = (f.ux + f.uw / 2) * w, cy = (f.uy + f.uh / 2) * h, rx = (f.uw * w) / 2, ry = (f.uh * h) / 2;
      return `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="#f4d3b0" stroke="#7a5230" stroke-width="2"/><circle cx="${cx - rx / 3}" cy="${cy - ry / 5}" r="${rx / 9}" fill="#333"/><circle cx="${cx + rx / 3}" cy="${cy - ry / 5}" r="${rx / 9}" fill="#333"/><path d="M${cx - rx / 3} ${cy + ry / 3} Q${cx} ${cy + ry * 0.65} ${cx + rx / 3} ${cy + ry / 3}" stroke="#333" fill="none" stroke-width="2"/>`;
    }).join("");
    const inner2 = inner + glyphs;
    const g = p.sideways ? `<g transform="${p.rotation === 90 ? `translate(0 ${w}) rotate(-90)` : `translate(${h} 0) rotate(90)`}">${inner2}</g>` : inner2;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${sh}" viewBox="0 0 ${sw} ${sh}">${g}</svg>`;
  };

  const pub = (p: P) => ({ id: p.id, ready_at: p.ready_at, width: p.sideways ? p.h : p.w, height: p.sideways ? p.w : p.h, rotation: p.rotation, copies_v: p.copies_v, batch_id: p.batch_id, seq: p.seq, back_of: p.back_of, note: p.note ?? null, note_status: p.note_status ?? null, ...counts(p), caption: best(p, "caption")?.value ?? null, date_label: dateLabel(p), enrich_status: p.enrich_status ?? null });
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
    for (const p of photos)
      if (p.enrichAt && (p.enrich_status === "queued" || p.enrich_status === "running")) {
        if (Date.now() > p.enrichAt) runAI(p, p.enriched_at != null);
        else if (Date.now() > p.enrichAt - 5000) p.enrich_status = "running";
      }
  };
  let lastScan = Date.now();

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
        if (req.method !== "GET") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch {}
        }
        const path = url.pathname, m = req.method;
        let r: RegExpMatchArray | null;
        if ((r = path.match(/^\/img\/(thumb|web)\/(\w+)$/))) {
          const p = photos.find((x) => x.id === r![2]);
          if (!p) return send({ error: "not found" }, 404);
          res.setHeader("content-type", "image/svg+xml");
          return res.end(svg(p, r[1]));
        }
        // ---- M4 routes ----
        if (path === "/api/albums" && m === "GET") {
          const batchAlbums = batches.map((b) => ({ b, ps: albumPhotos(`batch:${b.id}`)! })).filter((x) => x.ps.length)
            .map(({ b, ps }) => ({ id: `batch:${b.id}`, title: b.title, kind: "batch", batch_id: b.id, photo_count: ps.length, cover: img(ps[0]), updated_at: b.created_at }));
          const manual = albums.map((a) => { const ps = albumPhotos(a.id)!; return { id: a.id, title: a.title, kind: "manual", batch_id: null, photo_count: ps.length, cover: ps[0] ? img(ps[0]) : null, updated_at: a.updated_at }; });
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
          const s: Sh = { id: `sh${shares.length + 1}`, target_type: body.target_type, target_id: body.target_id, allow_download: !!body.allow_download, expires_at: Date.now() + (body.expires_days ?? 30) * 86400000, revoked_at: null, created_by: ME, created_at: Date.now(), view_count: 0, last_viewed_at: null };
          shares.push(s);
          // the mock has no public page, so creating a link stands in for its first view: pending photos ask their people
          for (const p of s.target_type === "album" ? albumPhotos(s.target_id) ?? [] : photos.filter((x) => x.id === s.target_id)) egress(p.id, { share_id: s.id, purpose: "share", by: ME });
          return send({ share: shareView(s), url: `http://localhost/s/mock${Math.random().toString(36).slice(2, 12)}` });
        }
        if (path === "/api/shares" && m === "GET") {
          const tt = url.searchParams.get("target_type"), ti = url.searchParams.get("target_id");
          return send({ shares: shares.filter((s) => (!tt || s.target_type === tt) && (!ti || s.target_id === ti)).sort((a, b) => b.created_at - a.created_at).map(shareView) });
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
          return send({ requests: openRequests().map((q) => ({ id: q.id, photo: img(photos.find((p) => p.id === q.photo_id)!), person: { id: q.person_id, name: pname(q.person_id) }, purpose: q.purpose, share_title: q.share_id ? shareTitle(shares.find((s) => s.id === q.share_id)!) : null, requested_by: q.requested_by, created_at: q.created_at })) });
        if ((r = path.match(/^\/api\/requests\/(\w+)$/)) && m === "POST") {
          const q = requests.find((x) => x.id === r![1] && x.status === "pending");
          if (!q) return send({ error: "not found" }, 404);
          q.status = body.decision === "approve" ? "approved" : "denied";
          overrides.set(`${q.photo_id}|${q.person_id}`, body.decision === "approve" ? "allow" : "deny");
          return send({ ok: true });
        }
        if (path === "/api/me") return send({ email: "neil@example.com", role: "admin" });
        if (path === "/api/users/me" && m === "GET") return send({ email: "neil@example.com", role: "admin", person_id: myPerson });
        if (path === "/api/users/me" && m === "PATCH") { myPerson = body.person_id ?? null; return send({ person_id: myPerson }); }
        if (path === "/api/people" && m === "GET") return send([...people].sort((a, b) => a.display_name.localeCompare(b.display_name)).map(prow));
        if (path === "/api/people" && m === "POST") { const x: Pe = { id: `pe${people.length + 1}`, display_name: body.display_name, full_name: null, nicknames: [], relation_to_me: body.relation_to_me ?? null, birth_year: body.birth_year ?? null, death_year: null, notes: null }; people.push(x); return send(x); }
        if ((r = path.match(/^\/api\/people\/(\w+)$/))) {
          const x = people.find((q) => q.id === r![1]);
          if (!x) return send({ error: "not found" }, 404);
          if (m === "PATCH") {
            if (typeof body.steward_email === "string") {
              body.steward_email = body.steward_email.trim().toLowerCase();
              if (![ME, ...Object.values(accounts)].includes(body.steward_email)) return send({ error: "steward must be someone with an account" }, 400);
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
          const reset = () => { f.status = "unknown"; f.person_id = null; f.match_score = null; f.match_basis = null; };
          const a = body.action;
          if (a === "confirm") { f.status = "confirmed"; f.person_id = body.person_id; f.match_basis = null; }
          else if (a === "new_person") { const x: Pe = { id: `pe${people.length + 1}`, full_name: null, nicknames: [], death_year: null, notes: null, display_name: body.person.display_name, relation_to_me: body.person.relation_to_me ?? null, birth_year: body.person.birth_year ?? null }; people.push(x); f.status = "confirmed"; f.person_id = x.id; f.match_basis = null; }
          else if (a === "reject") { if (f.person_id) f.rejected.add(f.person_id); reset(); }
          else if (a === "ignore") { reset(); f.status = "ignored"; }
          else if (a === "clear" && f.manual) faces.splice(faces.indexOf(f), 1);
          else if (a === "unignore" || a === "clear") reset();
          else return send({ error: "bad action" }, 400);
          return send({ ok: true });
        }
        if (path === "/api/review") {
          const list = photos.filter((p) => !p.discarded && !p.back_of && counts(p).unidentified_count > 0).sort((a, b) => counts(b).unidentified_count - counts(a).unidentified_count || b.ready_at - a.ready_at).map(pub);
          return send({ photos: list, totals: { photos: list.length, unidentified: list.reduce((t, p) => t + p.unidentified_count, 0), auto: faces.filter((f) => f.status === "auto").length, requests: openRequests().length } });
        }
        // auto-tags: every suggestion scores 0.55 + a little; the level flips them between suggested and auto
        if (path === "/api/auto" && m === "GET") {
          const open = faces.filter((f) => f.status === "suggested" || f.status === "auto");
          const groups = people.map((pe) => ({ id: pe.id, display_name: pe.display_name, relation_to_me: pe.relation_to_me, faces: faces.filter((f) => f.status === "auto" && f.person_id === pe.id).map(tile) })).filter((g) => g.faces.length);
          return send({ threshold: autoLevel, min_samples: 3, min_margin: 0.05, scores: open.map((f) => f.match_score!).sort((a, b) => b - a), people: groups });
        }
        if (path === "/api/auto/level" && m === "PUT") {
          autoLevel = body.threshold;
          for (const f of faces.filter((q) => q.status === "suggested" || q.status === "auto")) f.status = autoLevel !== null && f.match_score! >= autoLevel ? "auto" : "suggested";
          return send({ threshold: autoLevel, auto: faces.filter((f) => f.status === "auto").length });
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)$/)) && m === "GET") {
          const p = photos.find((x) => x.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          return send({ photo: pub(p), back: null, assertions: p.facts ?? [], year_lo: p.year, year_hi: p.year, faces: faces.filter((f) => f.photo_id === p.id).map(fview), shown: shownOf(p), pending: pendingOf(p), enrich: { status: p.enrich_status ?? null, enriched_at: p.enriched_at ?? null, stale: !!p.stale } }); // same shape as the Worker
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
          if (body.value == null || body.value === "") return send({ error: "value required" }, 422);
          for (const a of asr.filter((x) => x.photo_id === p.id && x.field === body.field && x.source === "user")) a.status = "superseded";
          put(p.id, body.field, body.value, "user", { locked: true });
          return send({ ok: true });
        }
        if (path === "/api/enrich" && m === "POST") {
          const fronts = photos.filter((p) => !p.discarded && !p.back_of);
          const pick = body.photo_ids ? fronts.filter((p) => body.photo_ids.includes(p.id)) : body.batch_id ? fronts.filter((p) => p.batch_id === body.batch_id) : body.stale ? fronts.filter((p) => p.stale) : [];
          pick.slice(0, 500).forEach((p, i) => queue(p, 8000 + i * 1500));
          return send({ queued: Math.min(pick.length, 500) });
        }
        if (path === "/api/changes" && m === "GET") {
          const b = url.searchParams.get("batch_id");
          const changes = photos.filter((p) => !p.discarded && (!b || p.batch_id === b)).flatMap((p) =>
            pendingOf(p).map((c) => ({ ...c, photo_id: p.id, confidence: asr.find((a) => a.id === c.assertion_id)!.confidence, photo: { id: p.id, copies_v: p.copies_v, rotation: p.rotation } })));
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
        if (path === "/api/search") {
          // dev only: word match on caption, date label, note and tagged names, like the Worker's /api/search
          const words = (url.searchParams.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
          if (!words.length) return send({ photos: [], total: 0 });
          const hits = photos.filter((p) => !p.discarded && !p.back_of).map(pub).filter((v) => {
            const names = faces.filter((f) => f.photo_id === v.id && f.person_id && f.status !== "ignored").map((f) => pname(f.person_id) ?? "");
            const text = [v.caption ?? "", v.date_label ?? "", v.note ?? "", ...names].join(" ").toLowerCase();
            return words.every((w) => text.includes(w));
          }).sort((a, b) => b.ready_at - a.ready_at);
          return send({ photos: hits, total: hits.length });
        }
        if (path === "/api/photos") return send({ photos: photos.filter((p) => !p.discarded && !p.back_of).map(pub).sort((a, b) => b.ready_at - a.ready_at), next: null });
        if (path === "/api/batches" && m === "GET")
          return send({ batches: [...batches].sort((a, b) => (a.id === "unsorted" ? 1 : b.id === "unsorted" ? -1 : b.created_at - a.created_at)).map((b) => ({ ...b, active: active === b.id, photo_count: photos.filter((p) => p.batch_id === b.id && !p.discarded).length })) });
        if (path === "/api/batches" && m === "POST") {
          const b: Bt = { id: `b${batches.length}`, title: body.title, context: body.context ?? "", physical_source: body.physical_source ?? null, priors: null, priors_status: "none", created_at: Date.now() };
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
            if (body.context !== undefined && body.context !== b.context) { b.context = body.context; if (b.priors_status !== "edited" && b.context.trim()) parse(b); }
            if (body.priors) { b.priors = body.priors; b.priors_status = "edited"; }
            return send(bview(b));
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
          if (sub === "/photos") return send({ photos: photos.filter((p) => p.batch_id === b.id && !p.discarded).sort((a, b) => b.seq - a.seq).map(pub) });
        }
        if ((r = path.match(/^\/api\/photos\/(\w+)$/)) && m === "PATCH") {
          const p = photos.find((x) => x.id === r![1]);
          if (!p) return send({ error: "not found" }, 404);
          if (body.rotation !== undefined) p.rotation = body.rotation;
          if (body.discarded !== undefined) p.discarded = !!body.discarded;
          if (body.back_of !== undefined) p.back_of = body.back_of;
          if (body.caption !== undefined) {
            p.facts = (p.facts ?? []).filter((a: any) => a.field !== "caption");
            const t = (body.caption ?? "").trim();
            if (t) p.facts.push({ field: "caption", value: t, source: "user", locked: true });
          }
          if (body.note !== undefined) { // the homelab "reads" the note after 2 s; people are capitalised words
            p.note = (body.note ?? "").trim() || null;
            p.note_status = p.note ? "parsing" : null;
            p.facts = [];
            if (p.note) setTimeout(() => {
              const names = [...new Set<string>(p.note.match(/\b[A-Z][a-z]+\b/g) ?? [])].map((name) => ({ name, relation: null }));
              const yr = p.note.match(/\b(19|20)\d\d\b/)?.[0];
              p.facts = [
                ...(names.length ? [{ field: "people", value: names, source: "user", locked: false }] : []),
                ...(yr ? [{ field: "date_earliest", value: `${yr}-01-01`, source: "user", locked: false }, { field: "date_latest", value: `${yr}-12-31`, source: "user", locked: false }] : []),
              ];
              p.note_status = "parsed";
            }, 2000);
          }
          return send(pub(p));
        }
        send({ error: "not found" }, 404);
      });
    },
  };
}
