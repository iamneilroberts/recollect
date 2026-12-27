import { useEffect, useRef, useState } from "react";
import { api, useHash, useMe } from "./api";

/** The quick start tour: eight short beats on features a newcomer might not find alone. Whether it opens on its own is
 * kept on the server (GET /api/me show_tour), since the home-screen app and Safari don't share storage. */
type Beat = { icon: string; title: string; text: string; href?: string }; // href "mine": your own person page, if linked
const BEATS: Beat[] = [
  { icon: "M3 11l9-8 9 8M5 9.5V21h5v-6h4v6h5V9.5", title: "The family album, as a feed", href: "#/feed",
    text: "The family album is a feed of everyone's photos. React, comment, and answer the little questions on the cards, like \"About when was this taken?\" Every answer makes the album better." },
  { icon: "M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M12 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM7 18a5 5 0 0 1 10 0",
    title: "Name a face once", href: "#/feed/faces",
    text: "Tap a face and say who it is. Recollect then looks for that person in other photos, using the family's own computer, and asks someone to confirm each one." },
  { icon: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1",
    title: "@mention family",
    text: "In a comment, type @ and pick a name. They get a notification, so you can ask \"Do you remember this day?\"" },
  { icon: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3",
    title: "Talk instead of type", href: "#/voice",
    text: "Review by voice reads a photo's question out loud. Tap the microphone and just answer; your words go into the photo's notes." },
  { icon: "M4 6h10M4 12h16M4 18h7M14 4v4M18 10v4M9 16v4",
    title: "See whole lives at a glance", href: "#/lifelines",
    text: "Lifelines shows a bar for each person from the year they were born, with their photos along it. Tap a year to see who was around and how old they were." },
  { icon: "M12 21s-7-6.2-7-12a7 7 0 0 1 14 0c0 5.8-7 12-7 12zM12 11.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z",
    title: "Travel by place and time", href: "#/map",
    text: "Under Photos, the Map shows where photos were taken and the Timeline sorts them by decade. Narrow the map to one person or a span of years." },
  { icon: "M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z", title: "You decide about photos of you", href: "mine",
    text: "Open your own page under People and tap Change next to Sharing: Allow, Ask me, or Never. When someone wants to share or download a photo of you, it waits for your OK. Don't see yourself? Ask an admin to link your account." },
  { icon: "M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0", title: "Stay in the loop, bring the family", href: "#/settings",
    text: "In Settings, turn on phone notifications or a weekly family recap email, and tap \"Invite family & friends\" to send someone a link. The more people help, the more the album remembers." },
];

let autoShown = false; // it opened on its own once this visit: not again until the app is opened anew
const EVT = "recollect-tour";
/** Settings' "Take the tour": opens it from the start, even after it's done. */
export const startTour = () => dispatchEvent(new Event(EVT));

export function Tour() {
  const me = useMe();
  const home = useHash().split("?")[0] === "#/";
  const [i, setI] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const back = useRef<Element | null>(null);
  const touch = useRef({ x: 0, y: 0 });
  const [mine, setMine] = useState<string | null>(null); // the person this account is linked to

  useEffect(() => {
    const f = () => setI(0);
    addEventListener(EVT, f);
    return () => removeEventListener(EVT, f);
  }, []);
  // on Home, once it has had a moment to load and no other sheet is open
  useEffect(() => {
    if (!me?.show_tour || !home || autoShown) return;
    const t = setInterval(() => {
      if (document.querySelector(".backdrop, [role=dialog]") || document.activeElement?.matches("input, textarea, select, [contenteditable]")) return;
      clearInterval(t);
      autoShown = true;
      setI(0);
      api("POST", "/api/tour/shown").catch(() => {});
    }, 1500);
    return () => clearInterval(t);
  }, [me?.show_tour, home]);
  // focus moves in when it opens and goes back where it was when it closes
  const open = i !== null;
  useEffect(() => {
    if (!open) return;
    back.current = document.activeElement;
    box.current?.focus();
    api<{ person_id?: string | null }>("GET", "/api/users/me").then((m) => setMine(m.person_id ?? null)).catch(() => {});
    const f = () => setI(null); // going somewhere else closes it (its own Try it has already closed it)
    addEventListener("hashchange", f);
    return () => { removeEventListener("hashchange", f); (back.current as HTMLElement | null)?.focus?.(); };
  }, [open]);
  if (i === null) return null;

  const beat = BEATS[i], last = i === BEATS.length - 1;
  const href = beat.href === "mine" ? (mine ? `#/people/${encodeURIComponent(mine)}` : undefined) : beat.href;
  const close = () => setI(null);
  const done = () => { setI(null); api("POST", "/api/tour/done").catch(() => {}); };
  const go = (d: number) => setI(Math.min(Math.max(i + d, 0), BEATS.length - 1));
  function onKey(e: React.KeyboardEvent) {
    if (e.key === "Escape") close();
    if (e.key !== "Tab") return;
    const f = box.current!.querySelectorAll<HTMLElement>("button, a[href]"); // keep Tab inside the tour
    const [a, z] = [f[0], f[f.length - 1]];
    if (e.shiftKey && (document.activeElement === a || document.activeElement === box.current)) { e.preventDefault(); z.focus(); }
    else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
  }

  return (
    <div className="backdrop tour-back" onClick={close}>
      <div className="sheet tour" role="dialog" aria-modal="true" aria-labelledby="tour-title" tabIndex={-1} ref={box} onKeyDown={onKey}
        onClick={(e) => e.stopPropagation()}
        onTouchStart={(e) => (touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY })}
        onTouchEnd={(e) => {
          const dx = e.changedTouches[0].clientX - touch.current.x, dy = e.changedTouches[0].clientY - touch.current.y;
          if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1);
        }}>
        <div className="tour-top">
          <span className="sub">{i + 1} of {BEATS.length}</span>
          <button className="close-x" onClick={close} aria-label="Close the tour">×</button>
        </div>
        <svg className="tour-icon" viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={beat.icon} />
        </svg>
        <div aria-live="polite">
          <h2 id="tour-title">{beat.title}</h2>
          <p>{beat.text}</p>
        </div>
        {href && <p><a href={href} onClick={close}>Try it →</a></p>}
        <div className="tour-dots" aria-hidden="true">{BEATS.map((_, k) => <span key={k} className={k === i ? "on" : ""} />)}</div>
        <div className="row tour-nav">
          {i === 0 ? <button className="big" onClick={close}>Not now</button> : <button className="big" onClick={() => go(-1)}>Back</button>}
          {last ? <button className="big primary" onClick={done}>Done</button> : <button className="big primary" onClick={() => go(1)}>Next</button>}
        </div>
        <button className="linkish tour-never" onClick={done}>Don't show again</button>
      </div>
    </div>
  );
}
