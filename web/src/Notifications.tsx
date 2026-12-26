import { useEffect, useState } from "react";
import { api } from "./api";

/** The browser's IANA time zone: when the daily email goes out, and quiet hours for phone notifications. */
export const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone = matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const keyBytes = (k: string) => Uint8Array.from(atob(k.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const BLOCKED = "Notifications are blocked for Recollect. Turn them on in your phone's Settings, under Notifications.";

const PUSH: [string, string][] = [
  ["push_comment", "Comments and answers on photos of you"],
  ["push_mention", "Someone mentions you"],
  ["push_reaction", "Reactions to photos of you (one evening roundup)"],
  ["push_new_photo_of_me", "Someone tags you in a photo"],
  ["push_edit", "Captions, dates and places added to photos of you"],
];

/** Settings: turn phone notifications on or off for this device, and which kinds. */
export function PhoneNotifications({ prefs, toggle }: { prefs: Record<string, boolean> | null; toggle: (k: string, v: boolean) => Promise<void> }) {
  const [key, setKey] = useState<string | null | undefined>(undefined);
  const [sub, setSub] = useState<PushSubscription | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!supported) return;
    api<{ key: string | null }>("GET", "/api/push/key").then((r) => setKey(r.key)).catch(() => setKey(null));
    navigator.serviceWorker.ready.then(async (reg) => {
      const s = await reg.pushManager.getSubscription();
      setSub(s);
      // tell the server again: keeps the device's time zone current and heals a subscription it lost
      if (s) api("POST", "/api/push/subscribe", { ...s.toJSON(), tz: zone() }).catch(() => {});
    }).catch(() => {});
  }, []);

  // iOS asks for permission only from a tap, so this runs straight from the button
  async function turnOn() {
    setError("");
    setBusy(true);
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { setError(perm === "denied" ? BLOCKED : "Notifications weren't allowed. Tap the button to try again."); return; }
      const reg = await navigator.serviceWorker.ready;
      const s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key!) });
      await api("POST", "/api/push/subscribe", { ...s.toJSON(), tz: zone() });
      setSub(s);
    } catch (e) {
      setError(`Could not turn them on (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }
  async function turnOff() {
    if (!sub) return;
    setError("");
    setBusy(true);
    try {
      await api("POST", "/api/push/unsubscribe", { endpoint: sub.endpoint });
      await sub.unsubscribe();
      setSub(null);
    } catch (e) {
      setError(`Could not turn them off (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card notify-list phone-notify">
      <h3>Phone notifications</h3>
      {!supported ? (
        <p className="sub push-hint">{ios && !standalone
          ? "Add Recollect to your Home Screen first: tap the Share button, then Add to Home Screen. Open Recollect from there and turn this on."
          : "This browser can't show notifications from Recollect."}</p>
      ) : key === null ? (
        <p className="sub push-hint">Phone notifications aren't set up yet.</p>
      ) : sub ? (
        <>
          <p className="sub">On for this device. At most one an hour and three a day, none from 9 pm to 8 am; reactions come in one roundup around 7 pm.</p>
          {prefs && PUSH.map(([k, label]) => (
            <label key={k}><input type="checkbox" checked={!!prefs[k]} onChange={(e) => toggle(k, e.target.checked)} /> {label}</label>
          ))}
          <button className="big" disabled={busy} onClick={turnOff}>Turn off on this device</button>
        </>
      ) : Notification.permission === "denied" ? (
        <p className="sub push-hint">{BLOCKED}</p>
      ) : (
        <>
          <p className="sub">Get a notification when someone comments on, reacts to or tags you in a photo.</p>
          <button className="big primary" disabled={busy || key === undefined} onClick={turnOn}>Turn on phone notifications</button>
        </>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

const PROMPT_DONE = "recollect.emailPromptDone";
/** What each answer turns on: the weekly recap, or every kind the daily digest carries. */
export const WEEKLY = { family_week: true };
export const DAILY = { share_request: true, question: true, email_comment: true, email_reaction: true, email_new_photo_of_me: true, email_edit: true };
const ANY_EMAIL = [...Object.keys(WEEKLY), ...Object.keys(DAILY)];

/** Activity: offers email once, the weekly recap first. Any answer, or having some email on already, ends it. */
export function EmailPrompt() {
  const [show, setShow] = useState(false);
  const [msg, setMsg] = useState("");
  useEffect(() => {
    if (localStorage.getItem(PROMPT_DONE)) return;
    api<{ prefs: Record<string, boolean> }>("GET", "/api/notify")
      .then((r) => { if (ANY_EMAIL.some((k) => r.prefs[k])) localStorage.setItem(PROMPT_DONE, "1"); else setShow(true); })
      .catch(() => {});
  }, []);
  const done = () => { localStorage.setItem(PROMPT_DONE, "1"); setShow(false); };
  async function choose(prefs: Record<string, boolean>, said: string) {
    try {
      await api("PUT", "/api/notify", { ...prefs, tz: zone() });
      done();
      setMsg(`${said} You can change it any time in Settings.`);
    } catch (e) {
      setMsg(`Could not save that (${(e as Error).message})`);
    }
  }
  if (!show) return msg ? <p className="sub emailprompt-msg" role="status">{msg}</p> : null;
  return (
    <div className="card emailprompt">
      <p>Want an email about the family's photos? A Sunday recap: new photos, photos of you, and comments and reactions on them.</p>
      <div className="emailprompt-acts">
        <button className="big primary" onClick={() => choose(WEEKLY, "Done. Your first recap comes Sunday morning.")}>Send me a weekly family recap</button>
        <button className="linkish" onClick={() => choose(DAILY, "Done. One email a day at most, only when there's something new.")}>Every day instead</button>
        <button className="linkish" onClick={done}>No thanks</button>
      </div>
      {msg && <p className="error">{msg}</p>}
    </div>
  );
}
