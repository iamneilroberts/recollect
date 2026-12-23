import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { appendText, MicButton } from "./Dictation";

type Q = {
  id: string; text: string; status: "open" | "answered"; asked_by: string; asked_by_name: string | null; ask_to: string | null; ask_to_name: string | null;
  answer: string | null; answered_by: string | null; answered_by_name: string | null;
};
type Recipient = { email: string; name: string | null };

/**
 * #10 ask the family: questions about this photo, to one person or to everyone. They show up in that person's
 * Home and help feed. An answer is added to the photo's note, and the note reader takes the facts from it.
 */
export function AskFamily({ id, onAnswered }: { id: string; onAnswered: () => void }) {
  const [qs, setQs] = useState<Q[]>([]);
  const [who, setWho] = useState<Recipient[]>([]);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [to, setTo] = useState("");
  const [answering, setAnswering] = useState<string | null>(null);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");

  const load = useCallback(() => {
    api<{ questions: Q[] }>("GET", `/api/photos/${id}/questions`).then((r) => setQs(r.questions)).catch(() => {});
  }, [id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (open && !who.length) api<{ recipients: Recipient[] }>("GET", "/api/questions/recipients").then((r) => setWho(r.recipients)).catch(() => {}); }, [open, who.length]);

  const label = (email: string | null, name: string | null) => (email ? name ?? email.split("@")[0] : "everyone");
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setErr("");
    try { await fn(); } catch (e) { setErr(`That did not work (${(e as Error).message})`); } finally { setBusy(false); }
  }
  const ask = () => run(async () => {
    await api("POST", "/api/questions", { photo_id: id, text, to: to || null });
    const r = who.find((x) => x.email === to);
    setNote(`Asked ${to ? label(to, r?.name ?? null) : "everyone"}.`);
    setText(""); setTo(""); setOpen(false);
    load();
  });
  const reply = (q: Q) => run(async () => {
    await api("POST", `/api/photos/${id}/answer`, { question_id: q.id, answer });
    setAnswering(null); setAnswer("");
    load();
    onAnswered();
  });

  return (
    <div className="card ask">
      <h3>Ask the family</h3>
      {qs.map((q) => (
        <div className="question" key={q.id}>
          <p>{q.text}</p>
          <p className="sub">Asked of {label(q.ask_to, q.ask_to_name)} by {label(q.asked_by, q.asked_by_name)}</p>
          {q.status === "answered" ? (
            <p><strong>{q.answer}</strong> <span className="sub">({label(q.answered_by, q.answered_by_name)})</span></p>
          ) : answering === q.id ? (
            <>
              <textarea rows={2} maxLength={500} autoFocus value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer" aria-label="Your answer" />
              <MicButton onText={(t) => setAnswer((x) => appendText(x, t))} />
              <div className="row">
                <button className="big primary" disabled={busy || !answer.trim()} onClick={() => reply(q)}>{busy ? "Saving…" : "Save answer"}</button>
                <button className="big" disabled={busy} onClick={() => { setAnswering(null); setAnswer(""); }}>Cancel</button>
              </div>
            </>
          ) : (
            <button className="big" onClick={() => { setAnswering(q.id); setAnswer(""); }}>Answer</button>
          )}
        </div>
      ))}
      {open ? (
        <>
          <textarea rows={2} maxLength={300} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Who is this next to Grandpa?" aria-label="Your question" />
          <MicButton onText={(t) => setText((x) => appendText(x, t))} />
          <label>
            Ask
            <select className="pick" value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">Everyone</option>
              {who.map((r) => <option key={r.email} value={r.email}>{r.name ?? r.email}</option>)}
            </select>
          </label>
          <div className="row">
            <button className="big primary" disabled={busy || !text.trim()} onClick={ask}>{busy ? "Sending…" : "Ask"}</button>
            <button className="big" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </>
      ) : (
        <button className="big" onClick={() => { setOpen(true); setNote(""); }}>Ask a question about this photo</button>
      )}
      {note && <p className="note">{note}</p>}
      {err && <p className="error">{err}</p>}
    </div>
  );
}
