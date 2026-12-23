// Public share links: /s/:token (no sign-in; the token is the credential). Server-rendered HTML, no SPA assets,
// because everything outside /s/* stays behind Cloudflare Access. Every failure is the same 404 page.
// Rate limit: a D1 counter per (token hash, client IP) per minute, so it holds across isolates.
import { Hono } from "hono";
import { inTarget, targetPhotoIds, targetTitle } from "./albums";
import type { HEnv } from "./batches";
import { audit, checkEgress } from "./egress";
import { sha256Hex } from "./priors";
import { withListFields } from "./shown";

const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const ID_RE = /^[0-9A-Z]{26}$/;
export const RATE_LIMIT = 600; // requests per minute per token and IP (a 500-photo album loads its thumbs at once)
// per IP over all tokens, checked before the token lookup so a flood of made-up tokens is limited too;
// above RATE_LIMIT so one big album still loads
export const IP_RATE_LIMIT = 1200;
let prunedMinute = 0; // per isolate: old counters are pruned at most once a minute

/** Counts one request against a key for this minute; returns the count so far. */
async function hit(db: D1Database, key: string, minute: number): Promise<number> {
  const r = await db.prepare(
    "INSERT INTO share_hits (key, minute, count) VALUES (?, ?, 1) ON CONFLICT (key, minute) DO UPDATE SET count = count + 1 RETURNING count",
  ).bind(key, minute).first<{ count: number }>();
  return r!.count;
}
const EXT_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", tif: "image/tiff" };

type Share = { id: string; target_type: string; target_id: string; allow_download: number; created_by: string };

export const publicShares = new Hono<HEnv>();

