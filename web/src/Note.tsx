import { useEffect, useState } from "react";
import { api, type Assertion, type NoteInfo } from "./api";
import { appendText, MicButton } from "./Dictation";

/** One line from the facts read out of a note (source 'user', not locked). */
export function factsText(facts: Assertion[]) {
  const get = (f: string) => facts.find((a) => a.field === f)?.value as any;
  const out: string[] = [];
  const people = get("people") as { name: string; relation: string | null }[] | undefined;
  if (people?.length) out.push(people.map((p) => (p.relation ? `${p.name} (${p.relation})` : p.name)).join(", "));
  const place = get("place");
  if (place) out.push([place.name, place.city, place.state].filter(Boolean).join(", "));
  const lo = (get("date_earliest") as string | undefined)?.slice(0, 4), hi = (get("date_latest") as string | undefined)?.slice(0, 4);
  if (lo || hi) out.push(lo && hi && lo !== hi ? `${lo}–${hi}` : (lo ?? hi)!);
  if (get("event")) out.push(get("event"));
  return out.join(" · ");
}

/** A note about one photo. The homelab reads it into people, place, dates and event for that photo. */
export function NoteBox({ photoId, note, status, facts, label = "Note about this photo", onEdit, onDirty, onSaved }: {
  photoId: string; note: NoteInfo["note"]; status: NoteInfo["note_status"]; facts?: Assertion[];
  label?: string; onEdit?: () => void; onDirty?: (dirty: boolean) => void; onSaved: () => void;
}) {
  const [text, setText] = useState(note ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const dirty = text.trim() !== (note ?? "");
  useEffect(() => { onDirty?.(dirty); }, [dirty, onDirty]);
  const read = facts ? factsText(facts.filter((a) => a.source === "user" && !a.locked)) : "";

  async function save() {
    setBusy(true);
    try {
      await api("PATCH", `/api/photos/${photoId}`, { note: text });
      setErr("");
      onSaved();
    } catch (e) {
      setErr(`Could not save the note (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="notebox">
      <label>
        {label}
        <textarea rows={2} maxLength={2000} value={text} onChange={(e) => { setText(e.target.value); onEdit?.(); }}
          placeholder="Who, where, when: “Jordan's 2nd birthday at Mom's, 1994”" />
      </label>
      <MicButton onText={(t) => { setText((c) => appendText(c, t)); onEdit?.(); }} />
      {dirty && <button className="big primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save note"}</button>}
      {err && <p className="error">{err}</p>}
      {!dirty && status === "parsing" && <p className="sub">Reading your note…</p>}
      {!dirty && status === "failed" && <p className="sub">Couldn't read this note. It's kept as you typed it.</p>}
      {!dirty && status === "parsed" && <p className="sub">{read ? `Read as: ${read}` : "Note read."}</p>}
    </div>
  );
}

/** The caption shown with a photo. Saved as typed and locked: the app never rewrites it. */
export function CaptionBox({ photoId, caption, ai, onSaved }: { photoId: string; caption: string | null; ai?: string | null; onSaved: () => void }) {
  const [text, setText] = useState(caption ?? ai ?? "");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function save() {
    setBusy(true);
    try {
      await api("PATCH", `/api/photos/${photoId}`, { caption: text });
      setErr("");
      setEditing(false);
      onSaved();
    } catch (e) {
      setErr(`Could not save the caption (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  if (!editing)
    return (
      <p className="caption">
        {caption ? <span>{caption} </span> : ai ? <span>{ai} <span className="src ai">AI</span> </span> : null}
        <button className="linkish" onClick={() => setEditing(true)}>{caption || ai ? "Edit caption" : "+ Add a caption"}</button>
      </p>
    );
  return (
    <div className="notebox">
      <label>
        Caption
        <textarea rows={2} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} autoFocus
          placeholder="“Grandma's 80th birthday, Monroe, 1994”" />
      </label>
      <div className="row">
        <button className="big primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save caption"}</button>
        <button className="big" onClick={() => { setText(caption ?? ai ?? ""); setEditing(false); }}>Cancel</button>
      </div>
      {err && <p className="error">{err}</p>}
    </div>
  );
}
