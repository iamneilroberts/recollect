import { useCallback, useEffect, useRef, useState } from "react";
import { api, imgUrl, plural, scans, setPhotoList, useMe, usePeopleLabels, type Crop, type ImgInfo } from "./api";
import { FaceCrop } from "./Faces";
import { Blur } from "./Sensitive";
import { tz, weekLine, type Kudos } from "./Kudos";
import { GoalRow, names, type Goal } from "./Goals";
import { HomeNotices } from "./Notices";
import { InviteButton } from "./Join";
import { Bell } from "./Activity";
import { GearIcon } from "./Settings";
import { NewsList, newsLines, type HomeData, type NewsLine } from "./Home";
import { BoardCard, boardExtras, loadStrip, ScoreStrip, type BoardExtra } from "./Leaderboard";
import { encodeMentions, MentionInput, MentionText, useMembers } from "./Mention";
import { CaptionBox } from "./Note";

// The scroll feed (#/feed, and Home for members): the family album as a feed, one photo per card, with reactions, the
// newest comment and at most one quick question. The server ranks it (worker/src/scroll.ts). The one-at-a-time help feed
// (#/feed/:kind) stays as "Just questions". Every answer here uses the same route as the rest of the app.

type Tile = Crop & { face_id: string };
type Reaction = { emoji: string; count: number; mine: boolean };
type Question = { kind: "face"; face: Tile; person: { id: string; name: string } } | { kind: "date" } | { kind: "who"; face: Tile };
type Post = {
  id: string; copies_v: number; rotation: number; width: number; height: number;
  caption: string | null; date_label: string | null; sensitive: boolean;
  people: { id: string; name: string }[];
  reactions: Reaction[];
  comments: { count: number; newest: { author_name: string; text: string; created_at: number; mine: boolean } | null };
  question: Question | null;
};
type Page = { photos: Post[]; next: string | null; emojis: string[] };
type Extra = { kind: "new"; photos: ImgInfo[]; added: number } | { kind: "year"; year: number; total: number; photos: ImgInfo[] } | { kind: "week"; line: string } | { kind: "goals"; goals: Goal[] } | { kind: "news"; lines: NewsLine[] } | BoardExtra;
type Stats = { today: { total: number } };

/** The feed as it was when a photo or person was opened from it, so Back lands on the same card. One per page load,
 *  kept 30 minutes; coming in any other way (Home's card, a reload) starts at the top. */
type Kept = { posts: Post[]; next: string | null; emojis: string[]; answered: Record<string, string>; extras: Extra[]; helped: number; y: number; at: number; left?: string;
  /** the top line's height then: it loads again on the way back (notices, uploads), so Back corrects for any change */
  h?: number };
let kept: Kept | null = null;
const KEEP_MS = 30 * 60_000;

/** Cards that were on screen, sent in batches of up to 50 so the feed leaves them out for a few days. A batch that
 *  fails on the way (offline, a server error) goes back in the queue. keepalive: the page is going away (pagehide). */
