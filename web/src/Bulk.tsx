import { useEffect, useState } from "react";
import { api, displayNames, imgUrl, plural, type ImgInfo, type PersonRow } from "./api";
import { fmt, isoDay, Picks } from "./Details";
import { Blur } from "./Sensitive";

type Conflict = { photo_id: string; field: "date" | "place" | "event" | "description"; current: unknown; photo: ImgInfo };
type Result = { applied: Record<string, number>; unchanged: number; conflicts: Conflict[]; missing: number };
const WORDS: Record<string, string> = { date: "date", place: "place", event: "event", description: "description", person: "person" };

/** What a bulk apply did, in a line: "Added the place to 3 photos and Kat to 2." */
function summary(r: Result, who: string | null) {
  const parts = Object.entries(r.applied).filter(([, n]) => n).map(([k, n]) => `${k === "person" ? who ?? "the person" : `the ${WORDS[k]}`} to ${plural(n, "photo")}`);
  return parts.length ? `Added ${parts.join(", ")}.` : "Nothing new to add.";
}

/**
 * Add a date range, place, event, description or person to the selected photos. What you add counts as yours, and
 * replaces empty or AI values. A photo where someone already confirmed a different value is listed: use the new
 * value there, or skip it.
 */
export function BulkSheet({ ids, onDone, only }: { ids: string[]; onDone: (note: string) => void; only?: "person" | "date" }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [pl, setPl] = useState({ name: "", city: "", state: "" });
  const [placeId, setPlaceId] = useState<{ id: string; label: string } | null>(null);
  const [ev, setEv] = useState("");
  const [eventId, setEventId] = useState<{ id: string; label: string } | null>(null);
  const [desc, setDesc] = useState("");
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [person, setPerson] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [body, setBody] = useState<Record<string, unknown> | null>(null);
  const [res, setRes] = useState<Result | null>(null);
  const [open, setOpen] = useState<Conflict[]>([]);
  const [replaced, setReplaced] = useState(0);

  useEffect(() => { api<PersonRow[]>("GET", "/api/people").then(setPeople).catch(() => setPeople([])); }, []);
  const label = displayNames(people);
  const who = label.get(person) ?? null;

  function values(): Record<string, unknown> | string {
    const v: Record<string, unknown> = {};
    if (from.trim() || to.trim()) {
      const lo = isoDay(from || to, false), hi = isoDay(to.trim() || from, true);
      if (!lo || !hi) return "Type a year like 1994, or a date like 1994-06-12.";
      if (lo > hi) return "The first date must come before the second.";
      Object.assign(v, { date_earliest: lo, date_latest: hi });
    }
    if (placeId) v.place_id = placeId.id;
    else if (pl.name.trim() || pl.city.trim() || pl.state.trim())
      v.place = { name: pl.name.trim() || null, city: pl.city.trim() || null, state: pl.state.trim() || null, country: null };
    if (eventId) v.event_id = eventId.id;
    else if (ev.trim()) v.event = ev.trim();
    if (desc.trim()) v.description = desc.trim();
    if (person) v.person_id = person;
    return Object.keys(v).length ? v : "Fill in at least one thing to add.";
  }

  async function send(b: Record<string, unknown>) {
    setBusy(true);
    setErr("");
    try {
      return await api<Result>("POST", "/api/photos/bulk", b);
    } catch (e) {
      setErr(`Could not save (${(e as Error).message})`);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function apply(e: React.FormEvent) {
    e.preventDefault();
    const v = values();
    if (typeof v === "string") return setErr(v);
    const r = await send({ photo_ids: ids, ...v });
    if (!r) return;
    setBody(v);
    setRes(r);
    setOpen(r.conflicts);
    if (!r.conflicts.length) onDone(summary(r, who));
  }

  /** Use the new values on these photos after all. */
  async function useNew(photoIds: string[]) {
    const r = await send({ photo_ids: photoIds, overwrite: photoIds, ...body });
    if (!r) return;
    const left = open.filter((c) => !photoIds.includes(c.photo_id));
    const n = replaced + photoIds.length;
    setReplaced(n);
    setOpen(left);
    if (!left.length) onDone(`${summary(res!, who)} Used the new values on ${plural(n, "photo")}.`);
  }

  if (res) {
    const byPhoto = [...new Set(open.map((c) => c.photo_id))];
    return (
      <div className="stack">
        <p>{summary(res, who)}</p>
        {byPhoto.length > 0 && (
          <>
            <p className="sub">
              {byPhoto.length === 1 ? "1 photo already has" : `${byPhoto.length} photos already have`} something different that a person confirmed.
              Use the new value, or skip to keep what is there.
            </p>
            <ul className="list conflicts">
              {byPhoto.map((pid) => {
                const cs = open.filter((c) => c.photo_id === pid);
                return (
                  <li key={pid} className="row">
                    <Blur box on={cs[0].photo.sensitive}><img className="cthumb" src={imgUrl("thumb", cs[0].photo)} style={{ transform: `rotate(${cs[0].photo.rotation}deg)` }} alt="" /></Blur>
                    <span className="grow">
                      {cs.map((c) => <span key={c.field} className="sub">Has {WORDS[c.field]}: {fmt(c.field, c.current) || "—"}</span>)}
                    </span>
                    <button className="big" disabled={busy} onClick={() => useNew([pid])}>Use new</button>
                    <button className="big" disabled={busy} onClick={() => setOpen(open.filter((c) => c.photo_id !== pid))}>Skip</button>
                  </li>
                );
              })}
            </ul>
            {byPhoto.length > 1 && <button className="big" disabled={busy} onClick={() => useNew(byPhoto)}>Use new on all {byPhoto.length}</button>}
          </>
        )}
        {err && <p className="error">{err}</p>}
        <button className="big primary" disabled={busy} onClick={() => onDone(summary(res, who))}>Done</button>
      </div>
    );
  }

  return (
    <form className="stack" onSubmit={apply}>
      <p className="sub">Fill in only what is true for all of them. It replaces empty and AI-made values; you choose for photos a person already set.</p>
      {(!only || only === "date") && <div className="row">
        <label>Date from<input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="1994" inputMode="numeric" /></label>
        <label>To<input value={to} onChange={(e) => setTo(e.target.value)} placeholder="same" inputMode="numeric" /></label>
      </div>}
      {only ? null : placeId ? (
        <p>Place: <strong>{placeId.label}</strong> <button type="button" className="big" onClick={() => setPlaceId(null)}>Change</button></p>
      ) : (
        <>
          <label>Place<input value={pl.name} onChange={(e) => setPl({ ...pl, name: e.target.value })} placeholder="Grandma's house" maxLength={200} /></label>
          {(pl.name || pl.city) && <Picks kind="place" q={pl.name || pl.city} busy={busy} onPick={(id, label) => setPlaceId({ id, label })} />}
          <div className="row">
            <label>Town or city<input value={pl.city} onChange={(e) => setPl({ ...pl, city: e.target.value })} maxLength={200} /></label>
            <label>State<input value={pl.state} onChange={(e) => setPl({ ...pl, state: e.target.value })} maxLength={200} /></label>
          </div>
        </>
      )}
      {only ? null : eventId ? (
        <p>Event: <strong>{eventId.label}</strong> <button type="button" className="big" onClick={() => setEventId(null)}>Change</button></p>
      ) : (
        <>
          <label>Event<input value={ev} onChange={(e) => setEv(e.target.value)} placeholder="1994 lake trip" maxLength={200} /></label>
          {ev && <Picks kind="event" q={ev} busy={busy} onPick={(id, label) => setEventId({ id, label })} />}
        </>
      )}
      {!only && <label>Description<textarea rows={2} value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={1200} /></label>}
      {(!only || only === "person") && <label>
        Someone in all of them
        <select value={person} onChange={(e) => setPerson(e.target.value)}>
          <option value="">Nobody to add</option>
          {people.map((p) => <option key={p.id} value={p.id}>{label.get(p.id)}</option>)}
        </select>
      </label>}
      {err && <p className="error">{err}</p>}
      <button className="big primary" disabled={busy}>{busy ? "Saving…" : `Add to ${plural(ids.length, "photo")}`}</button>
    </form>
  );
}
