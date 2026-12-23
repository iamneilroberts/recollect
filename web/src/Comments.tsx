import { useCallback, useEffect, useState } from "react";
import { api, day } from "./api";
import { appendText, MicButton } from "./Dictation";
import type { VisitorComment } from "./api";
import { VisitorCommentList } from "./VisitorComments";

function ago(ms: number) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  return m < 10080 ? `${Math.round(m / 1440)} d ago` : day(ms);
}

type Comment = { id: string; author: string; author_name: string | null; text: string; created_at: number; noted: boolean; mine: boolean };
type Reaction = { emoji: string; count: number; mine: boolean; names: string[] };
type Data = { comments: Comment[]; reactions: Reaction[]; emojis: string[]; visitor_comments?: VisitorComment[] };

/** Family comments and emoji reactions on one photo, then what visitors left on a shared link (in their own style). */
export function Comments({ photoId, onNoted }: { photoId: string; onNoted: () => void | Promise<void> }) {
  const [d, setD] = useState<Data | null>(null);
  const [admin, setAdmin] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    try { setD(await api<Data>("GET", `/api/photos/${photoId}/comments`)); } catch (e) { setErr(`Could not load comments (${(e as Error).message})`); }
  }, [photoId]);
  useEffect(() => {
    load();
    api<{ role?: string }>("GET", "/api/users/me").then((m) => setAdmin(m.role === "admin")).catch(() => {});
  }, [load]);

  async function run(fn: () => Promise<unknown>, fail: string) {
    setBusy(true);
    try { await fn(); setErr(""); await load(); } catch (e) { setErr(`${fail} (${(e as Error).message})`); } finally { setBusy(false); }
  }
  const react = (emoji: string) => run(() => api("POST", `/api/photos/${photoId}/reactions`, { emoji }), "Could not react");
  const post = () => run(async () => { await api("POST", `/api/photos/${photoId}/comments`, { text: text.trim() }); setText(""); }, "Could not post");
  const del = (c: Comment) => confirm("Delete this comment?") && run(() => api("DELETE", `/api/photos/${photoId}/comments/${c.id}`), "Could not delete");
  const toNote = (c: Comment) => run(async () => { await api("POST", `/api/photos/${photoId}/comments/${c.id}/note`); await onNoted(); }, "Could not add it to the note");

  if (!d) return err ? <p className="error">{err}</p> : null;
  const count = (e: string) => d.reactions.find((r) => r.emoji === e);
  return (
    <section className="card comments">
      <h3>Comments</h3>
      <div className="chips" aria-label="Reactions">
        {d.emojis.map((e) => {
          const r = count(e);
          return (
            <button key={e} className={"chip" + (r?.mine ? " on" : "")} aria-pressed={!!r?.mine} disabled={busy} onClick={() => react(e)} title={r?.names.join(", ") || undefined}>
              {e}{r ? ` ${r.count}` : ""}
            </button>
          );
        })}
      </div>
      <p className="sub">For chatting about the photo. To get a fact answered, use Ask the family below.</p>
      {d.comments.length === 0 && !d.visitor_comments?.length && <p className="quiet">No comments yet.</p>}
      {d.comments.map((c) => (
        <div className="comment" key={c.id}>
          <p><strong>{c.author_name ?? c.author}</strong> <span className="sub">{ago(c.created_at)}</span></p>
          <p>{c.text}</p>
          <div className="row">
            {c.noted ? <span className="sub">In the note</span> : <button className="linkish" disabled={busy} onClick={() => toNote(c)}>Turn into a note</button>}
            {(c.mine || admin) && <button className="linkish" disabled={busy} onClick={() => del(c)}>Delete</button>}
          </div>
        </div>
      ))}
      {d.visitor_comments && <VisitorCommentList list={d.visitor_comments} onChanged={async () => { await load(); await onNoted(); }} />}
      <label>
        Add a comment
        <textarea rows={2} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} placeholder="Say something about this photo" />
      </label>
      <div className="row">
        <MicButton onText={(t) => setText((c) => appendText(c, t))} />
        <button className="big primary" disabled={busy || !text.trim()} onClick={post}>Post</button>
      </div>
      {err && <p className="error">{err}</p>}
    </section>
  );
}
