import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { appendText, MicButton } from "./Dictation";

type Q = {
  id: string; text: string; status: "open" | "answered"; asked_by: string; asked_by_name: string | null; ask_to: string | null; ask_to_name: string | null;
  answer: string | null; answered_by: string | null; answered_by_name: string | null;
};

/**
 * #10 ask the family: questions about this photo, to one person or to everyone. They show up in that person's
 * Home and help feed. An answer is added to the photo's note, and the note reader takes the facts from it.
 * New questions come from the photo's composer (#11); `v` changes when it posts.
 */
export function AskFamily({ id, v, onAnswered }: { id: string; v?: number; onAnswered: () => void }) {
  const [qs, setQs] = useState<Q[]>([]);
  const [answering, setAnswering] = useState<string | null>(null);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(() => {
    api<{ questions: Q[] }>("GET", `/api/photos/${id}/questions`).then((r) => setQs(r.questions)).catch(() => {});
  }, [id, v]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);

  const label = (email: string | null, name: string | null) => (email ? name ?? email.split("@")[0] : "everyone");
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setErr("");
    try { await fn(); } catch (e) { setErr(`That did not work (${(e as Error).message})`); } finally { setBusy(false); }
  }
  const reply = (q: Q) => run(async () => {
    await api("POST", `/api/photos/${id}/answer`, { question_id: q.id, answer });
    setAnswering(null); setAnswer("");
    load();
    onAnswered();
  });

  if (!qs.length) return null;
  return (
    <div className="card ask">
      <h3>Questions for the family</h3>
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
      {err && <p className="error">{err}</p>}
    </div>
  );
}