const unsent = new Set<string>();
async function sendSeen(keepalive = false) {
  const sends: Promise<void>[] = [];
  while (unsent.size) {
    const ids = [...unsent].slice(0, 50);
    ids.forEach((id) => unsent.delete(id));
    sends.push(fetch("/api/scroll/seen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ photo_ids: ids }), keepalive })
      .then((r) => { if (r.status >= 500) throw new Error(); }) // a 4xx would fail again: drop it
      .catch(() => ids.forEach((id) => unsent.add(id))));
    if (!keepalive) break; // the regular flush sends one batch per call
  }
  await Promise.all(sends);
}

const DECADES = [1930, 1940, 1950, 1960, 1970, 1980, 1990, 2000, 2010];
/** Which posts an extra card follows: the 4th, 12th and 20th, so at most one in every 8 photos. */
const extraAfter = (i: number) => (i >= 3 && (i - 3) % 8 === 0 ? (i - 3) / 8 : -1);
/** How many extra cards n posts have room for; a feed that ends early shows the rest above its end card. */
const slotsUsed = (n: number) => (n >= 4 ? Math.floor((n - 4) / 8) + 1 : 0);

/** home: the members' Home (#/), with a slim line of notices, Invite, the bell and settings above the cards. */
export function Scroll({ home = false }: { home?: boolean }) {
  const fresh = !kept || Date.now() - kept.at > KEEP_MS || !/^#\/(photo|people)\//.test(kept.left ?? "");
  const start = fresh ? null : kept;
  const [posts, setPosts] = useState<Post[]>(start?.posts ?? []);
  const [next, setNext] = useState<string | null | undefined>(start ? start.next : undefined); // undefined: nothing loaded yet
  const [emojis, setEmojis] = useState<string[]>(start?.emojis ?? []);
  const [answered, setAnswered] = useState<Record<string, string>>(start?.answered ?? {});
  const [extras, setExtras] = useState<Extra[]>(start?.extras ?? []);
  const [helped, setHelped] = useState(start?.helped ?? 0); // kept too, so the line above the cards keeps its height
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  const end = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const labels = usePeopleLabels(posts.length);
  const me = useMe();
  // a scanner's batch in progress and uploads still being read or failed, for the top line (as Home's scan card)
  const [batch, setBatch] = useState<{ active?: string; last?: string }>({});
  const [up, setUp] = useState<{ queued: number; processing: number; failed: number } | null>(null);
  useEffect(() => {
    if (!home || !scans(me)) return;
    api<{ batches: { id: string; active: boolean }[] }>("GET", "/api/batches").then((r) => {
      setBatch({ active: r.batches.find((b) => b.active)?.id, last: (r.batches.find((b) => b.active) ?? r.batches.find((b) => b.id !== "unsorted"))?.id });
    }).catch(() => {});
    api<{ queued: number; processing: number; failed: number }>("GET", "/api/uploads/status").then(setUp).catch(() => {});
  }, [home, me]);
  const reading = up ? up.queued + up.processing : 0;

  const load = useCallback(async (cursor: string | null | undefined) => {
    if (busy.current || cursor === null) return;
    busy.current = true;
    setLoading(true);
    try {
      await sendSeen(); // what was on screen stays out of the next page
      const r = await api<Page>("GET", `/api/scroll${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      setPosts((ps) => { const have = new Set(ps.map((p) => p.id)); return [...ps, ...r.photos.filter((p) => !have.has(p.id))]; });
      setEmojis(r.emojis);
      setNext(r.next);
      setError("");
    } catch (e) {
      setError(`The album didn't load (${(e as Error).message}).`);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, []);

  // first visit: the first page and the occasional extra cards; coming back: where you were
  useEffect(() => {
    if (start) {
      // the same spot below the top line, which loads again (notices, uploads) and may change height while it settles
      const el = head.current!;
      const go = () => scrollTo(0, start.y + el.offsetHeight - (start.h ?? el.offsetHeight));
      requestAnimationFrame(() => requestAnimationFrame(go));
      const ro = new ResizeObserver(() => requestAnimationFrame(go));
      ro.observe(el);
      const stop = () => ro.disconnect(); // after a few seconds, or as soon as the person scrolls
      const t = setTimeout(stop, 3000);
      addEventListener("touchstart", stop, { passive: true });
      addEventListener("wheel", stop, { passive: true });
      return () => { stop(); clearTimeout(t); removeEventListener("touchstart", stop); removeEventListener("wheel", stop); };
    }
    kept = null;
    window.scrollTo(0, 0);
    load(undefined);
    Promise.all([
      api<HomeData>("GET", "/api/home").catch(() => null),
      api<{ year: number; total: number; photos: ImgInfo[] }>("GET", "/api/year?pick=random&limit=8").catch(() => null),
      api<Kudos>("GET", `/api/kudos?tz=${tz()}`).catch(() => null),
      api<{ goals: Goal[] }>("GET", "/api/goals").catch(() => null),
      loadStrip().catch(() => null),
    ]).then(([home, year, kudos, goals, strip]) => {
      const line = kudos ? weekLine(kudos.week) : "";
      setExtras([
        ...(home?.recent.length ? [{ kind: "new" as const, photos: home.recent, added: home.added }] : []),
        ...(goals?.goals.length ? [{ kind: "goals" as const, goals: goals.goals }] : []),
        ...boardExtras(strip),
        ...(home && newsLines(home).length ? [{ kind: "news" as const, lines: newsLines(home).slice(0, 5) }] : []),
        ...(year?.photos.length ? [{ kind: "year" as const, year: year.year, total: year.total, photos: year.photos }] : []),
        ...(line ? [{ kind: "week" as const, line }] : []),
      ]);
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { api<Stats>("GET", `/api/help/stats?tz=${tz()}`).then((s) => setHelped(s.today.total)).catch(() => {}); }, []);

  // keep the feed for Back; remember the scroll position while this page is the one showing
  useEffect(() => { kept = { posts, next: next ?? null, emojis, answered, extras, helped, y: kept?.y ?? 0, h: kept?.h, at: Date.now() }; }, [posts, next, emojis, answered, extras, helped]);
  useEffect(() => {
    const here = (location.hash || "#/").split("?")[0]; // #/feed, or #/ when this is Home
    const f = () => { if (kept && (location.hash || "#/").split("?")[0] === here) { kept.y = scrollY; kept.h = head.current?.offsetHeight; } };
    addEventListener("scroll", f, { passive: true });
    return () => { removeEventListener("scroll", f); if (kept) kept.left = location.hash; };
  }, []);

  // the next page when the end comes near (a new observer reports at once, so a short page asks again)
  useEffect(() => {
    if (next === undefined || next === null || !end.current) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) load(next); }, { rootMargin: "1200px 0px" });
    io.observe(end.current);
    return () => io.disconnect();
  }, [next, posts.length, load]);

  // a card at least half on screen counts as seen
  const seenIo = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    seenIo.current = new IntersectionObserver((es) => {
      for (const e of es) if (e.isIntersecting) { const id = (e.target as HTMLElement).dataset.id; if (id) unsent.add(id); seenIo.current?.unobserve(e.target); }
    }, { threshold: 0.5 });
    const t = setInterval(() => sendSeen(), 5000);
    const away = () => { if (document.visibilityState === "hidden") sendSeen(true); };
    addEventListener("pagehide", away);
    document.addEventListener("visibilitychange", away);
    return () => {
      seenIo.current?.disconnect(); clearInterval(t); sendSeen(true);
      removeEventListener("pagehide", away); document.removeEventListener("visibilitychange", away);
    };
  }, []);
  const watch = useCallback((el: HTMLElement | null) => { if (el) seenIo.current?.observe(el); }, []);

  const change = (id: string, patch: Partial<Post>) => setPosts((ps) => ps.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  const done = (id: string, msg: string, kind?: "face" | "date") => {
    setAnswered((a) => ({ ...a, [id]: msg }));
    if (kind) api<Stats>("POST", "/api/help/log", { kind, n: 1, tz: tz() }).then((s) => setHelped(s.today.total)).catch(() => {});
  };
  const open = (id: string) => { setPhotoList(posts.map((p) => p.id)); location.hash = `#/photo/${id}`; };

  return (
    <main className={"page scroll" + (home ? " sc-home" : "")}>
      <div className="sc-head" ref={head}>
        <div className="sc-top">
          {!home && <h2>Family album</h2>}
          <a className="chip sc-qlink" href="#/feed/all">Just questions</a>
          {home && (
            <span className="sc-tools">
              <InviteButton compact />
              <Bell className="homebell" />
              <a className="homegear" href="#/settings" aria-label="Settings"><GearIcon /></a>
            </span>
          )}
        </div>
        {(home || helped > 0) && (
          <div className="sc-line">
            {home && <HomeNotices compact />}
            {home && me && (scans(me)
              ? <a href={batch.active ? `#/batches/${batch.active}` : "#/batches?new=1"}>{batch.active ? "See scans" : "Start scanning"}</a>
              : <a href="#/batches?new=1">Add photos</a>)}
            {home && (reading > 0 || !!up?.failed) && (
              <a className={up!.failed ? "uperr" : ""} href={batch.last ? `#/batches/${batch.last}` : "#/batches"}>
                {[reading > 0 && `${plural(reading, "photo")} still being read`, up!.failed > 0 && `${plural(up!.failed, "upload")} didn't go through`].filter(Boolean).join(" · ")}
              </a>
            )}
            {helped > 0 && <span className="sub">You helped with {plural(helped, "photo")} today</span>}
          </div>
        )}
        <ScoreStrip />
      </div>
      {posts.map((p, i) => {
        const x = extras[extraAfter(i)];
        return (
          <div key={p.id}>
            <Card p={p} emojis={emojis} labels={labels} answered={answered[p.id]} watch={watch}
              onChange={(patch) => change(p.id, patch)} onDone={(msg, kind) => done(p.id, msg, kind)} onOpen={() => open(p.id)} />
            {x && <ExtraCard x={x} />}
          </div>
        );
      })}
      <div ref={end} />
      {error && <p className="error">{error} <button className="linkish" onClick={() => load(next)}>Try again</button></p>}
      {loading && <p className="sub sc-loading">Loading more photos…</p>}
      {next === null && !loading && extras.slice(slotsUsed(posts.length)).map((x, i) => <ExtraCard key={i} x={x} />)}
      {next === null && !loading && (
        <section className="card sc-end">
          <h3>{posts.length ? "You're all caught up" : "Nothing new to scroll right now"}</h3>
          <p className="sub">New photos show up here as the family scans them, names people and comments.</p>
          <div className="row">
            <a className="btnlink primary" href="#/feed/all">Just questions</a>
            <a className="btnlink" href="#/photos">Photos</a>
          </div>
        </section>
      )}
    </main>
  );
}

function Card({ p, emojis, labels, answered, watch, onChange, onDone, onOpen }: {
  p: Post; emojis: string[]; labels: Map<string, string>; answered?: string; watch: (el: HTMLElement | null) => void;
  onChange: (patch: Partial<Post>) => void; onDone: (msg: string, kind?: "face" | "date") => void; onOpen: () => void;
}) {
  const [err, setErr] = useState("");
  const [editCap, setEditCap] = useState(false);
  const [burst, setBurst] = useState(0);
  const tap = useRef<{ at: number; timer?: number }>({ at: 0 });
  useEffect(() => () => clearTimeout(tap.current.timer), []);
  // images only within about three screens: a long scroll keeps its boxes but lets go of the pictures (iOS memory)
  const box = useRef<HTMLElement | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const io = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { rootMargin: "300% 0px" });
    if (box.current) io.observe(box.current);
    return () => io.disconnect();
  }, []);
  const side = p.rotation % 180 !== 0;
  const w = side ? p.height : p.width, h = side ? p.width : p.height; // as shown, upright

  /** Toggle my reaction; returns the photo's reactions as the server has them (null on failure). */
  async function react(emoji: string): Promise<Reaction[] | null> {
    const before = p.reactions;
    const cur = before.find((r) => r.emoji === emoji);
    const optimistic = cur
      ? before.map((r) => (r.emoji === emoji ? { ...r, count: r.count + (r.mine ? -1 : 1), mine: !r.mine } : r)).filter((r) => r.count > 0)
      : [...before, { emoji, count: 1, mine: true }];
    onChange({ reactions: optimistic });
    try {
      const r = await api<{ reactions: Reaction[] }>("POST", `/api/photos/${p.id}/reactions`, { emoji });
      const now = r.reactions.map(({ emoji, count, mine }) => ({ emoji, count, mine }));
      onChange({ reactions: now });
      return now;
    } catch (e) {
      onChange({ reactions: before });
      setErr(`That didn't save (${(e as Error).message})`);
      return null;
    }
  }
  const loved = (rs: Reaction[]) => rs.some((r) => r.emoji === "❤️" && r.mine);
  /** Double-tap only ever adds ❤️: the route toggles, so if this card was out of date and the tap took it away, add it back. */
  async function love() {
    if (loved(p.reactions)) return;
    const rs = await react("❤️");
    if (rs && !loved(rs)) await react("❤️");
  }
  // one tap opens the photo; two quick taps say ❤️ (and never take it back)
  function onTap() {
    const now = Date.now();
    if (now - tap.current.at < 300) {
      clearTimeout(tap.current.timer);
      tap.current.at = 0;
      setBurst((b) => b + 1);
      love();
      return;
    }
    tap.current.at = now;
    tap.current.timer = window.setTimeout(onOpen, 300);
  }

  return (
    <article className="sc-card" data-id={p.id} ref={(el) => { box.current = el; watch(el); }} aria-label="Photo">
      <div className="sc-photo" style={{ width: `min(100%, calc(70vh * ${w / h}))`, aspectRatio: `${w} / ${h}` }}
        role="button" tabIndex={0} aria-label="Open photo. Double-tap to love it." onClick={onTap} onKeyDown={(e) => { if (e.key === "Enter") onOpen(); }}>
        {near && <Blur on={p.sensitive}>
          <img src={imgUrl("web", p)} alt="" loading="lazy" decoding="async"
            style={{ width: side ? `${(h / w) * 100}%` : "100%", height: side ? `${(w / h) * 100}%` : "100%", transform: `translate(-50%, -50%) rotate(${p.rotation}deg)` }} />
        </Blur>}
        {burst > 0 && <span key={burst} className="sc-burst" aria-hidden="true">❤️</span>}
      </div>
      {p.people.length > 0 && <Who people={p.people} labels={labels} />}
      <div className="sc-emojis" aria-label="Reactions">
        {emojis.map((e) => {
          const r = p.reactions.find((x) => x.emoji === e);
          return (
            <button key={e} className={"sc-emo" + (r?.mine ? " on" : "")} aria-pressed={!!r?.mine} aria-label={`${e}${r ? ` ${r.count}` : ""}`} onClick={() => react(e)}>
              <span aria-hidden="true">{e}</span>{r && <b>{r.count}</b>}
            </button>
          );
        })}
      </div>
      {editCap ? <CaptionBox photoId={p.id} caption={p.caption} onClose={() => setEditCap(false)} onSaved={(c) => c && onChange({ caption: c })} />
        : (p.caption || p.date_label) && (
        <p className="sc-cap">{p.caption}{p.caption && p.date_label ? " · " : ""}{p.date_label && <span className="sub">{p.date_label}</span>}
          {" "}<button className="linkish sc-capedit" onClick={() => setEditCap(true)}>{p.caption ? "Edit caption" : "Add a caption"}</button></p>
      )}
      {err && <p className="error">{err}</p>}
      {answered ? <p className="sc-thanks">{answered}</p> : p.question && <Ask p={p} q={p.question} near={near} labels={labels} onChange={onChange} onDone={onDone} />}
      <Talk p={p} onChange={onChange} onOpen={onOpen} />
    </article>
  );
}

/** Who is in the photo, on one line: first names ("With Ella, Kat, Sal and 6 others"; up to four are all named); a first name two people on the card
 *  share gets the full label. A tap lists everyone as links to their pages. */
function Who({ people, labels }: { people: Post["people"]; labels: Map<string, string> }) {
  const [open, setOpen] = useState(false);
  const full = (x: Post["people"][number]) => labels.get(x.id) ?? x.name;
  const first = (x: Post["people"][number]) => x.name.trim().split(/\s+/)[0];
  const n = new Map<string, number>();
  for (const x of people) n.set(first(x), (n.get(first(x)) ?? 0) + 1);
  const short = people.map((x) => (n.get(first(x))! > 1 ? full(x) : first(x)));
  const line = short.length <= 4 ? names(short) : `${short.slice(0, 3).join(", ")} and ${plural(short.length - 3, "other")}`;
  return (
    <div className="sc-who">
      <button className="linkish" aria-expanded={open} onClick={() => setOpen((o) => !o)}>With {line} <span aria-hidden="true">{open ? "▴" : "▾"}</span></button>
      {open && <div className="chips">{people.map((x) => <a key={x.id} className="chip" href={`#/people/${x.id}`}>{full(x)}</a>)}</div>}
    </div>
  );
}

/** The card's one question, answered here through the same routes as the help feed. */
function Ask({ p, q, near, labels, onChange, onDone }: { p: Post; q: Question; near: boolean; labels: Map<string, string>; onChange: (patch: Partial<Post>) => void; onDone: (msg: string, kind?: "face" | "date") => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    try { await fn(); } catch (e) {
      const m = (e as Error).message;
      if (/someone just answered/.test(m)) onDone("Someone just answered this one.");
      else { setErr(`That didn't save (${m})`); setBusy(false); }
    }
  }
  const notSure = (key: string) => run(async () => { await api("POST", "/api/feed/skip", { key }).catch(() => {}); onDone("No problem. Someone else may know."); });

  if (q.kind === "face") {
    const who = labels.get(q.person.id) ?? q.person.name;
    const face = (body: object, msg: string, named: boolean) => run(async () => {
      await api("POST", `/api/faces/${q.face.face_id}`, { ...body, expect: "suggested" });
      if (named && !p.people.some((x) => x.id === q.person.id)) onChange({ people: [...p.people, q.person] });
      onDone(msg, "face");
    });
    return (
      <div className="sc-ask">
        <div className="sc-q">{near ? <FaceCrop crop={q.face} className="med" /> : <span className="facecrop med" />}<div><p className="fq">Is this {who}?</p><p className="sub">The face looks like {who}'s other photos. Only you can say for sure.</p></div></div>
        <div className="row yn">
          <button className="big primary" disabled={busy} onClick={() => face({ action: "confirm", person_id: q.person.id }, `Thanks! ${who} is named in this photo.`, true)}>Yes</button>
          <button className="big" disabled={busy} onClick={() => face({ action: "reject" }, `Thanks. Not ${who}.`, false)}>No</button>
          <button className="big" disabled={busy} onClick={() => notSure(`face:${q.face.face_id}`)}>Not sure</button>
        </div>
        {err && <p className="error">{err}</p>}
      </div>
    );
  }
  if (q.kind === "date") {
    const date = (d: number) => run(async () => {
      const r = await api<{ applied: { date: number } }>("POST", "/api/photos/bulk", { photo_ids: [p.id], date_earliest: `${d}-01-01`, date_latest: `${d + 9}-12-31` });
      if (!r.applied.date) return onDone("Someone already dated this one.");
      onChange({ date_label: `${d}–${d + 9}` });
      onDone(`Thanks! Saved as the ${d}s.`, "date");
    });
    return (
      <div className="sc-ask">
        <p className="fq">About when was this taken?</p>
        <div className="chips">
          {DECADES.map((d) => <button key={d} type="button" className="chip" disabled={busy} onClick={() => date(d)}>{d}s</button>)}
          <button type="button" className="chip" disabled={busy} onClick={() => notSure(`date:${p.id}`)}>Not sure</button>
        </div>
        {err && <p className="error">{err}</p>}
      </div>
    );
  }
  return (
    <div className="sc-ask">
      <div className="sc-q">{near ? <FaceCrop crop={q.face} className="med" /> : <span className="facecrop med" />}<div><p className="fq">Who is this?</p><p className="sub">Nobody has named this face yet.</p></div></div>
      <div className="row">
        <a className="btnlink primary" href={`#/photo/${p.id}`}>Name them</a>
        <button className="big" disabled={busy} onClick={() => notSure(`face:${q.face.face_id}`)}>Not sure</button>
      </div>
    </div>
  );
}

/** The newest comment, a link to the rest, and a box to add one. */
function Talk({ p, onChange, onOpen }: { p: Post; onChange: (patch: Partial<Post>) => void; onOpen: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const members = useMembers();
  const c = p.comments;
  async function post(e: React.FormEvent) {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    setBusy(true);
    try {
      const r = await api<{ author_name: string | null; text: string; created_at: number }>("POST", `/api/photos/${p.id}/comments`, { text: encodeMentions(t, members) });
      onChange({ comments: { count: c.count + 1, newest: { author_name: r.author_name ?? "You", text: r.text, created_at: r.created_at, mine: true } } });
      setText("");
      setErr("");
    } catch (e) {
      setErr(`Your comment didn't post (${(e as Error).message})`);
    } finally { setBusy(false); }
  }
  return (
    <div className="sc-talk">
      {c.newest && <p className="sc-com"><b>{c.newest.author_name}</b> <MentionText text={c.newest.text} /></p>}
      {c.count > 1 && <button className="linkish sc-all" onClick={onOpen}>View all {c.count} comments</button>}
      <form className="sc-add" onSubmit={post}>
        <MentionInput rows={1} value={text} onChange={setText} placeholder="Add a comment…" maxLength={1000} aria-label="Add a comment" enterKeyHint="send"
          // one line, as before: Enter posts (when no name list is open)
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
        <button className="big" disabled={busy || !text.trim()}>Post</button>
      </form>
      {err && <p className="error">{err}</p>}
    </div>
  );
}

/** Now and then between photos: new scans, the family's goals, what's new this week, a year in the family, or the family's week. */
function ExtraCard({ x }: { x: Extra }) {
  const strip = (photos: ImgInfo[]) => (
    <div className="hstrip">
      {photos.map((p) => (
        <a key={p.id} className="cell" href={`#/photo/${p.id}`} aria-label="Open photo" onClick={() => setPhotoList(photos.map((q) => q.id))}>
          <Blur on={p.sensitive}><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" /></Blur>
        </a>
      ))}
    </div>
  );
  if (x.kind === "board" || x.kind === "moved") return <BoardCard x={x} />;
  if (x.kind === "new")
    return <section className="card sc-extra"><h3>New scans this week</h3>{strip(x.photos)}{x.added > x.photos.length && <a href="#/photos">See all {x.added}</a>}</section>;
  if (x.kind === "news")
    return <section className="card sc-extra"><h3>New this week</h3><NewsList lines={x.lines} /></section>;
  if (x.kind === "goals")
    return <section className="card sc-extra"><h3>Family goals</h3><ul className="goals">{x.goals.map((g) => <GoalRow key={g.id} g={g} />)}</ul></section>;
  if (x.kind === "year")
    return <section className="card sc-extra"><h3>{x.year} in the family</h3>{strip(x.photos)}<a href={`#/year/${x.year}`}>See all {plural(x.total, "photo")} from {x.year}</a></section>;
  return <section className="card sc-extra"><h3>The family's week</h3><p>{x.line}</p></section>;
}
