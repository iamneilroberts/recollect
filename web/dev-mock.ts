// Dev-only mock of the Worker API (vite serve with MOCK=1). Never imported by src/, so never in dist.
import type { Plugin } from "vite";

type P = { id: string; batch_id: string; seq: number; back_of: string | null; discarded: boolean; rotation: number; copies_v: number; w: number; h: number; sideways: boolean; ready_at: number; year: number | null; note?: string | null; note_status?: string | null; facts?: any[] };
type Fc = { id: string; photo_id: string; x: number; y: number; w: number; h: number; ux: number; uy: number; uw: number; uh: number; status: string; person_id: string | null; match_score: number | null; match_basis: any; rejected: Set<string>; manual?: number };
type Pe = { id: string; display_name: string; full_name: string | null; nicknames: string[]; relation_to_me: string | null; birth_year: number | null; death_year: number | null; notes: string | null };
type Bt = { id: string; title: string; context: string; physical_source: string | null; priors: any; priors_status: string; created_at: number; parseAt?: number };

export function mockApi(): Plugin {
  const batches: Bt[] = [{ id: "unsorted", title: "Unsorted", context: "", physical_source: null, priors: null, priors_status: "none", created_at: 0 }];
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
  addPhoto("unsorted", 800, 1100, false, 0, 1994); // portrait
  addPhoto("unsorted", 1100, 800, false, 0, 1996); // landscape
  addPhoto("unsorted", 800, 1100, true, 90, 1998); // stored sideways, rotation fixes it
  addPhoto("unsorted", 1100, 800, true, 270, 2003);
  addPhoto("unsorted", 800, 1100, false, 0, 1975);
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
  addFace("p6", 0.35, 0.5, 0.2, "confirmed", "kat");
  addFace("p6", 0.7, 0.5, 0.2, "confirmed", "sal");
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

  const pub = (p: P) => ({ id: p.id, ready_at: p.ready_at, width: p.sideways ? p.h : p.w, height: p.sideways ? p.w : p.h, rotation: p.rotation, copies_v: p.copies_v, batch_id: p.batch_id, seq: p.seq, back_of: p.back_of, note: p.note ?? null, note_status: p.note_status ?? null, ...counts(p) });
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
        if (path === "/api/me") return send({ email: "neil@example.com", role: "admin" });
        if (path === "/api/users/me" && m === "GET") return send({ email: "neil@example.com", role: "admin", person_id: myPerson });
        if (path === "/api/users/me" && m === "PATCH") { myPerson = body.person_id ?? null; return send({ person_id: myPerson }); }
        if (path === "/api/people" && m === "GET") return send([...people].sort((a, b) => a.display_name.localeCompare(b.display_name)).map(prow));
        if (path === "/api/people" && m === "POST") { const x: Pe = { id: `pe${people.length + 1}`, display_name: body.display_name, full_name: null, nicknames: [], relation_to_me: body.relation_to_me ?? null, birth_year: body.birth_year ?? null, death_year: null, notes: null }; people.push(x); return send(x); }
        if ((r = path.match(/^\/api\/people\/(\w+)$/))) {
          const x = people.find((q) => q.id === r![1]);
          if (!x) return send({ error: "not found" }, 404);
          if (m === "PATCH") { Object.assign(x, body); return send(x); }
          const pf = (st: string) => faces.filter((f) => f.person_id === x.id && f.status === st);
          const byTime = (a: Fc, b: Fc) => mid(photos.find((p) => p.id === a.photo_id)!) - mid(photos.find((p) => p.id === b.photo_id)!);
          return send({ ...x, confirmed: pf("confirmed").sort(byTime).map(tile), suggested: pf("suggested").map(tile) });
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
          return send({ photos: list, totals: { photos: list.length, unidentified: list.reduce((t, p) => t + p.unidentified_count, 0), auto: faces.filter((f) => f.status === "auto").length } });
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
          return send({ photo: pub(p), back: null, assertions: p.facts ?? [], year_lo: p.year, year_hi: p.year, faces: faces.filter((f) => f.photo_id === p.id).map(fview) }); // same shape as the Worker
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
