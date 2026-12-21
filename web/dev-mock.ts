// Dev-only mock of the Worker API (vite serve with MOCK=1). Never imported by src/, so never in dist.
import type { Plugin } from "vite";

type P = { id: string; batch_id: string; seq: number; back_of: string | null; discarded: boolean; rotation: number; copies_v: number; w: number; h: number; sideways: boolean; ready_at: number };
type Bt = { id: string; title: string; context: string; physical_source: string | null; priors: any; priors_status: string; created_at: number; parseAt?: number };

export function mockApi(): Plugin {
  const batches: Bt[] = [{ id: "unsorted", title: "Unsorted", context: "", physical_source: null, priors: null, priors_status: "none", created_at: 0 }];
  const photos: P[] = [];
  let active: string | null = null;
  let n = 0;
  const addPhoto = (batch_id: string, w: number, h: number, sideways = false, rotation = 0) => {
    n++;
    photos.push({ id: `p${n}`, batch_id, seq: photos.filter((p) => p.batch_id === batch_id).length + 1, back_of: null, discarded: false, rotation, copies_v: 1, w, h, sideways, ready_at: Date.now() + n });
  };
  addPhoto("unsorted", 800, 1100); // portrait
  addPhoto("unsorted", 1100, 800); // landscape
  addPhoto("unsorted", 800, 1100, true, 90); // stored sideways, rotation fixes it
  addPhoto("unsorted", 1100, 800, true, 270);

  const svg = (p: P, kind: string) => {
    const [w, h] = kind === "thumb" ? [p.w / 4, p.h / 4] : [p.w / 2, p.h / 2];
    // stored image: if sideways, the stored pixels are the upright picture turned by -rotation.
    const sw = p.sideways ? h : w, sh = p.sideways ? w : h;
    const inner = `<rect width="${w}" height="${h}" fill="hsl(${(Number(p.id.slice(1)) * 47) % 360} 40% 55%)"/><text x="${w / 2}" y="${h / 2}" font-size="${h / 2}" text-anchor="middle" fill="#fff" font-family="sans-serif" dominant-baseline="central">F</text><text x="8" y="${h / 8}" font-size="${h / 9}" fill="#000">${p.id} ${p.w > p.h ? "land" : "port"}</text>`;
    const g = p.sideways ? `<g transform="${p.rotation === 90 ? `translate(0 ${w}) rotate(-90)` : `translate(${h} 0) rotate(90)`}">${inner}</g>` : inner;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${sh}" viewBox="0 0 ${sw} ${sh}">${g}</svg>`;
  };

  const pub = (p: P) => ({ id: p.id, ready_at: p.ready_at, width: p.sideways ? p.h : p.w, height: p.sideways ? p.w : p.h, rotation: p.rotation, copies_v: p.copies_v, batch_id: p.batch_id, seq: p.seq, back_of: p.back_of });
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
        if (path === "/api/me") return send({ email: "neil@example.com" });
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
          return send(pub(p));
        }
        send({ error: "not found" }, 404);
      });
    },
  };
}
