import { useEffect, useState } from "react";
import { api, imgUrl, type ImgInfo } from "./api";
import { appendText, canSpeak, MicButton, speak, stopSpeaking } from "./Dictation";
import { Blur } from "./Sensitive";

type VPhoto = ImgInfo & { width: number; height: number; sensitive: boolean; caption: string | null; question: string | null; note: string | null };
/** One thing to ask about: the photo, what to say aloud, and how to save the answer. A later feed can supply its own items. */
export type VoiceItem = { photo: ImgInfo & { sensitive?: boolean }; prompt: string; submit: (answer: string) => Promise<void> };

export const promptFor = (p: { caption: string | null; question: string | null }) =>
  `${p.caption ? `Recollect thinks: ${p.caption.replace(/\.$/, "")}. ` : ""}${p.question ?? "Tell me about this photo: who is in it, where and when?"}`;

export async function loadVoiceItems(batch?: string): Promise<VoiceItem[]> {
  const r = await api<{ photos: VPhoto[] }>("GET", `/api/voice-review${batch ? `?batch=${encodeURIComponent(batch)}` : ""}`);
  return r.photos.map((p) => ({
    photo: p,
    prompt: promptFor(p),
    submit: async (answer) => { await api("POST", `/api/photos/${p.id}/note/append`, { text: p.question ? `Q: ${p.question} A: ${answer}` : answer }); },
  }));
}

/** Goes through photos one at a time: shows and reads the prompt, takes a spoken or typed answer, saves it to the photo's note. */
export function VoiceReviewer({ items }: { items: VoiceItem[] }) {
  const [i, setI] = useState(0);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState(false);
  const item = items[i];
  useEffect(() => { if (item) { setAnswer(""); setErr(""); setSaved(false); speak(item.prompt); } return stopSpeaking; }, [i, item]);
  if (!item) return <p className="empty">That's all for now.</p>;
  async function save() {
    setBusy(true);
    try { await item.submit(answer.trim()); setSaved(true); setErr(""); }
    catch (e) { setErr(`Could not save (${(e as Error).message})`); }
    finally { setBusy(false); }
  }
  const next = () => setI(i + 1);
  return (
    <section className="voice">
      <p className="sub">Photo {i + 1} of {items.length}</p>
      <Blur box on={item.photo.sensitive}>
        <img className="vphoto" src={imgUrl("web", item.photo)} style={{ transform: `rotate(${item.photo.rotation}deg)` }} alt="" />
      </Blur>
      <p className="prompt">{item.prompt}</p>
      {saved ? (
        <div className="card">
          <p>Saved to the photo's note. Recollect will suggest changes for you to check.</p>
          <div className="row">
            <button className="big primary" onClick={next}>{i + 1 < items.length ? "Next photo" : "Done"}</button>
            <a href={`#/photo/${item.photo.id}`}>Open this photo</a>
          </div>
        </div>
      ) : (
        <>
          <div className="bigmic"><MicButton onText={(t) => setAnswer((c) => appendText(c, t))} title="Tap and speak your answer" /></div>
          <label>Your answer<textarea rows={3} maxLength={900} value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Speak, or type here" /></label>
          <div className="row">
            <button className="big primary" disabled={busy || !answer.trim()} onClick={save}>{busy ? "Saving…" : "Save"}</button>
            <button className="big" onClick={next}>Skip</button>
            {i > 0 && <button className="big" onClick={() => setI(i - 1)}>Back</button>}
            {canSpeak && <button className="big" onClick={() => speak(item.prompt)}>Read again</button>}
          </div>
          {err && <p className="error">{err}</p>}
        </>
      )}
    </section>
  );
}

/** #/voice, or #/voice?batch=<id> */
export function VoiceReview({ batch }: { batch?: string }) {
  const [items, setItems] = useState<VoiceItem[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { loadVoiceItems(batch).then(setItems).catch((e) => setError(`Could not load photos (${e.message})`)); }, [batch]);
  return (
    <main className="page">
      <p><a href="#/review">← Review</a></p>
      <h2>Review by voice</h2>
      {error && <p className="error">{error}</p>}
      {!items && !error && <p className="empty">Loading…</p>}
      {items && items.length === 0 && <p className="empty">Nothing needs words right now.</p>}
      {items && items.length > 0 && <VoiceReviewer items={items} />}
    </main>
  );
}
