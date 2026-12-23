import { useEffect, useRef, useState } from "react";

const SR: any = typeof window !== "undefined" ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition : null;
export const canDictate = !!SR;
export const canSpeak = typeof window !== "undefined" && "speechSynthesis" in window;
const SEEN = "recollect.voiceNotice";

/** Read text aloud (cancels whatever was being read). */
export function speak(text: string) {
  if (!canSpeak) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = navigator.language;
  speechSynthesis.speak(u);
}
export const stopSpeaking = () => { if (canSpeak) speechSynthesis.cancel(); };

/** Add dictated text to the end of what is already typed. */
export const appendText = (cur: string, add: string) => (cur.trim() ? cur.replace(/\s+$/, "") + " " : "") + add.trim();

const ERRORS: Record<string, string> = {
  "not-allowed": "The microphone is blocked. Allow it in your browser settings.",
  "service-not-allowed": "The microphone is blocked. Allow it in your browser settings.",
  "no-speech": "Didn't hear anything. Try again.",
  "audio-capture": "No microphone found.",
  network: "Voice typing needs an internet connection.",
};

/** A mic button that types what you say. Shows nothing where the browser can't do it (typing still works). */
export function MicButton({ onText, title = "Speak instead of typing" }: { onText: (text: string) => void; title?: string }) {
  const [on, setOn] = useState(false);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState(false);
  const rec = useRef<any>(null);
  const cb = useRef(onText);
  cb.current = onText;
  useEffect(() => () => rec.current?.abort?.(), []);
  if (!SR) return null;

  function start() {
    setErr("");
    const r = new SR();
    r.lang = navigator.language;
    r.interimResults = false;
    r.continuous = false;
    r.onresult = (e: any) => {
      const t = Array.from(e.results as ArrayLike<any>).map((x) => x[0].transcript).join(" ").trim();
      if (t) cb.current(t);
    };
    r.onerror = (e: any) => setErr(ERRORS[e.error] ?? "Voice typing stopped. You can type instead.");
    r.onend = () => { setOn(false); rec.current = null; };
    rec.current = r;
    try { r.start(); setOn(true); } catch { setErr("Voice typing could not start."); }
    try { if (!localStorage.getItem(SEEN)) setNotice(true); } catch { /* ignore */ }
  }
  const toggle = () => (on ? rec.current?.stop() : start());
  const dismiss = () => { setNotice(false); try { localStorage.setItem(SEEN, "1"); } catch { /* ignore */ } };

  return (
    <span className="mic">
      <button type="button" className={"big mic-btn" + (on ? " on" : "")} onClick={toggle} aria-pressed={on} title={title} aria-label={on ? "Stop listening" : title}>
        {on ? "■ Stop" : "🎤"}
      </button>
      {notice && (
        <span className="sub mic-note">
          Voice typing uses your browser's speech service (Apple or Google may hear the audio). Photos are never sent. <button type="button" className="linkish" onClick={dismiss}>OK</button>
        </span>
      )}
      {err && <span className="error mic-err">{err}</span>}
    </span>
  );
}
