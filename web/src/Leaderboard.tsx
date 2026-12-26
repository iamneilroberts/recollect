import { useEffect, useState } from "react";
import { api, plural, scans, useMe, usePeopleLabels, type Me } from "./api";
import { Badges, tz, type Badge } from "./Kudos";

// The leaderboard (#/leaderboard), the one-line score at the top of the feed, and the feed's occasional leaderboard
// cards. The server ranks (worker/src/leaderboard.ts): only people above zero, the top 10, and always your own place.

type Entry = { rank: number; name: string; person_id: string | null; score: number; detail: string | null; you: boolean };
type Category = { id: string; title: string; about: string; people: number; top: Entry[]; you: Entry | null };
type Next = Omit<Badge, "earned_at"> & { have: number; need: number };
type Board = { period: string; categories: Category[]; badges: { earned: Badge[]; next: Next[] } };
type Strip = {
  best: { id: string; title: string; rank: number; score: number } | null;
  ever: boolean;
  next: { id: string; title: string; left: number } | null;
  card: { id: string; title: string; top: Entry[] } | null;
  moved: { id: string; title: string; rank: number; was: number } | null;
};
export type BoardExtra = { kind: "board"; id: string; title: string; top: Entry[] } | { kind: "moved"; id: string; title: string; rank: number; was: number };

const PERIODS: [string, string][] = [["week", "This week"], ["month", "This month"], ["all", "All time"]];
const href = (cat: string, period = "week") => `#/leaderboard?cat=${cat}&period=${period}`;

/** Where to go to earn more in each category: the exact place that work is done. */
function raise(id: string, me: Me | null): [string, string] {
  if (id === "faces") return ["#/feed/faces", "Name faces"];
  if (id === "dates") return ["#/feed/basics", "Add dates and places"];
  if (id === "questions") return ["#/feed/questions", "Answer questions"];
  if (id === "captions") return ["#/feed", "Caption photos in the album"];
  if (id === "talk") return ["#/feed", "Comment in the album"];
  return scans(me) ? ["#/batches", "Scan photos"] : ["#/batches?new=1", "Add photos"];
}

/** "You" for me, else the person's label (the same-name rule), else the server's name. */
const useLabel = () => {
  const labels = usePeopleLabels();
  return (e: Entry) => (e.you ? "You" : (e.person_id && labels.get(e.person_id)) || e.name);
};

let stripP: { at: number; p: Promise<Strip> } | null = null;
/** The strip's data, shared by the strip and the feed's cards (one request a minute at most). */
export function loadStrip() {
  if (!stripP || Date.now() - stripP.at > 60_000) {
    const p = api<Strip>("GET", `/api/leaderboard/strip?tz=${tz()}`);
    stripP = { at: Date.now(), p };
    p.catch(() => { stripP = null; });
  }
  return stripP.p;
}

/** The feed's leaderboard cards: who led a category this week, and a category I moved up in. */
export const boardExtras = (s: Strip | null): BoardExtra[] => [
  ...(s?.moved ? [{ kind: "moved" as const, ...s.moved }] : []),
  ...(s?.card ? [{ kind: "board" as const, ...s.card }] : []),
];

/** One line at the top of the feed: my best place this week, the next badge, or how to start. */
export function ScoreStrip() {
  const [s, setS] = useState<Strip | null>(null);
  useEffect(() => { loadStrip().then(setS).catch(() => {}); }, []);
  if (!s) return null;
  const [to, text] = s.best ? [href(s.best.id), `#${s.best.rank} in ${s.best.title.toLowerCase()} this week · ${plural(s.best.score, "point")}`]
    : s.next ? [href("faces", "all"), `${s.next.left} more for the ${s.next.title} badge`]
    : s.ever ? [href("faces"), "See the family leaderboard"]
    : ["#/feed/faces", "Start: name a face"];
  return <a className="sc-score" href={to}><span aria-hidden="true">🏅</span> <span className="sc-score-t">{text}</span> ›</a>;
}