publicShares.use("*", async (c, next) => {
  await next();
  const h = c.res.headers;
  h.set("Cache-Control", "private, no-store");
  h.set("Referrer-Policy", "no-referrer");
  h.set("X-Robots-Tag", "noindex, nofollow");
  h.set("X-Content-Type-Options", "nosniff");
  if ((h.get("Content-Type") ?? "").startsWith("text/html"))
    h.set("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
});

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const CSS = `*{box-sizing:border-box}body{margin:0;font:16px/1.4 system-ui,sans-serif;background:#111;color:#eee}
header{padding:16px}h1{margin:0;font-size:1.25rem;font-weight:600}p.empty{padding:0 16px;color:#aaa}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:4px;padding:0 4px 16px}
.tile{display:block;aspect-ratio:1;overflow:hidden;background:#222}.tile img{width:100%;height:100%;object-fit:cover;display:block}
.viewer{display:none;position:fixed;inset:0;background:#000;z-index:1}.viewer:has(.slide:target){display:block}
.strip{display:flex;height:100%;overflow-x:auto;overflow-y:hidden;scroll-snap-type:x mandatory;overscroll-behavior:contain;scrollbar-width:none}
.strip::-webkit-scrollbar{display:none}
.slide{flex:0 0 100%;height:100%;scroll-snap-align:center;scroll-snap-stop:always;display:flex;flex-direction:column;align-items:center;justify-content:center}
.count{color:#999;font-size:.85rem}
figure{margin:0;display:flex;flex-direction:column;align-items:center;max-width:100vw;pointer-events:none}
figure img{max-width:100vw;max-height:80vh;object-fit:contain}.r90 figure img,.r270 figure img{max-width:80vh;max-height:100vw}
figcaption{padding:12px 16px;text-align:center;color:#ddd}figcaption small{display:block;color:#999}
nav{position:relative;display:flex;align-items:center;gap:8px;padding:8px}nav a{color:#9cf;text-decoration:none;font-size:1.1rem;padding:10px 14px}nav a[aria-label]{font-size:1.6rem;line-height:1}
.r90 img{transform:rotate(90deg)}.r180 img{transform:rotate(180deg)}.r270 img{transform:rotate(270deg)}
.single{display:flex;flex-direction:column;align-items:center}.single img{max-width:100vw;max-height:85vh}
.single.r90 img,.single.r270 img{max-width:85vh;max-height:100vw}footer{padding:16px;color:#777;font-size:.8rem;text-align:center}`;

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`;

const NOT_FOUND = page("Not available", `<header><h1>This link is not available</h1></header><p class="empty">It may have expired or been turned off.</p>`);
const notFound = (c: any) => c.html(NOT_FOUND, 404);

/** The live share for the token in the path, a 429 when over the rate limit, or null. */
async function open(c: any): Promise<Share | Response | null> {
  const token = c.req.param("token");
  if (!TOKEN_RE.test(token)) return null;
  const db: D1Database = c.env.DB;
  const ip = c.req.header("CF-Connecting-IP") ?? "";
  const minute = Math.floor(Date.now() / 60_000);
  const tooMany = () => c.text("Too many requests", 429, { "Retry-After": "60" });
  if ((await hit(db, await sha256Hex(`ip|${ip}`), minute)) > IP_RATE_LIMIT) return tooMany();
  if (prunedMinute !== minute) {
    prunedMinute = minute;
    await db.prepare("DELETE FROM share_hits WHERE minute < ?").bind(minute - 1).run();
  }
  const hash = await sha256Hex(token);
  if ((await hit(db, await sha256Hex(`${hash}|${ip}`), minute)) > RATE_LIMIT) return tooMany();
  return db.prepare(
    "SELECT id, target_type, target_id, allow_download, created_by FROM shares WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?",
  ).bind(hash, Date.now()).first<Share>();
}

const rot = (r: number) => (r ? ` r${r}` : "");

publicShares.get("/:token", async (c) => {
  const s = await open(c);
  if (s instanceof Response) return s;
  if (!s) return notFound(c);
  const db = c.env.DB;
  const ids = await targetPhotoIds(db, s.target_type, s.target_id);
  if (!ids) return notFound(c);
  const states = await checkEgress(db, ids, "share", { requested_by: s.created_by, share_id: s.id });
  const shownIds = ids.filter((id) => states.get(id) === "allowed");
  if (s.target_type === "photo" && !shownIds.length) return notFound(c);
  await db.prepare("UPDATE shares SET view_count = view_count + 1, last_viewed_at = ? WHERE id = ?").bind(Date.now(), s.id).run();
  const { results } = shownIds.length
    ? await db.prepare("SELECT id, rotation FROM photos WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(shownIds)).all<{ id: string; rotation: number }>()
    : { results: [] as { id: string; rotation: number }[] };
  const byId = new Map((await withListFields(db, results)).map((p) => [p.id, p]));
  const photos = shownIds.map((id) => byId.get(id)!).filter(Boolean);
  const base = `/s/${esc(c.req.param("token"))}/img`;
  const title = (await targetTitle(db, s.target_type, s.target_id)) ?? "Photos";
  const caption = (p: (typeof photos)[number]) =>
    p.caption || p.date_label ? `<figcaption>${esc(p.caption ?? "")}${p.date_label ? `<small>${esc(p.date_label)}</small>` : ""}</figcaption>` : "";
  const download = (id: string) => (s.allow_download ? `<a href="${base}/original/${id}" download>Download</a>` : "");
  const alt = (p: (typeof photos)[number]) => esc(p.caption ?? "Photo");

  if (s.target_type === "photo") {
    const p = photos[0];
    return c.html(page(title,
      `<div class="single${rot(p.rotation)}"><figure><img src="${base}/web/${p.id}" alt="${alt(p)}">${caption(p)}</figure>` +
      `<nav>${download(p.id)}</nav></div>`));
  }
  const grid = photos.map((p) => `<a class="tile${rot(p.rotation)}" href="#p-${p.id}"><img src="${base}/thumb/${p.id}" alt="${alt(p)}" loading="lazy"></a>`).join("");
  // One full-screen strip of slides: swipe left/right scrolls it (CSS scroll snap, no script; the CSP allows none).
  // Tapping a tile targets its slide, which opens the viewer and scrolls the strip to it.
  const slides = photos.map((p, i) => {
    const prev = photos[i - 1], next = photos[i + 1];
    return `<section class="slide${rot(p.rotation)}" id="p-${p.id}">` +
      `<figure><img src="${base}/web/${p.id}" alt="${alt(p)}" loading="lazy">${caption(p)}</figure>` +
      `<nav>${prev ? `<a href="#p-${prev.id}" aria-label="Previous">&#8249;</a>` : ""}<a href="#">Close</a>${download(p.id)}` +
      `<span class="count">${i + 1} / ${photos.length}</span>` +
      `${next ? `<a href="#p-${next.id}" aria-label="Next">&#8250;</a>` : ""}</nav></section>`;
  }).join("");
  const boxes = `<div class="viewer"><div class="strip">${slides}</div></div>`;
  return c.html(page(title,
    `<header><h1>${esc(title)}</h1></header>` +
    (photos.length ? `<main class="grid">${grid}</main>${boxes}` : `<p class="empty">No photos to show.</p>`) +
    `<footer>Shared from a family photo archive</footer>`));
});

publicShares.get("/:token/img/:kind/:id", async (c) => {
  const { kind, id } = c.req.param();
  if (!["thumb", "web", "original"].includes(kind) || !ID_RE.test(id)) return notFound(c);
  const s = await open(c);
  if (s instanceof Response) return s;
  if (!s || (kind === "original" && !s.allow_download)) return notFound(c);
  const db = c.env.DB;
  if (!(await inTarget(db, s.target_type, s.target_id, id))) return notFound(c);
  const state = (await checkEgress(db, [id], kind === "original" ? "download" : "share", { requested_by: s.created_by, share_id: s.id })).get(id);
  if (state !== "allowed") return notFound(c);
  const row = await db.prepare("SELECT ext FROM photos WHERE id = ?").bind(id).first<{ ext: string }>();
  const obj = row && (await c.env.BUCKET.get(kind === "original" ? `originals/${id}.${row.ext}` : `${kind}/${id}.webp`));
  if (!obj) return notFound(c);
  if (kind === "original") await audit(db, `share:${s.id}`, "download", "photo", id, { share_id: s.id }).run();
  return new Response(obj.body, {
    headers: {
      "Content-Type": kind === "original" ? EXT_TYPES[row!.ext] : "image/webp",
      "Content-Length": String(obj.size),
      ...(kind === "original" ? { "Content-Disposition": `attachment; filename="${id}.${row!.ext}"` } : {}),
    },
  });
});

publicShares.all("*", (c) => notFound(c));

