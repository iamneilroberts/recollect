import { useCallback, useEffect, useState } from "react";
import { api, day, placeName, plural, usePoll, type Event, type Note, type NoteDetail, type Place, type Proposal, type RecordType } from "./api";
import { dateText, PhotoGrid } from "./Details";
import { appendText, MicButton } from "./Dictation";

const PLACEHOLDER: Record<RecordType, string> = {
  batch: "“These were all at the Oak St house. Bobby Smith from next door is in a few.”",
  person: "“Kat was born in 1968. Her brother Mike Jones is in the beach photos.”",
  place: "“The address was 123 Oak St. Bobby Smith, the neighbor kid, is in a lot of these.”",
  event: "“That was Christmas 1985 at Grandma's. Uncle Ray Smith was there.”",
};
const STATUS: Record<Note["status"], string> = { parsing: "Reading…", ready: "Waiting for you to check", failed: "Couldn't read it", applied: "Changes saved" };
const HOW = { linked: "updated", suggested: "face suggestions", rechecked: "re-checked" } as const;

/** "Remembered something?": a note on a batch, person, place or event, read into changes you confirm. Earlier notes below. */
export function RememberBox({ target_type, target_id, name, onApplied }: { target_type: RecordType; target_id: string; name: string; onApplied?: () => void }) {
  const [notes, setNotes] = useState<Note[]>([]);
  const [text, setText] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const q = `/api/notes?target_type=${target_type}&target_id=${encodeURIComponent(target_id)}`;
  const loadNotes = useCallback(() => api<{ notes: Note[] }>("GET", q).then((r) => setNotes(r.notes), () => {}), [q]);
  useEffect(() => { loadNotes(); }, [loadNotes]);

  async function save(t: string) {
    setBusy(true);
    try {
      const n = await api<Note>("POST", "/api/notes", { target_type, target_id, text: t.trim() });
      setText("");
      setErr("");
      setOpen(n.id);
      loadNotes();
    } catch (e) {
      setErr(`Could not save the note (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  const earlier = notes.filter((n) => n.id !== open);
  return (
    <section className="card remember">
      <h3>Remembered something?</h3>
      {open ? (
        <NoteFlow key={open} id={open} onClose={() => { setOpen(null); loadNotes(); }} onApplied={() => { loadNotes(); onApplied?.(); }} onRetry={save} />
      ) : (
        <>
          <p className="sub">Write what you know about {name}. You'll see what it would change before anything is saved.</p>
          <textarea rows={3} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} aria-label="What you remembered" placeholder={PLACEHOLDER[target_type]} />
          <MicButton onText={(t) => setText((c) => appendText(c, t))} />
          <button className="big primary" disabled={busy || !text.trim()} onClick={() => save(text)}>{busy ? "Saving…" : "Save note"}</button>
          {err && <p className="error">{err}</p>}
        </>
      )}
      {earlier.length > 0 && (
        <>
          <h4>Earlier notes</h4>
          <ul className="notes">
            {earlier.map((n) => (
              <li key={n.id}>
                <button onClick={() => setOpen(n.id)}>
                  <span className="ntext">{n.text}</span>
                  <span className={"sub" + (n.status === "ready" ? " wait" : "")}>{day(n.created_at)} · {STATUS[n.status]}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

// ---- proposals in plain words ----

const NEW = /^new:(\d+)$/;
/** The proposals of the same note this one needs ("new:N" anywhere in it). */
const needs = (p: Proposal): number[] =>
  Object.entries(p).flatMap(([k, v]) => (k !== "evidence" && typeof v === "string" && NEW.test(v) ? [Number(NEW.exec(v)![1])] : []));
const evidenceOf = (e: Proposal["evidence"]): string[] => (Array.isArray(e) ? e.map(String) : typeof e === "string" && e ? [e] : []);

const FIELD: Record<string, string> = {
  name: "name", aliases: "other names", address: "address", city: "town", state: "state", country: "country", notes: "notes",
  date_earliest: "from", date_latest: "to", place_id: "place", place: "place", full_name: "full name", relation_to_me: "who they are to you",
  birth_year: "born", death_year: "died", nicknames: "nicknames",
};
/** A stored day as a person would say it: "1985" for a whole year's first or last day, else "Dec 25, 1985". */
const dayText = (iso: string, end: boolean) => (iso.endsWith(end ? "-12-31" : "-01-01") ? iso.slice(0, 4) : dateText(iso, iso));
function val(field: string, v: unknown): string {
  if (v == null || v === "" || (Array.isArray(v) && !v.length)) return "";
  if (Array.isArray(v)) return v.join(", ");
  if (field === "date_earliest" || field === "date_latest") return dayText(String(v), field === "date_latest");
  return String(v);
}
type Known = { places: Place[]; events: Event[] };
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** One proposal as a line: "Grandma's house: address → 123 Oak St (was empty)". `done`: already applied, so no "was". */
function say(p: Proposal, all: Proposal[], known: Known | null, done = false): string {
  const ref = (r: unknown, kind: "place" | "event") => {
    const m = typeof r === "string" ? NEW.exec(r) : null;
    if (m) { const q = all[Number(m[1])]; return str(q?.name) ?? str(q?.city) ?? `the new ${kind}`; }
    const hit = kind === "place" ? known?.places.find((x) => x.id === r) : known?.events.find((x) => x.id === r);
    return hit ? ("city" in hit ? placeName(hit) : hit.name) : `a ${kind}`;
  };
  if (p.kind === "update") {
    const f = String(p.field);
    const isRef = f === "place" || f === "place_id";
    const to = isRef ? (str(p.place_label) ?? (p.value ? ref(p.value, "place") : "")) : val(f, p.value);
    const was = isRef ? (str(p.current_place_label) ?? (p.current ? ref(p.current, "place") : "")) : val(f, p.current);
    const who = str(p.target_label) ?? "This";
    const before = done ? "" : ` (was ${was || "empty"})`;
    return to ? `${who}: ${FIELD[f] ?? f} → ${to}${before}` : `${who}: clear ${FIELD[f] ?? f}${before}`;
  }
  if (p.kind === "new_person") {
    const full = str(p.full_name) && p.full_name !== p.display_name ? ` (${p.full_name})` : "";
    return "New person: " + [`${p.display_name}${full}`, str(p.relation_to_me), p.birth_year ? `born ${p.birth_year}` : null].filter(Boolean).join(", ");
  }
  if (p.kind === "new_place") return "New place: " + [str(p.name), str(p.address), str(p.city), str(p.state)].filter(Boolean).join(", ");
  if (p.kind === "new_event")
    return "New event: " + [str(p.name), dateText(p.date_earliest, p.date_latest), p.place_id ? `at ${ref(p.place_id, "place")}` : null].filter(Boolean).join(", ");
  if (p.kind === "link") return `${ref(p.event_id, "event")} happened at ${str(p.place_label) ?? ref(p.place_id, "place")}`;
  return String(p.kind);
}

// ---- one note: reading → confirm → changed photos ----

function NoteFlow({ id, onClose, onApplied, onRetry }: { id: string; onClose: () => void; onApplied: () => void; onRetry: (text: string) => void }) {
  const [n, setN] = useState<NoteDetail | null>(null);
  const [on, setOn] = useState<Set<number>>(new Set());
  const [known, setKnown] = useState<Known | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const load = useCallback(() => api<NoteDetail>("GET", `/api/notes/${id}`).then(setN, (e) => setErr(`Could not load the note (${e.message})`)), [id]);
  useEffect(() => { load(); }, [load]);
  usePoll(load, 3000, n?.status === "parsing" || (n?.status === "applied" && n.rechecking > 0));

  const status = n?.status;
  useEffect(() => {
    if (status === "ready") setOn(new Set(n!.proposals?.map((_, i) => i)));
    // names for references to existing places and events the note doesn't label
    if (status === "ready" || status === "applied")
      Promise.all([api<{ places: Place[] }>("GET", "/api/places"), api<{ events: Event[] }>("GET", "/api/events")])
        .then(([a, b]) => setKnown({ places: a.places, events: b.events }), () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  if (!n) return err ? <p className="error">{err}</p> : <p className="quiet">Loading…</p>;
  const props = n.proposals ?? [];
  const blocked = (i: number) => needs(props[i]).filter((j) => !on.has(j));
  function toggle(i: number) {
    const next = new Set(on);
    if (next.has(i)) {
      // unticking a new record also unticks everything that refers to it
      const drop = [i];
      while (drop.length) {
        const j = drop.pop()!;
        next.delete(j);
        props.forEach((p, k) => { if (next.has(k) && needs(p).includes(j)) drop.push(k); });
      }
    } else if (!blocked(i).length) next.add(i);
    setOn(next);
  }
  async function apply() {
    setBusy(true);
    try {
      setN(await api<NoteDetail>("POST", `/api/notes/${id}/apply`, { accept: [...on].sort((a, b) => a - b) }));
      setErr("");
      onApplied();
    } catch (e) {
      setErr(`Could not apply (${(e as Error).message})`);
      load();
    } finally {
      setBusy(false);
    }
  }
  const quote = <blockquote className="ntext">{n.text}</blockquote>;

  if (n.status === "parsing")
    return (
      <div className="noteflow">
        {quote}
        <p className="reading"><span className="dot" /> Reading your note…</p>
        <p className="sub">This takes a minute or so. You can leave; the note waits under Earlier notes.</p>
        <button className="big" onClick={onClose}>Close</button>
      </div>
    );
  if (n.status === "failed")
    return (
      <div className="noteflow">
        {quote}
        <p className="error">We couldn't read this note. Nothing was changed.</p>
        <div className="row">
          <button className="big primary" onClick={() => onRetry(n.text)}>Try again</button>
          <button className="big" onClick={onClose}>Close</button>
        </div>
      </div>
    );
  if (n.status === "ready")
    return (
      <div className="noteflow">
        {quote}
        {props.length === 0 ? (
          <p>We didn't find anything to change in this note.</p>
        ) : (
          <>
            <p><strong>Is this right?</strong> Untick anything that's wrong. Nothing changes until you tap Apply.</p>
            <ul className="props">
              {props.map((p, i) => {
                const b = blocked(i);
                return (
                  <li key={i}>
                    <label className={"check prop" + (b.length ? " off" : "")}>
                      <input type="checkbox" checked={on.has(i)} disabled={b.length > 0 || busy} onChange={() => toggle(i)} />
                      <span>
                        <span className="say">{say(p, props, known)}</span>
                        {evidenceOf(p.evidence).map((e, k) => <span key={k} className="ev">“{e}”</span>)}
                        {b.length > 0 && <span className="ev">Needs “{say(props[b[0]], props, known)}”</span>}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {err && <p className="error">{err}</p>}
        <div className="row">
          {props.length > 0 && <button className="big primary" disabled={!on.size || busy} onClick={apply}>{busy ? "Applying…" : `Apply ${plural(on.size, "change")}`}</button>}
          <button className="big" onClick={onClose}>{props.length ? "Cancel" : "Close"}</button>
        </div>
      </div>
    );

  // applied
  const how = new Map(n.changed.map((c) => [c.photo.id, c.how]));
  return (
    <div className="noteflow">
      {quote}
      <p className="okline">✓ Saved {plural(n.accepted?.length ?? 0, "change")}{n.applied_at ? ` on ${day(n.applied_at)}` : ""}.</p>
      <ul className="done">{(n.accepted ?? []).map((i) => props[i] && <li key={i}>{say(props[i], props, known, true)}</li>)}</ul>
      <h4>Photos changed by this note</h4>
      {n.changed.length > 0 ? (
        <PhotoGrid photos={n.changed.map((c) => c.photo)} badge={(p) => <span className={"badge how " + how.get(p.id)}>{HOW[how.get(p.id)!]}</span>} />
      ) : (
        <p className="quiet">{n.rechecking ? "None yet." : "No photos changed."}</p>
      )}
      {n.rechecking > 0 && <p className="reading"><span className="dot" /> {plural(n.rechecking, "more photo")} being re-checked…</p>}
      <p className="sub">What the AI suggests after a re-check waits in <a href="#/review/changes">Review → Changes</a>. New face suggestions wait on the person's page.</p>
      {err && <p className="error">{err}</p>}
      <button className="big" onClick={onClose}>Done</button>
    </div>
  );
}
