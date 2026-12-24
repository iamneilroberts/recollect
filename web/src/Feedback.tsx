import { useCallback, useEffect, useState } from "react";
import { api, day } from "./api";
import { useKeys } from "./keys";

const MAX = 4000;

/** "Report a problem or idea": a small sheet that sends a bug report or an idea to the admins (POST /api/feedback),
 * with the page the person was on. */
export function FeedbackLink({ className }: { className?: string }) {
  const [page, setPage] = useState<string | null>(null);
  const [kind, setKind] = useState<"bug" | "idea" | "">("");
  const [body, setBody] = useState("");
  const [state, setState] = useState<"" | "sending" | "sent">("");
  const [error, setError] = useState("");
  const close = () => { setPage(null); setKind(""); setBody(""); setState(""); setError(""); };
  useKeys(page !== null ? { Escape: close } : {});

  async function send() {
    setState("sending");
    setError("");
    try {
      await api("POST", "/api/feedback", { kind, body, page });
      setState("sent");
    } catch (e) {
      setState("");
      setError(`It didn't send (${(e as Error).message}). Try again.`);
    }
  }

  return (
    <>
      <button className={`linkish ${className ?? ""}`} onClick={() => setPage(location.hash || "#/")}>Report a problem or idea</button>
      {page !== null && (
        <div className="backdrop" onClick={close}>
          <div className="sheet" role="dialog" aria-label="Report a problem or idea" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head">
              <div>
                <strong>Report a problem or idea</strong>
                <p className="sub">The family's admin reads every one.</p>
              </div>
              <button className="close-x" onClick={close} aria-label="Close">×</button>
            </div>
            {state === "sent" ? (
              <div className="stack">
                <p>Thanks — the family's admin will read it.</p>
                <button className="big" onClick={close}>Close</button>
              </div>
            ) : (
              <div className="stack">
                <div className="chips" role="group" aria-label="What is it?">
                  <button className={"chip" + (kind === "bug" ? " on" : "")} aria-pressed={kind === "bug"} onClick={() => setKind("bug")}>Something's wrong</button>
                  <button className={"chip" + (kind === "idea" ? " on" : "")} aria-pressed={kind === "idea"} onClick={() => setKind("idea")}>An idea</button>
                </div>
                <label>
                  {kind === "idea" ? "What would you like Recollect to do?" : "What happened?"}
                  <textarea rows={5} maxLength={MAX} value={body} onChange={(e) => setBody(e.target.value)} />
                </label>
                <button className="big primary" disabled={!kind || !body.trim() || state === "sending"} onClick={send}>{state === "sending" ? "Sending…" : "Send"}</button>
                {error && <p className="error">{error}</p>}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

type Report = { id: string; kind: "bug" | "idea"; body: string; page: string | null; author_email: string; created_at: number; status: "new" | "filed" | "dismissed"; issue_url: string | null; handled_by: string | null };
const NO_GITHUB = "GitHub isn't connected yet. Ask Neil to set the GITHUB_TOKEN secret.";

/** Admin page: new reports, each edited (names and private details out) before it is filed as a public GitHub issue. */
export function FeedbackAdmin() {
  const [list, setList] = useState<Report[] | null>(null);
  const [github, setGithub] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    api<{ feedback: Report[]; github: boolean }>("GET", "/api/admin/feedback")
      .then((r) => { setList(r.feedback); setGithub(r.github); })
      .catch((e) => setError(`Could not load feedback (${e.message})`));
  }, []);
  useEffect(load, [load]);
  const fresh = list?.filter((f) => f.status === "new") ?? [];
  const done = list?.filter((f) => f.status !== "new") ?? [];
  return (
    <section className="card feedback">
      <h3>Feedback{fresh.length ? ` (${fresh.length} new)` : ""}</h3>
      {error && <p className="error">{error}</p>}
      {!github && fresh.length > 0 && <p className="admin-note">{NO_GITHUB}</p>}
      {list && !fresh.length && <p className="sub">No new problems or ideas.</p>}
      {fresh.map((f) => <FeedbackRow key={f.id} f={f} onDone={load} onNoGithub={() => setGithub(false)} />)}
      {done.length > 0 && (
        <ul className="fbdone">
          {done.map((f) => (
            <li key={f.id}>
              {f.status === "filed" ? (f.issue_url ? <a href={f.issue_url} target="_blank" rel="noreferrer">Filed as a GitHub issue</a> : "Filed") : "Dismissed"}
              {" · "}{f.body.split("\n")[0].slice(0, 80)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function FeedbackRow({ f, onDone, onNoGithub }: { f: Report; onDone: () => void; onNoGithub: () => void }) {
  const [title, setTitle] = useState(f.body.split("\n")[0].trim().slice(0, 80));
  const [body, setBody] = useState(f.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(what: "file" | "dismiss") {
    setBusy(true);
    setError("");
    try {
      await api("POST", `/api/admin/feedback/${f.id}/${what}`, what === "file" ? { title, body } : {});
      onDone();
    } catch (e) {
      const m = (e as Error).message;
      if (m === "github_not_configured") onNoGithub();
      setError(m === "github_not_configured" ? NO_GITHUB : `Could not do that (${m})`);
    }
    setBusy(false);
  }
  return (
    <div className="fbrow">
      <p className="sub">
        <b>{f.kind === "bug" ? "Something's wrong" : "An idea"}</b> · {f.author_email} · {day(f.created_at)}
        {f.page?.startsWith("#/") && <> · <a href={f.page}>the page they were on</a></>}
      </p>
      <p className="fbtext">{f.body}</p>
      <p className="fbwarn">This becomes a public GitHub issue. Remove names and private details first.</p>
      <label>Title<input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} /></label>
      <label>Issue text<textarea rows={4} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      <div className="row">
        <button className="big primary" disabled={busy || !title.trim() || !body.trim()} onClick={() => act("file")}>File as GitHub issue</button>
        <button className="big" disabled={busy} onClick={() => act("dismiss")}>Dismiss</button>
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
