import { useEffect, useState } from "react";
import { api, imgUrl, recheck, type ReviewPhoto } from "./api";
import { loadTodo, type Card } from "./todo";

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
  const ai = c.kind === "changes" || c.kind === "auto" ? " ai" : ""; // AI guesses wear the pencil style
  if (!c.count) return <li className="todo zero"><div>{body}</div></li>;
  return <li className={`todo${ai}`}>{children ? <div>{body}{children}</div> : <a href={c.href}>{body}<span className="chev" aria-hidden="true">›</span></a>}</li>;
}

export function Review() {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [photos, setPhotos] = useState<ReviewPhoto[] | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [email, setEmail] = useState("");

  useEffect(() => {
    loadTodo()
      .then((r) => { reviewQueue = r.photos.map((p) => p.id); setPhotos(r.photos); setCards(r.cards); })
      .catch((e) => setError(`The list didn't load (${e.message}). Reload the page to try again.`));
    api<{ email: string }>("GET", "/api/me").then((m) => setEmail(m.email)).catch(() => {});
  }, []);

  const lookAgain = async () => {
    setNote(await recheck({ stale: true }));
    setCards((cs) => cs?.map((c) => (c.kind === "recheck" ? { ...c, count: 0 } : c)) ?? null);
  };
  const left = photos?.reduce((n, p) => n + (p.unidentified_count ?? 0), 0) ?? 0;
  return (
    <main className="page">
      <h2>Review</h2>
      {error && <p className="error">{error}</p>}
      {cards && (
        <ul className="todos">
          {cards.map((c) => (
            <TodoRow key={c.kind} c={c}>
              {c.kind === "recheck" && c.count > 0 && <button className="big primary" onClick={lookAgain}>Look again</button>}
            </TodoRow>
          ))}
        </ul>
      )}
      {note && <p className="note">{note}</p>}
      {photos && photos.length > 0 && (
        <>
          <h3>Faces to name, by photo</h3>
          <p className="sub">{photos.length} photo{photos.length === 1 ? "" : "s"} · {left} face{left === 1 ? "" : "s"} to name. The ones with the most come first.</p>
        </>
      )}
      <div className="grid review">
        {photos?.map((p) => (
          <a key={p.id} className="cell" href={`#/photo/${p.id}?review=1`} aria-label="Open photo"
            onClick={p.sensitive && !revealed.has(p.id) ? (e) => { e.preventDefault(); setRevealed(new Set(revealed).add(p.id)); } : undefined}>
            <img className={p.sensitive && !revealed.has(p.id) ? "blurred" : undefined} src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" />
            {p.sensitive && !revealed.has(p.id) && <span className="sens-label">Sensitive · tap to show</span>}
            <span className="badge">{p.unidentified_count} to name</span>
          </a>
        ))}
      </div>
      {email && <p className="who">Signed in as {email} · <a href="#/settings">Settings</a></p>}
    </main>
  );
}
