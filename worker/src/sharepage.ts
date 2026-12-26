// Public share links: /s/:token (no sign-in; the token is the credential). Server-rendered HTML, no SPA assets,
// because everything outside /s/* stays behind Cloudflare Access. Every failure is the same 404 page.
// Rate limit: a D1 counter per (token hash, client IP) per minute, so it holds across isolates.
import { Hono } from "hono";
import { inTarget, targetPhotoIds, targetTitle } from "./albums";
import type { HEnv } from "./batches";
import { audit, checkEgress, egressStates } from "./egress";
import { sha256Hex } from "./priors";
import { withListFields } from "./shown";
import { photoYears } from "./faces";
import { addSuggestion, MAX_OPEN_SUGGESTIONS, MAX_SUGGESTION, openSuggestions, requestTakedown } from "./galleries";
import { addVisitorComment, cleanName, cleanText, liveComments, MAX_LIVE_COMMENTS, MAX_VISITOR_NAME, MAX_VISITOR_TEXT } from "./sharecomments";
import { originalResponse } from "./viewing";
import { editedKey } from "./adjust";

const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const ID_RE = /^[0-9A-Z]{26}$/;
export const RATE_LIMIT = 600; // requests per minute per token and IP (a 500-photo album loads its thumbs at once)
// per IP over all tokens, checked before the token lookup so a flood of made-up tokens is limited too;
// above RATE_LIMIT so one big album still loads
export const IP_RATE_LIMIT = 1200;
export const POST_RATE_LIMIT = 10; // gallery form posts (suggestions, take-outs) per minute per IP
let prunedMinute = 0; // per isolate: old counters are pruned at most once a minute

/** Counts one request against a key for this minute; returns the count so far. */
async function hit(db: D1Database, key: string, minute: number): Promise<number> {
  const r = await db.prepare(
    "INSERT INTO share_hits (key, minute, count) VALUES (?, ?, 1) ON CONFLICT (key, minute) DO UPDATE SET count = count + 1 RETURNING count",
  ).bind(key, minute).first<{ count: number }>();
  return r!.count;
}
const EXT_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", tif: "image/tiff", heic: "image/heic" };

type Share = { id: string; target_type: string; target_id: string; allow_download: number; created_by: string; allow_comments: number };

export const publicShares = new Hono<HEnv>();

publicShares.use("*", async (c, next) => {
  await next();
  const h = c.res.headers;
  h.set("Cache-Control", "private, no-store");
  h.set("Referrer-Policy", "no-referrer");
  h.set("X-Robots-Tag", "noindex, nofollow");
  h.set("X-Content-Type-Options", "nosniff");
  if ((h.get("Content-Type") ?? "").startsWith("text/html") && !h.has("Content-Security-Policy")) h.set("Content-Security-Policy", csp());
});

/** No script except the slideshow's own (by nonce); forms only on a gallery page or one open to comments, and only to this site. */
const csp = (o: { nonce?: string; forms?: boolean } = {}) =>
  `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; ${o.nonce ? `script-src 'nonce-${o.nonce}'; ` : ""}` +
  `base-uri 'none'; form-action ${o.forms ? "'self'" : "'none'"}; frame-ancestors 'none'`;