export function BoardCard({ x }: { x: BoardExtra }) {
  const label = useLabel();
  if (x.kind === "moved")
    return (
      <section className="card sc-extra">
        <h3>You moved up</h3>
        <p>You're now #{x.rank} of all time in {x.title.toLowerCase()} (you were #{x.was} at the start of the week).</p>
        <a href={href(x.id, "all")}>See the leaderboard</a>
      </section>
    );
  return (
    <section className="card sc-extra">
      <h3>This week in {x.title.toLowerCase()}</h3>
      <p>{x.top.map((e, i) => <span key={i}>{i > 0 && " · "}{e.you ? <b>{label(e)}</b> : label(e)} {e.score}</span>)}</p>
      <a href={href(x.id)}>See the leaderboard</a>
    </section>
  );
}

function Row({ e, label }: { e: Entry; label: (e: Entry) => string }) {
  return (
    <li className={e.you ? "you" : ""}>
      <span className="lb-rank">#{e.rank}</span>
      <span className="lb-name">{label(e)}{e.detail && <span className="sub">{e.detail}</span>}</span>
      <span className="lb-score">{plural(e.score, "pt")}</span>
    </li>
  );
}

/** #/leaderboard?cat=&period=: one category at a time, with what counts, the top 10, my place and where to earn more. */
export function Leaderboard({ query }: { query: string }) {
  const q = new URLSearchParams(query);
  const period = PERIODS.some(([p]) => p === q.get("period")) ? q.get("period")! : "week";
  const [b, setB] = useState<Board | null>(null);
  const [error, setError] = useState("");
  const me = useMe();
  const label = useLabel();
  useEffect(() => {
    api<Board>("GET", `/api/leaderboard?period=${period}&tz=${tz()}`).then((x) => { setB(x); setError(""); }).catch((e) => setError((e as Error).message));
  }, [period]);
  const c = b?.categories.find((x) => x.id === q.get("cat")) ?? b?.categories[0];
  const [to, act] = raise(c?.id ?? "faces", me);
  return (
    <main className="page board">
      <h2>Family leaderboard</h2>
      <p className="sub">Everyone's help, counted. The top 10 show, and you always see your own place.</p>
      <nav className="seg" aria-label="Period">
        {PERIODS.map(([p, t]) => <a key={p} className={p === period ? "on" : ""} aria-current={p === period ? "page" : undefined} href={href(c?.id ?? "faces", p)}>{t}</a>)}
      </nav>
      {error && <p className="error">The leaderboard didn't load ({error}).</p>}
      {b && c && (
        <>
          <nav className="chips lb-tabs" aria-label="Category">
            {b.categories.map((x) => <a key={x.id} className={"chip" + (x.id === c.id ? " on" : "")} aria-current={x.id === c.id ? "page" : undefined} href={href(x.id, period)}>{x.title}</a>)}
          </nav>
          <section className="card lb-cat">
            <h3>{c.title}</h3>
            <p className="lb-about">{c.about}</p>
            {c.top.length ? <ol className="lb-list">{c.top.map((e, i) => <Row key={i} e={e} label={label} />)}</ol>
              : <p className="sub">Nobody yet{period === "all" ? "" : ` ${PERIODS.find(([p]) => p === period)![1].toLowerCase()}`}. You could be first.</p>}
            {c.you && !c.top.some((e) => e.you) && <ol className="lb-list lb-mine"><Row e={c.you} label={label} /></ol>}
            {!c.you && c.top.length > 0 && <p className="sub">You're not on this board yet.</p>}
            <a className="btnlink primary lb-raise" href={to}>{act} ›</a>
          </section>
          <section className="lb-badges">
            <h3>Badges</h3>
            {b.badges.earned.length ? <Badges list={b.badges.earned} /> : <p className="sub">No badges yet. The first one comes with your first named face.</p>}
            {b.badges.next.length > 0 && (
              <>
                <h4>Next up</h4>
                <ul className="goals">
                  {b.badges.next.map((x) => (
                    <li key={x.id} className="goal">
                      <b>{x.title}</b>
                      <span className="gbar" role="progressbar" aria-valuemin={0} aria-valuemax={x.need} aria-valuenow={x.have} aria-label={x.title}>
                        <span style={{ width: `${Math.round((x.have / x.need) * 100)}%` }} />
                      </span>
                      <span className="sub">{x.about}{x.need > 1 ? ` · ${x.have} of ${x.need}` : ""}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        </>
      )}
    </main>
  );
}
