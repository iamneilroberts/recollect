import { useEffect, useState } from "react";
import { api, imgUrl, placeName, plural, scans, setPhotoList, useMe, type ImgInfo } from "./api";
import { TodoList } from "./Review";
import { loadTodo, MEMBER_TODOS, type Card } from "./todo";
import { Blur } from "./Sensitive";
import { FeedbackLink } from "./Feedback";
import { FamilyWeek, tz, type Kudos } from "./Kudos";
import { HomeGoals } from "./Goals";
import { YearCard } from "./Year";
import { HomeNotices } from "./Notices";
import { GearIcon } from "./Settings";
import { InviteButton } from "./Join";
import { Bell } from "./Activity";

type Named = { id: string; name: string; photos: number };
export type HomeData = {
  name: string | null; added: number; recent: ImgInfo[]; enriched: number; named: Named[];
  places: { id: string; name: string | null; city: string | null }[]; events: { id: string; name: string }[];
  notes: { id: string; text: string; target_type: string; target_id: string; photos: number }[];
};
type BatchRow = { id: string; title: string; active: boolean; photo_count: number };
type UploadStatus = { queued: number; processing: number; failed: number };
type Night = { last: { started_at: number; checked: number; fixes: number; reverted: number } | null };

const greeting = () => { const h = new Date().getHours(); return h < 5 ? "Good evening" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"; };
const short = (s: string, n = 48) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const targetHref = (t: string, id: string) => `#/${t === "batch" ? "batches" : t === "person" ? "people" : `${t}s`}/${id}`;

export type NewsLine = { key: string; text: string; href?: string };
/** "New this week": newly named people, new places, events and notes (Home, and an occasional card in the members' feed). */
export const newsLines = (d: HomeData, nightFixes = 0): NewsLine[] => [
  ...d.named.map((p) => ({ key: `n${p.id}`, text: `${p.name} is now named in ${plural(p.photos, "photo")}`, href: `#/people/${p.id}` })),
  ...d.places.map((p) => ({ key: `p${p.id}`, text: `New place: ${[placeName(p), p.name ? p.city : null].filter(Boolean).join(", ")}`, href: `#/places/${p.id}` })),
  ...d.events.map((e) => ({ key: `e${e.id}`, text: `New event: ${e.name}`, href: `#/events/${e.id}` })),
  ...d.notes.map((n) => ({ key: `t${n.id}`, text: `Note “${short(n.text)}”${n.photos ? ` filled in ${plural(n.photos, "photo")}` : " was added"}`, href: targetHref(n.target_type, n.target_id) })),
  ...(nightFixes > 0 ? [{ key: "night", text: `Overnight, Recollect fixed ${plural(nightFixes, "detail")} on its own` }] : []),
];
export function NewsList({ lines }: { lines: NewsLine[] }) {
  return <ul className="news">{lines.map((l) => <li key={l.key}>{l.href ? <a href={l.href}>{l.text}</a> : l.text}</li>)}</ul>;
}

/** #40: the signed-in landing page. Add photos, what is waiting for you, what is new this week. */
export function Home() {
  const [d, setD] = useState<HomeData | null>(null);
  const [cards, setCards] = useState<Card[] | null>(null);
  const [batches, setBatches] = useState<BatchRow[] | null>(null);
  const [up, setUp] = useState<UploadStatus | null>(null);
  const [night, setNight] = useState<Night["last"]>(null);
  const [kudos, setKudos] = useState<Kudos | null>(null);
  const [error, setError] = useState("");
  const me = useMe();

  useEffect(() => {
    api<HomeData>("GET", "/api/home").then(setD).catch((e) => setError(`What's new didn't load (${e.message}). Reload the page to try again.`));
    // Waiting for you: GET /api/attention when the server has it, else the Review to-do counts
    api<{ cards: Card[] }>("GET", "/api/attention").then((r) => r.cards)
      .catch(() => loadTodo().then((r) => r.cards))
      .then((cs) => setCards(cs.filter((c) => c.count > 0))).catch(() => setCards([]));
    api<{ batches: BatchRow[] }>("GET", "/api/batches").then((r) => setBatches(r.batches)).catch(() => setBatches([]));
    api<UploadStatus>("GET", "/api/uploads/status").then(setUp).catch(() => {});
    api<Night>("GET", "/api/backfill").then((r) => setNight(r.last)).catch(() => {}); // overnight fixes (#39), when the server has them
    api<Kudos>("GET", `/api/kudos?tz=${tz()}`).then(setKudos).catch(() => {});
  }, []);

  const mine = cards?.filter((c) => MEMBER_TODOS.has(c.kind)) ?? [];
  const waiting = mine.reduce((n, c) => n + c.count, 0);
  const active = batches?.find((b) => b.active);
  const last = active ?? batches?.find((b) => b.id !== "unsorted");
  const reading = up ? up.queued + up.processing : 0;
  const nightFixes = night && night.started_at > Date.now() - 7 * 864e5 ? night.fixes - night.reverted : 0;

  const lines = d ? newsLines(d, nightFixes) : [];

  const sub = d && cards
    ? [d.enriched ? `${plural(d.enriched, "photo")} got new details this week.` : "",
       waiting ? `${plural(waiting, "thing")} ${waiting === 1 ? "is" : "are"} waiting for you.` : "Nothing waiting for you. Here's what's new."].filter(Boolean).join(" ")
    : "";

  return (
    <main className="page home">
      <div className="hometop">
        <a className="wordmark homemark" href="#/">Recollect</a>
        <Bell className="homebell" />
        <a className="homegear" href="#/settings" aria-label="Settings"><GearIcon /></a>
      </div>
      <h2>{d?.name ? `${greeting()}, ${d.name}` : "Welcome back"}</h2>
      {sub && <p className="sub">{sub}</p>}
      {error && <p className="error">{error}</p>}
      <p className="homeinvite"><InviteButton /></p>

      {/* #24: two columns at desktop width (style.css); on a phone these wrappers are display:contents */}
      <div className="homecols">
        <div className="homecol homemain">
          {scans(me) && <section className="card addcard" aria-label="Add photos">
            <p className="sub">
              {active ? <><span className="dot" /> Scanning now: “{active.title}”</>
                : last ? <>Last scanned: “{last.title}” · {plural(last.photo_count, "photo")}</>
                : "Scan a pile of prints, or upload scans you already have."}
            </p>
            <div className="row">
              <a className="big btnlink primary" href={active ? `#/batches/${active.id}` : "#/batches?new=1"}>{active ? "See scans" : "Start scanning"}</a>
              <a className="big btnlink" href={last ? `#/batches/${last.id}?tab=scan` : "#/batches?new=1"}>Upload scans</a>
            </div>
            {up && (reading > 0 || up.failed > 0) && (
              <p className="sub">
                {reading > 0 && `${plural(reading, "photo")} still being read…`}
                {reading > 0 && up.failed > 0 && " · "}
                {up.failed > 0 && <span className="uperr">{plural(up.failed, "upload")} didn't go through. Open the batch to try again.</span>}
              </p>
            )}
          </section>}

          <HomeNotices />

          <a className="sccard" href="#/feed"><span aria-hidden="true">📖</span> <strong>Scroll the family album</strong><span className="sc-go" aria-hidden="true">›</span></a>

          <h3>Waiting for you</h3>
          {cards && mine.length === 0 && <p className="sub">All done. Thank you!</p>}
          {cards && <TodoList cards={cards} admin={me?.role === "admin"} />}
        </div>
        <div className="homecol homeside">
          <HomeGoals />

          <YearCard />

          {kudos && <><h3>The family's week</h3><FamilyWeek w={kudos.week} /></>}

          <div className="homenew">
            <h3>New this week</h3>
            {d && d.recent.length > 0 && (
              <div className="hstrip">
                {d.recent.map((p) => (
                  <a key={p.id} className="cell" href={`#/photo/${p.id}`} aria-label="Open photo" onClick={() => setPhotoList(d.recent.map((x) => x.id))}>
                    <Blur on={p.sensitive}><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" /></Blur>
                  </a>
                ))}
                {d.added > d.recent.length && <a className="cell more" href="#/photos">+{d.added - d.recent.length}</a>}
              </div>
            )}
            {lines.length > 0 && <NewsList lines={lines} />}
            {d && !d.recent.length && !lines.length && <p className="sub">Nothing new this week. Scan a few prints and they'll show up here.</p>}
          </div>
        </div>
      </div>
      <p className="who">{me && !scans(me) && <><a href="#/batches?new=1">Add photos</a> · </>}<FeedbackLink /> · <a href="#/settings">Settings</a></p>
    </main>
  );
}
