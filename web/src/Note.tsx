import { useEffect, useState } from "react";
import { api, useMe, type Assertion, type NoteInfo } from "./api";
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

/** The caption shown with a photo, for anyone to change. Saved as typed and locked: the app never rewrites it. Admins
 *  also get its history, with each earlier version's writer and time, and can put one back (as a new version).
 *  `onClose` (the feed card): only the edit box, open at once; Save and Cancel close it. */
export function CaptionBox({ photoId, caption, ai, onSaved, onClose }: {
  photoId: string; caption: string | null; ai?: string | null; onSaved: (caption: string | null) => void; onClose?: () => void;
}) {
  const [text, setText] = useState(caption ?? ai ?? "");
  const [editing, setEditingState] = useState(!!onClose);
  const setEditing = (v: boolean) => { setEditingState(v); if (!v) onClose?.(); };
  const [history, setHistory] = useState(false);
  const admin = useMe()?.role === "admin";
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function save() {
    setBusy(true);
    try {
      await api("PATCH", `/api/photos/${photoId}`, { caption: text });
      setErr("");
      setEditing(false);
      onSaved(text.trim() || null);
    } catch (e) {
      setErr(`Could not save the caption (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  if (!editing)
    return (
      <>
        <p className="caption">
          {caption ? <span>{caption} </span> : ai ? <span>{ai} <span className="src ai">AI</span> </span> : null}
          <button className="linkish" onClick={() => setEditing(true)}>{caption || ai ? "Edit caption" : "+ Add a caption"}</button>
          {admin && <> <button className="linkish" aria-expanded={history} onClick={() => setHistory(!history)}>Caption history</button></>}
        </p>
        {admin && history && <CaptionHistory photoId={photoId} current={caption} onRestored={onSaved} />}
      </>
    );
  return (
    <div className="notebox">
      <label>
        Caption
        <textarea rows={2} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} autoFocus
          // a caption is one line: Enter saves, Escape puts it back
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !busy) { e.preventDefault(); save(); }
            if (e.key === "Escape") { e.stopPropagation(); setText(caption ?? ai ?? ""); setEditing(false); }
          }}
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

type CaptionVersion = { id: number; caption: string; by: string | null; created_at: number; current: boolean };

/** Admins: every caption people typed for this photo, newest first, each with "Restore this one" (POST .../restore). */
function CaptionHistory({ photoId, current, onRestored }: { photoId: string; current: string | null; onRestored: (caption: string) => void }) {
  const [list, setList] = useState<CaptionVersion[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const load = () => api<{ history: CaptionVersion[] }>("GET", `/api/photos/${photoId}/caption/history`)
    .then((r) => setList(r.history), (e) => setErr(`Could not load the history (${e.message})`));
  useEffect(() => { load(); }, [photoId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function restore(v: CaptionVersion) {
    setBusy(true);
    try {
      await api("POST", `/api/photos/${photoId}/caption/restore`, { assertion_id: v.id });
      setErr("");
      await load();
      onRestored(v.caption);
    } catch (e) {
      setErr(`Could not restore it (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  const when = (ms: number) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  return (
    <div className="caphist">
      {list?.length === 0 && <p className="sub">Nobody has typed a caption for this photo yet.</p>}
      {list && list.length > 0 && (
        <ul>
          {list.map((v) => (
            <li key={v.id}>
              <span className="capv">{v.caption}</span>
              <span className="sub">{v.by ?? "Someone"} · {when(v.created_at)}</span>
              {v.current ? <span className="src">Showing now</span>
                : v.caption === current ? null // the same words as now: restoring changes nothing
                : <button className="linkish" disabled={busy} onClick={() => restore(v)}>Restore this one</button>}
            </li>
          ))}
        </ul>
      )}
      {err && <p className="error">{err}</p>}
    </div>
  );
}