const isGallery = (s: Share) => s.target_type === "album" && s.target_id.startsWith("gallery:");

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
.single.r90 img,.single.r270 img{max-width:85vh;max-height:100vw}footer{padding:16px;color:#777;font-size:.8rem;text-align:center}
header a.play{color:#9cf;display:inline-block;margin-top:8px}.done{margin:0 16px 12px;padding:10px 12px;background:#223;border-radius:8px}
details{max-width:100vw;padding:0 16px 8px;color:#ccc}summary{cursor:pointer;color:#9cf;padding:6px 0}
form textarea,form input{width:100%;font:inherit;padding:8px;margin:6px 0;background:#222;color:#eee;border:1px solid #555;border-radius:6px}
form button{font:inherit;padding:8px 14px;border-radius:999px;border:1px solid #9cf;background:none;color:#9cf}
.ss{position:fixed;inset:0;background:#000;display:flex;flex-direction:column}.ss figure{flex:1;justify-content:center;min-height:0}
.ss figure img{max-height:calc(100vh - 140px)}.ss.r90 img,.ss .r90 img,.ss .r270 img{max-width:calc(100vh - 140px);max-height:100vw}
.ss nav{justify-content:center;flex-wrap:wrap}.ss nav button{font:inherit;color:#9cf;background:none;border:0;padding:10px 14px;font-size:1.1rem}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}.fine{margin:4px 0;color:#999;font-size:.8rem}.single details,header details{padding:0}`;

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
    "SELECT id, target_type, target_id, allow_download, created_by, allow_comments FROM shares WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?",
  ).bind(hash, Date.now()).first<Share>();
}

const rot = (r: number) => (r ? ` r${r}` : "");

/** The photos this share shows right now (each passed the egress check), in target order; null when the target is gone. */
async function shownPhotos(db: D1Database, s: Share) {
  const ids = await targetPhotoIds(db, s.target_type, s.target_id);
  if (!ids) return null;
  const states = await checkEgress(db, ids, "share", { requested_by: s.created_by, share_id: s.id });
  const shownIds = ids.filter((id) => states.get(id) === "allowed");
  const { results } = shownIds.length
    ? await db.prepare("SELECT id, rotation FROM photos WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(shownIds)).all<{ id: string; rotation: number }>()
    : { results: [] as { id: string; rotation: number }[] };
  const byId = new Map((await withListFields(db, results)).map((p) => [p.id, p]));
  return shownIds.map((id) => byId.get(id)!).filter(Boolean);
}

const DONE: Record<string, string> = {
  suggested: "Thank you. The family will look at your suggestion.",
  commented: "Thank you. The family will see your comment.",
  removed: "That photo is out of this gallery now. The family will review your request.",
};

publicShares.get("/:token", async (c) => {
  const s = await open(c);
  if (s instanceof Response) return s;
  if (!s) return notFound(c);
  const db = c.env.DB;
  const photos = await shownPhotos(db, s);
  if (!photos || (s.target_type === "photo" && !photos.length)) return notFound(c);
  await db.prepare("UPDATE shares SET view_count = view_count + 1, last_viewed_at = ? WHERE id = ?").bind(Date.now(), s.id).run();
  const token = esc(c.req.param("token"));
  const base = `/s/${token}/img`;
  const title = (await targetTitle(db, s.target_type, s.target_id)) ?? "Photos";
  const gallery = isGallery(s);
  // a gallery viewer can suggest a fix or ask for a photo of them to come out (#30)
  const forms = (id: string) => !gallery ? "" :
    `<details><summary>Suggest a correction</summary><form method="post" action="/s/${token}/suggest">` +
    `<input type="hidden" name="photo_id" value="${id}"><textarea name="text" rows="3" maxlength="${MAX_SUGGESTION}" required placeholder="What should it say?"></textarea>` +
    `<button>Send</button></form></details>` +
    `<details><summary>I'm in this photo: take it out</summary><form method="post" action="/s/${token}/remove">` +
    `<input type="hidden" name="photo_id" value="${id}"><input name="reason" maxlength="500" placeholder="Reason (optional)">` +
    `<button>Take it out now</button></form></details>`;
  // lane Q: a visitor's comment, when the link's maker allowed it. It is not shown on the page; the family sees it in the app.
  const comment = (id: string | null) => !s.allow_comments ? "" :
    `<details><summary>${id ? "Leave a comment" : "Leave a comment on these photos"}</summary><form method="post" action="/s/${token}/comment">` +
    (id ? `<input type="hidden" name="photo_id" value="${id}">` : "") +
    `<input name="name" maxlength="${MAX_VISITOR_NAME}" required placeholder="Your name" autocomplete="name">` +
    `<textarea name="text" rows="3" maxlength="${MAX_VISITOR_TEXT}" required placeholder="Who is in it, where or when it was, or a memory"></textarea>` +
    `<label class="hp" aria-hidden="true">Leave this empty <input name="website" tabindex="-1" autocomplete="off"></label>` +
    `<p class="fine">The family will see your name and comment. Other visitors won't.</p><button>Send</button></form></details>`;
  const done = DONE[c.req.query("done") ?? ""];
  const caption = (p: (typeof photos)[number]) =>
    p.caption || p.date_label ? `<figcaption>${esc(p.caption ?? "")}${p.date_label ? `<small>${esc(p.date_label)}</small>` : ""}</figcaption>` : "";
  const download = (id: string) => (s.allow_download ? `<a href="${base}/original/${id}" download>Download</a>` : "");
  const alt = (p: (typeof photos)[number]) => esc(p.caption ?? "Photo");

  if (s.allow_comments) c.header("Content-Security-Policy", csp({ forms: true }));
  if (s.target_type === "photo") {
    const p = photos[0];
    return c.html(page(title,
      (done ? `<p class="done">${esc(done)}</p>` : "") +
      `<div class="single${rot(p.rotation)}"><figure><img src="${base}/web/${p.id}" alt="${alt(p)}">${caption(p)}</figure>` +
      `<nav>${download(p.id)}</nav>${comment(p.id)}</div>`));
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
      `${next ? `<a href="#p-${next.id}" aria-label="Next">&#8250;</a>` : ""}</nav>${forms(p.id)}${comment(p.id)}</section>`;
  }).join("");
  const boxes = `<div class="viewer"><div class="strip">${slides}</div></div>`;
  const play = photos.length > 1 ? `<a class="play" href="/s/${token}/play">&#9654; Slideshow</a>` : "";
  if (gallery) c.header("Content-Security-Policy", csp({ forms: true }));
  return c.html(page(title,
    `<header><h1>${esc(title)}</h1>${play}${photos.length ? comment(null) : ""}</header>` + (done ? `<p class="done">${esc(done)}</p>` : "") +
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
  const row = await db.prepare("SELECT ext, edit_key FROM photos WHERE id = ?").bind(id).first<{ ext: string; edit_key: string | null }>();
  if (row && kind === "original") {
    // a copy with the photo's details embedded (#8)
    const res = await originalResponse(c.env, id, row.ext, { "Content-Disposition": `attachment; filename="${id}.${row.ext}"` });
    if (!res) return notFound(c);
    await audit(db, `share:${s.id}`, "download", "photo", id, { share_id: s.id }).run();
    return res;
  }
  const obj = row && (await c.env.BUCKET.get(editedKey(id, kind, row.edit_key)));
  if (!obj) return notFound(c);
  return new Response(obj.body, {
    headers: {
      "Content-Type": kind === "original" ? EXT_TYPES[row!.ext] : "image/webp",
      "Content-Length": String(obj.size),
      ...(kind === "original" ? { "Content-Disposition": `attachment; filename="${id}.${row!.ext}"` } : {}),
    },
  });
});

// #35 slideshow of what this link shows, oldest to newest: full screen, auto-advance, pause, swipe
publicShares.get("/:token/play", async (c) => {
  const s = await open(c);
  if (s instanceof Response) return s;
  if (!s) return notFound(c);
  const db = c.env.DB;
  const photos = await shownPhotos(db, s);
  if (!photos?.length) return notFound(c);
  const years = await photoYears(db, photos.map((p) => p.id));
  const mid = (id: string) => { const y = years.get(id); return y?.year_lo == null ? Infinity : (y.year_lo + (y.year_hi ?? y.year_lo)) / 2; };
  const sorted = photos.map((p, i) => [p, i] as const).sort(([a, i], [b, j]) => mid(a.id) - mid(b.id) || i - j).map(([p]) => p);
  const token = esc(c.req.param("token"));
  const title = (await targetTitle(db, s.target_type, s.target_id)) ?? "Photos";
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const figs = sorted.map((p, i) =>
    `<figure class="${rot(p.rotation).trim()}"${i ? " hidden" : ""}><img data-src="/s/${token}/img/web/${p.id}" alt="${esc(p.caption ?? "Photo")}">` +
    `<figcaption>${esc(p.caption ?? "")}${p.date_label ? `<small>${esc(p.date_label)}</small>` : ""}<small>${i + 1} / ${sorted.length}</small></figcaption></figure>`).join("");
  const script = `const f=[...document.querySelectorAll(".ss figure")],pb=document.getElementById("pp");let i=0,t=0,on=true,x=null;
function show(n){i=(n+f.length)%f.length;f.forEach((e,k)=>e.hidden=k!==i);for(const k of [i,(i+1)%f.length]){const m=f[k].querySelector("img");if(!m.src)m.src=m.dataset.src}}
function tick(){clearTimeout(t);if(on)t=setTimeout(()=>{show(i+1);tick()},5000)}
function go(d){show(i+d);tick()}
function pause(v){on=v;pb.textContent=on?"Pause":"Play";tick()}
document.getElementById("pv").onclick=()=>go(-1);document.getElementById("nx").onclick=()=>go(1);pb.onclick=()=>pause(!on);
document.getElementById("fs").onclick=()=>{const d=document.documentElement;document.fullscreenElement?document.exitFullscreen():d.requestFullscreen&&d.requestFullscreen()};
addEventListener("keydown",e=>{if(e.key==="ArrowLeft")go(-1);else if(e.key==="ArrowRight")go(1);else if(e.key===" "){e.preventDefault();pause(!on)}});
addEventListener("touchstart",e=>{x=e.touches[0].clientX},{passive:true});
addEventListener("touchend",e=>{if(x===null)return;const d=e.changedTouches[0].clientX-x;x=null;if(Math.abs(d)>40)go(d<0?1:-1)});
show(0);tick();`;
  c.header("Content-Security-Policy", csp({ nonce }));
  return c.html(page(`${title}: slideshow`,
    `<div class="ss">${figs}<nav><button id="pv" aria-label="Previous">&#8249;</button><button id="pp">Pause</button>` +
    `<button id="nx" aria-label="Next">&#8250;</button><button id="fs">Full screen</button><a href="/s/${token}">Close</a></nav></div>` +
    `<script nonce="${nonce}">${script}</script>`));
});

/** Counts a form post against this IP (all links together); a 429 page when over POST_RATE_LIMIT a minute. */
async function postLimited(c: any): Promise<Response | null> {
  const minute = Math.floor(Date.now() / 60_000);
  if ((await hit(c.env.DB, await sha256Hex(`post|${c.req.header("CF-Connecting-IP") ?? ""}`), minute)) > POST_RATE_LIMIT)
    return c.html(page("Please wait", `<header><h1>Please wait a minute</h1></header><p class="empty">Too many sent from here just now. Try again shortly.</p>`), 429, { "Retry-After": "60" });
  return null;
}

/** A form post on a gallery link: the share and photo, when the photo is in the gallery now. */
async function galleryPost(c: any): Promise<{ s: Share; photo: string; form: Record<string, unknown> } | Response> {
  const s = await open(c);
  if (s instanceof Response) return s;
  if (!s || !isGallery(s)) return notFound(c);
  const limited = await postLimited(c);
  if (limited) return limited;
  const form = await c.req.parseBody().catch(() => ({}));
  const photo = typeof form.photo_id === "string" ? form.photo_id : "";
  if (!ID_RE.test(photo) || !(await inTarget(c.env.DB, s.target_type, s.target_id, photo))) return notFound(c);
  return { s, photo, form };
}

publicShares.post("/:token/suggest", async (c) => {
  const r = await galleryPost(c);
  if (r instanceof Response) return r;
  const text = typeof r.form.text === "string" ? r.form.text.trim().slice(0, MAX_SUGGESTION) : "";
  if (text && (await openSuggestions(c.env.DB, r.s.target_id.slice(8))) >= MAX_OPEN_SUGGESTIONS)
    return c.html(page("Thank you", `<header><h1>Thank you</h1></header><p class="empty">The family has many suggestions to look at already. Please try again in a few days.</p>`), 429);
  if (text) await addSuggestion(c.env.DB, r.s.target_id.slice(8), r.photo, r.s.id, text);
  return c.redirect(`/s/${c.req.param("token")}?done=suggested`, 303);
});

// anyone viewing can take a photo out at once; a member reviews it in the app
publicShares.post("/:token/remove", async (c) => {
  const r = await galleryPost(c);
  if (r instanceof Response) return r;
  const reason = typeof r.form.reason === "string" ? r.form.reason.trim().slice(0, 500) || null : null;
  await requestTakedown(c.env.DB, r.s.target_id.slice(8), r.photo, r.s.id, reason);
  return c.redirect(`/s/${c.req.param("token")}?done=removed`, 303);
});

// lane Q: a visitor's comment on a photo the link shows now, or on the whole album. Plain text, stored as typed and
// escaped wherever it is shown. A filled-in hidden box (a bot) is thanked and dropped.
publicShares.post("/:token/comment", async (c) => {
  const s = await open(c);
  if (s instanceof Response) return s;
  if (!s || !s.allow_comments) return notFound(c);
  const limited = await postLimited(c);
  if (limited) return limited;
  const db = c.env.DB;
  const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
  const photo = typeof form.photo_id === "string" && form.photo_id ? form.photo_id : null;
  if (photo === null ? s.target_type === "photo" : !ID_RE.test(photo) || !(await inTarget(db, s.target_type, s.target_id, photo)))
    return notFound(c);
  // only a photo the page shows: never one that is hidden, sensitive, blocked or waiting for an OK
  if (photo && (await egressStates(db, [photo])).get(photo) !== "allowed") return notFound(c);
  const back = `/s/${c.req.param("token")}?done=commented`;
  if (typeof form.website === "string" && form.website.trim()) return c.redirect(back, 303);
  const name = cleanName(form.name), text = cleanText(form.text);
  if (!name || name.length > MAX_VISITOR_NAME || !text || text.length > MAX_VISITOR_TEXT)
    return c.html(page("Please check", `<header><h1>Please add your name and a comment</h1></header><p class="empty">A name up to ${MAX_VISITOR_NAME} letters and a comment up to ${MAX_VISITOR_TEXT}. Go back to try again.</p>`), 400);
  if ((await liveComments(db, s.id)) >= MAX_LIVE_COMMENTS)
    return c.html(page("Thank you", `<header><h1>Thank you</h1></header><p class="empty">The family has many comments to read already. Please try again in a few days.</p>`), 429);
  await addVisitorComment(db, s.id, photo, name, text);
  return c.redirect(back, 303);
});

publicShares.all("*", (c) => notFound(c));

