import { useEffect, useState } from "react";
import { imgUrl, recheck, useMe, type ReviewPhoto } from "./api";
import { loadTodo, MEMBER_TODOS, type Card } from "./todo";
import { Blur } from "./Sensitive";

/** The order of the last Review list, so "Next photo" can follow it. */
export let reviewQueue: string[] = [];
export const setReviewQueue = (ids: string[]) => { reviewQueue = ids; };

/** One to-do row: a count and a title; grey "All done" at zero. */
export function TodoRow({ c, children }: { c: Card; children?: React.ReactNode }) {
  const body = (
    <>
      <span className="tcount">{c.count > 99 ? "99+" : c.count || "✓"}</span>
      <span className="tbody"><b>{c.title}</b>{c.sub && <span className="sub">{c.count ? c.sub : "All done"}</span>}</span>
    </>
  );
  const ai = c.kind === "changes" || c.kind === "auto" ? " ai" : c.kind === "shared" ? " shared" : ""; // AI guesses wear the pencil style; visitors' words the postmark
  if (!c.count) return <li className="todo zero"><div>{body}</div></li>;
  return <li className={`todo${ai}`}>{children ? <div>{body}{children}</div> : <a href={c.href}>{body}<span className="chev" aria-hidden="true">›</span></a>}</li>;
}

/** #25: for members these rows open the one-at-a-time help feed; the queue pages are for admins (their links still work). */
const FEED: Record<string, string> = { faces: "#/feed/faces", changes: "#/feed/changes" };

/** Home's and Review's to-do rows: everyone's first, then admin tidying in a closed group, for admins only. */
export function TodoList({ cards, admin, extra }: { cards: Card[]; admin: boolean; extra?: (c: Card) => React.ReactNode }) {
  const mine = cards.filter((c) => MEMBER_TODOS.has(c.kind)), tidy = cards.filter((c) => !MEMBER_TODOS.has(c.kind));
  const row = (c: Card) => <TodoRow key={c.kind} c={!admin && FEED[c.kind] ? { ...c, href: FEED[c.kind], count: c.feed ?? c.count } : c}>{extra?.(c)}</TodoRow>;
  return (
    <>
      {mine.length > 0 && <ul className="todos">{mine.map(row)}</ul>}
      {admin && tidy.length > 0 && (
        <details className="tidy">
          <summary>Admin tidying ({tidy.reduce((n, c) => n + c.count, 0)})</summary>
          <ul className="todos">{tidy.map(row)}</ul>
        </details>
      )}
    </>
  );
}

export function Review() {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [photos, setPhotos] = useState<ReviewPhoto[] | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const me = useMe();

  useEffect(() => {
    loadTodo()
      .then((r) => { reviewQueue = r.photos.map((p) => p.id); setPhotos(r.photos); setCards(r.cards); })
      .catch((e) => setError(`The list didn't load (${e.message}). Reload the page to try again.`));
  }, []);

  const lookAgain = async () => {
    setNote(await recheck({ stale: true }));
    setCards((cs) => cs?.map((c) => (c.kind === "recheck" ? { ...c, count: 0 } : c)) ?? null);
  };
  const left = cards?.find((c) => c.kind === "faces")?.count ?? 0; // #19: the same number as the row above and the tab badge
  return (
    <main className="page">
      <h2>Review</h2>
      <a className="card autolink" href="#/feed/all">Help in spare minutes: one quick question at a time →</a>
      {error && <p className="error">{error}</p>}
      {cards && <TodoList cards={cards} admin={me?.role === "admin"} extra={(c) => c.kind === "recheck" && c.count > 0 && <button className="big primary" onClick={lookAgain}>Look again</button>} />}
      <a className="card autolink" href="#/voice">Review by voice →</a>
      {note && <p className="note">{note}</p>}
      {photos && photos.length > 0 && (
        <>
          <h3>Faces to name, by photo</h3>
          <p className="sub">{photos.length} photo{photos.length === 1 ? "" : "s"} · {left} face{left === 1 ? "" : "s"} to name. The ones with the most come first.</p>
        </>
      )}
      <div className="grid review">
        {photos?.map((p) => (
          <a key={p.id} className="cell" href={`#/photo/${p.id}?review=1`} aria-label="Open photo">
            <Blur on={p.sensitive}><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" /></Blur>
            <span className="badge">{p.unidentified_count} to name</span>
          </a>
        ))}
      </div>
      {me && <p className="who">Signed in as {me.email} · <a href="#/settings">Settings</a></p>}
    </main>
  );
}
