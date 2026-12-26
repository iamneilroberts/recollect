import { useEffect, useState } from "react";
import { api, day, imgUrl, setPhotoList } from "./api";
import { tz } from "./Kudos";
import { EmailPrompt } from "./Notifications";
import { MentionText } from "./Mention";

/** One line of GET /api/activity: what others did to photos of you (or photos you commented on), grouped by the server. */
type Item = {
  key: string; kind: "reaction" | "comment" | "edit" | "face_confirmed" | "answer" | "mention"; at: number; unread: boolean; text: string;
  quote: string | null; emojis: string[]; actors: string[]; person_id: string | null;
  photos: { id: string; copies_v: number; rotation: number }[]; photo_count: number;
};
type Page = { seen: number; items: Item[]; next: string | null };

// The unread count, shared by the header bell and Home's: asked on load, when the app comes back to the front, and
// after the Activity page marks things read. No timer: a home-screen app is reopened far more than it is left open.
let unread = 0, inflight: Promise<void> | null = null;
const subs = new Set<(n: number) => void>();
export const refreshUnread = () =>
  (inflight ??= api<{ unread: number }>("GET", `/api/activity/count?tz=${tz()}`)
    .then((r) => { unread = r.unread; subs.forEach((f) => f(unread)); }, () => {})
    .finally(() => { inflight = null; }));
const onBack = () => { if (document.visibilityState === "visible") refreshUnread(); };

function useUnread() {
  const [n, setN] = useState(unread);
  useEffect(() => {
    subs.add(setN);
    if (subs.size === 1) { addEventListener("focus", onBack); document.addEventListener("visibilitychange", onBack); }
    refreshUnread();
    return () => {
      subs.delete(setN);
      if (!subs.size) { removeEventListener("focus", onBack); document.removeEventListener("visibilitychange", onBack); }
    };
  }, []);
  return n;
}

export const BellIcon = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0" />
  </svg>
);

/** The bell: a link to Activity with the unread count. In the header on wider screens, on Home's title row on phones. */
export function Bell({ className, cur = false }: { className: string; cur?: boolean }) {
  const n = useUnread();
  return (
    <a className={className + (cur ? " cur" : "")} href="#/activity" aria-label={n ? `Activity, ${n} new` : "Activity"} title="Activity" aria-current={cur ? "page" : undefined}>
      <BellIcon />
      {n > 0 && <span className="bellbadge">{n > 99 ? "99+" : n}</span>}
    </a>
  );
}

const ago = (at: number) => {
  const m = Math.round((Date.now() - at) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 24 * 60 ? `${Math.round(m / 60)} hr ago` : day(at);
};

/** #/activity: reactions, comments, tags and edits on photos of you. Opening it marks everything read. */
export function Activity() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState("");

  const seen = (list: Item[]) => {
    if (!list.length) return Promise.resolve();
    return api("POST", "/api/activity/seen", { at: Math.max(...list.map((i) => i.at)) }).then(refreshUnread);
  };
  // a page cut through a group shows it as two lines; each line's key is its newest event, so keys never repeat
  const load = (before?: string) =>
    api<Page>("GET", `/api/activity?tz=${tz()}${before ? `&before=${encodeURIComponent(before)}` : ""}`).then((r) => {
      setItems((l) => {
        const have = before && l ? l : [];
        return [...have, ...r.items.filter((i) => !have.some((x) => x.key === i.key))];
      });
      setNext(r.next);
      return r.items;
    });

  useEffect(() => {
    (navigator as { clearAppBadge?: () => Promise<void> }).clearAppBadge?.().catch(() => {}); // the home-screen icon's count
    // read on open: the bell clears now, while this visit still shows which lines are new
    load().then((l) => { if (l.some((i) => i.unread)) seen(l).catch(() => {}); })
      .catch((e) => setError(`Activity didn't load (${e.message}). Reload the page to try again.`));
  }, []);

  async function markAll() {
    setError("");
    try {
      await seen(items ?? []);
      setItems((l) => l?.map((i) => ({ ...i, unread: false })) ?? null);
    } catch (e) {
      setError(`Could not mark them read (${(e as Error).message})`);
    }
  }

  return (
    <main className="page activity">
      <div className="acttop">
        <h2>Activity</h2>
        {items?.some((i) => i.unread) && <button className="linkish" onClick={markAll}>Mark all as read</button>}
      </div>
      {error && <p className="error">{error}</p>}
      <EmailPrompt />
      {items && !items.length && (
        <p className="sub">Nothing yet. When someone reacts to, comments on, tags you in or adds details to a photo of you, it shows up here.</p>
      )}
      {items && items.length > 0 && (
        <ul className="actlist">
          {items.map((i) => (
            <li key={i.key} className={i.unread ? "unread" : undefined}>
              <a href={`#/photo/${i.photos[0].id}`} onClick={() => setPhotoList(i.photos.map((p) => p.id))}>
                <span className="actthumbs">
                  {i.photos.slice(0, 3).map((p) => (
                    <img key={p.id} src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" />
                  ))}
                </span>
                <span className="acttext">
                  <span>{i.text}{i.emojis.length > 0 && <span className="actemoji"> {i.emojis.join(" ")}</span>}</span>
                  {i.quote && <q><MentionText text={i.quote} link={false} /></q>}
                  <span className="sub">{ago(i.at)}{i.photo_count > 3 && ` · ${i.photo_count} photos`}</span>
                </span>
                {i.unread && <span className="actdot" aria-label="new" />}
              </a>
            </li>
          ))}
        </ul>
      )}
      {next && <button className="big" onClick={() => load(next).catch((e) => setError(`Older activity didn't load (${e.message})`))}>Show older</button>}
    </main>
  );
}
