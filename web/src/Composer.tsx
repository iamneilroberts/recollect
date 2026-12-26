import { useEffect, useState } from "react";
import { api, type Assertion, type NoteInfo } from "./api";
import { appendText, MicButton } from "./Dictation";
import { factsText } from "./Note";
import { encodeMentions, MentionInput, useMembers } from "./Mention";

type Mode = "note" | "chat" | "ask";
type Recipient = { email: string; name: string | null };
// [label, placeholder, longest text the server takes]
const MODES: Record<Mode, [string, string, number]> = {
  note: ["Tell what you know", "Who, where, when… anything you remember", 2000],
  chat: ["Chat", "Say something about this photo", 1000],
  ask: ["Ask someone", "Who is this next to Grandpa?", 300],
};

/** #11: one box for the photo's note, a comment, or a question to the family. Each mode posts where its old box did,
 *  and keeps its own draft; the note mode edits the photo's note, as the note box did. */
export function Composer({ photoId, note, status, facts, onDirty, onSaved, onPosted }: {
  photoId: string; note: NoteInfo["note"]; status: NoteInfo["note_status"]; facts: Assertion[];
  onDirty: (dirty: boolean) => void; onSaved: () => void; onPosted: () => void;
}) {
  const [mode, setMode] = useState<Mode>("note");
  const [drafts, setDrafts] = useState<Record<Mode, string>>({ note: note ?? "", chat: "", ask: "" });
  const [to, setTo] = useState("");
  const [who, setWho] = useState<Recipient[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const members = useMembers();
  const text = drafts[mode];
  const set = (m: Mode, f: (t: string) => string) => setDrafts((d) => ({ ...d, [m]: f(d[m]) }));
  const dirty = drafts.note.trim() !== (note ?? "");
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  // a saved note (here or from an answer) becomes the new starting text
  useEffect(() => { setDrafts((d) => ({ ...d, note: note ?? "" })); }, [note]);
  useEffect(() => {
    if (mode === "ask" && !who.length) api<{ recipients: Recipient[] }>("GET", "/api/questions/recipients").then((r) => setWho(r.recipients)).catch(() => {});
  }, [mode, who.length]);

  async function send() {
    setBusy(true);
    setErr("");
    setMsg("");
    try {
      if (mode === "note") {
        await api("PATCH", `/api/photos/${photoId}`, { note: text });
        onSaved();
        return;
      }
      if (mode === "chat") await api("POST", `/api/photos/${photoId}/comments`, { text: encodeMentions(text.trim(), members) });
      else {
        await api("POST", "/api/questions", { photo_id: photoId, text, to: to || null });
        const r = who.find((x) => x.email === to);
        setMsg(`Asked ${to ? r?.name ?? to.split("@")[0] : "everyone"}.`);
        setTo("");
      }
      set(mode, () => "");
      onPosted();
    } catch (e) {
      setErr(`That did not work (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  const read = factsText(facts.filter((a) => a.source === "user" && !a.locked));
  return (
    <section className="card composer">
      <div className="seg" role="group" aria-label="What to add">
        {(Object.keys(MODES) as Mode[]).map((m) => (
          <button key={m} className={mode === m ? "on" : ""} aria-pressed={mode === m} onClick={() => { setMode(m); setErr(""); setMsg(""); }}>{MODES[m][0]}</button>
        ))}
      </div>
      {/* @name suggestions in a comment only: a note and a question are read as plain text */}
      <MentionInput mentions={mode === "chat"} rows={2} maxLength={MODES[mode][2]} value={text} onChange={(v) => set(mode, () => v)} placeholder={MODES[mode][1]} aria-label={MODES[mode][0]} />
      {mode === "ask" && (
        <label>
          Ask
          <select className="pick" value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Everyone</option>
            {who.map((r) => <option key={r.email} value={r.email}>{r.name ?? r.email}</option>)}
          </select>
        </label>
      )}
      <div className="row">
        {/* keyed by mode: switching mode stops the mic, so words never land in the other mode */}
        <MicButton key={mode} onText={(t) => set(mode, (c) => appendText(c, t))} />
        <button className="big primary" disabled={busy || (mode === "note" ? !dirty : !text.trim())} onClick={send}>
          {busy ? "Saving…" : mode === "note" ? "Save" : mode === "chat" ? "Post" : "Ask"}
        </button>
      </div>
      {err && <p className="error">{err}</p>}
      {msg && <p className="note">{msg}</p>}
      {mode === "note" && !dirty && status === "parsing" && <p className="sub">Reading your note…</p>}
      {mode === "note" && !dirty && status === "failed" && <p className="sub">Couldn't read this note. It's kept as you typed it.</p>}
      {mode === "note" && !dirty && status === "parsed" && <p className="sub">{read ? `Read as: ${read}` : "Note read."}</p>}
    </section>
  );
}
