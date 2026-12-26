import { useCallback, useEffect, useState } from "react";
import { api, placeName, placeWhere, plural, useMe, type Event, type EventDetail, type Place, type PlaceDetail } from "./api";
import { dateText, isoDay, PhotoGrid, typed } from "./Details";
import { RememberBox } from "./Remember";
import { TidyLink } from "./Tidy";
import { PositionEditor } from "./Timeline";

/** People · Places · Events · Pets, at the top of each list (the nav has no room for more tabs). People opens on Faces (#13). */
export function RecordTabs({ cur }: { cur: "people" | "places" | "events" | "pets" }) {
  return (
    <>
      <nav className="seg" aria-label="People, places, events and pets">
        {(["people", "places", "events", "pets"] as const).map((k) => (
          <a key={k} href={k === "people" ? "#/wall" : `#/${k}`} className={k === cur ? "on" : ""} aria-current={k === cur ? "page" : undefined}>
            {k[0].toUpperCase() + k.slice(1)}
          </a>
        ))}
      </nav>
      <TidyLink />
    </>
  );
}

const Proposed = () => <span className="src ai">AI made</span>;
const nn = (s: string) => (s.trim() === "" ? null : s.trim());
// the server takes at most 20 other names of up to 200 characters each
const list = (s: string) => s.split(",").map((x) => x.trim().slice(0, 200)).filter(Boolean).slice(0, 20);

// ---- lists ----

const PlaceList = ({ rows }: { rows: Place[] }) => (
  <ul className="list recs">
    {rows.map((p) => (
      <li key={p.id}>
        <a href={`#/places/${p.id}`}>
          <strong>{placeName(p)}</strong> {p.status === "proposed" && <Proposed />}
          <span className="sub">{[placeWhere(p), plural(p.photo_count, "photo")].filter(Boolean).join(" · ")}</span>
        </a>
      </li>
    ))}
  </ul>
);

/** #20: places with no photos are folded under "Unused places" for admins (to merge or remove) and hidden from members. */
export function Places() {
  const [rows, setRows] = useState<Place[] | null>(null);
  const admin = useMe()?.role === "admin";
  const used = rows?.filter((p) => p.photo_count > 0) ?? [], unused = rows?.filter((p) => !p.photo_count) ?? [];
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: "", city: "", state: "" });
  useEffect(() => {
    api<{ places: Place[] }>("GET", "/api/places").then((r) => setRows(r.places)).catch((e) => setError(`Could not load places (${e.message})`));
  }, []);
  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const r = await api<PlaceDetail>("POST", "/api/places", { name: nn(f.name), city: nn(f.city), state: nn(f.state) });
      location.hash = `#/places/${r.id}`;
    } catch (e2) {
      setError(`Could not add the place (${(e2 as Error).message})`);
    }
  }
  return (
    <main className="page">
      <RecordTabs cur="places" />
      <h2>Places</h2>
      <p className="hint">Houses, towns and spots the photos were taken. Fix a place here and every photo there shows it.</p>
      {!adding ? (
        <button className="big primary" onClick={() => setAdding(true)}>New place</button>
      ) : (
        <form className="card stack" onSubmit={create}>
          <label>Place<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Grandma's house" maxLength={200} autoFocus /></label>
          <div className="row">
            <label>Town or city<input value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} maxLength={200} /></label>
            <label>State<input value={f.state} onChange={(e) => setF({ ...f, state: e.target.value })} maxLength={200} /></label>
          </div>
          <div className="row">
            <button className="big primary" disabled={!f.name.trim() && !f.city.trim()}>Add place</button>
            <button type="button" className="big" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      )}
      {error && <p className="error">{error}</p>}
      {rows && used.length === 0 && <p className="empty">No places yet. They appear as photos get a place.</p>}
      <PlaceList rows={used} />
      {admin && unused.length > 0 && (
        <details className="tidy">
          <summary>Unused places ({unused.length})</summary>
          <PlaceList rows={unused} />
        </details>
      )}
    </main>
  );
}

export function Events() {
  const [rows, setRows] = useState<Event[] | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  useEffect(() => {
    api<{ events: Event[] }>("GET", "/api/events").then((r) => setRows(r.events)).catch((e) => setError(`Could not load events (${e.message})`));
  }, []);
  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const r = await api<EventDetail>("POST", "/api/events", { name: name.trim() });
      location.hash = `#/events/${r.id}`;
    } catch (e2) {
      setError(`Could not add the event (${(e2 as Error).message})`);
    }
  }
  return (
    <main className="page">
      <RecordTabs cur="events" />
      <h2>Events</h2>
      <p className="hint">Days worth a name, like a birthday or a trip. Oldest first.</p>
      {!adding ? (
        <button className="big primary" onClick={() => setAdding(true)}>New event</button>
      ) : (
        <form className="card stack" onSubmit={create}>
          <label>Event<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Jordan's 2nd birthday" maxLength={200} required autoFocus /></label>
          <div className="row">
            <button className="big primary" disabled={!name.trim()}>Add event</button>
            <button type="button" className="big" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      )}
      {error && <p className="error">{error}</p>}
      {rows && rows.length === 0 && <p className="empty">No events yet. They appear as photos get an event.</p>}
      <ul className="list recs">
        {rows?.map((v) => (
          <li key={v.id}>
            <a href={`#/events/${v.id}`}>
              <strong>{v.name}</strong> {v.status === "proposed" && <Proposed />}
              <span className="sub">
                {[dateText(v.date_earliest, v.date_latest), v.place && placeName(v.place), plural(v.photo_count, "photo")].filter(Boolean).join(" · ")}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </main>
  );
}

// ---- shared detail parts ----

/** Loads a record; `fill` is true on the first load and after a save, so the form shows what was stored. */
function useRecord<T>(url: string) {
  const [d, setD] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [gen, setGen] = useState(0); // bumped when the form should refill from the record
  const load = useCallback(async (refill = true) => {
    try {
      setD(await api<T>("GET", url));
      setError("");
      if (refill) setGen((g) => g + 1);
    } catch (e) {
      setError(`Could not load this (${(e as Error).message})`);
    }
  }, [url]);
  useEffect(() => { load(); }, [load]);
  return { d, error, setError, load, gen };
}

/** "AI made this" with a one-tap confirm (an empty edit confirms the record). */
function ProposedBanner({ type, id, onDone }: { type: "place" | "event"; id: string; onDone: () => void }) {
  const [err, setErr] = useState("");
  return (
    <div className="card proposed">
      <p>The AI made this {type} from the photos. Is it right?</p>
      <button className="big primary" onClick={() => api("PATCH", `/api/${type}s/${id}`, {}).then(onDone, (e) => setErr(`Could not save (${e.message})`))}>
        Yes, keep it
      </button>
      <span className="sub"> Or fix it below, or merge it into the right one.</span>
      {err && <p className="error">{err}</p>}
    </div>
  );
}

/** "Same as another place?": pick the right record, confirm, and this one's photos and notes move there. */
function Merge<R extends { id: string }>({ type, id, label, nameOf }: { type: "place" | "event"; id: string; label: string; nameOf: (r: R) => string }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState<R[]>([]);
  const [into, setInto] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) api<Record<string, R[]>>("GET", `/api/${type}s`).then((r) => setAll(r[`${type}s`].filter((x) => x.id !== id)), (e) => setErr(`Could not load (${e.message})`));
  }, [open, type, id]);
  async function merge() {
    const target = all.find((x) => x.id === into);
    if (!target || !confirm(`Merge “${label}” into “${nameOf(target)}”? Its photos and notes move there, and “${label}” becomes another name for it.`)) return;
    setBusy(true);
    try {
      await api("POST", `/api/${type}s/${id}/merge`, { into });
      location.hash = `#/${type}s/${into}`;
    } catch (e) {
      setErr(`Could not merge (${(e as Error).message})`);
      setBusy(false);
    }
  }
  if (!open) return <p><button className="big" onClick={() => setOpen(true)}>Same as another {type}?</button></p>;
  return (
    <section className="card">
      <h3>Same as another {type}?</h3>
      <p className="sub">Pick the {type} “{label}” really is. Everything here moves to it.</p>
      <select className="pick" aria-label={`The right ${type}`} value={into} onChange={(e) => setInto(e.target.value)}>
        <option value="">Choose…</option>
        {all.map((r) => <option key={r.id} value={r.id}>{nameOf(r)}</option>)}
      </select>
      <div className="row">
        <button className="big primary" disabled={!into || busy} onClick={merge}>Merge</button>
        <button className="big" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      {err && <p className="error">{err}</p>}
    </section>
  );
}

function Photos({ photos, kind }: { photos: PlaceDetail["photos"]; kind: "place" | "event" }) {
  return (
    <section>
      <h3>Photos</h3>
      {photos.length ? <PhotoGrid photos={photos} /> : <p className="quiet">No photos yet. In a photo's Details, tap {kind === "place" ? "Place" : "Event"} and pick this one.</p>}
    </section>
  );
}

// ---- place page ----

export function PlacePage({ id }: { id: string }) {
  const { d, error, setError, load, gen } = useRecord<PlaceDetail>(`/api/places/${id}`);
  const [f, setF] = useState({ name: "", aliases: "", address: "", city: "", state: "", country: "", notes: "" });
  const [msg, setMsg] = useState("");
  useEffect(() => {
    if (d) setF({ name: d.name ?? "", aliases: d.aliases.join(", "), address: d.address ?? "", city: d.city ?? "", state: d.state ?? "", country: d.country ?? "", notes: d.notes ?? "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gen]);
  if (!d) return <main className="page">{error ? <p className="error">{error}</p> : <p className="empty">Loading…</p>}</main>;
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { setF({ ...f, [k]: e.target.value }); setMsg(""); };
  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api("PATCH", `/api/places/${id}`, {
        name: nn(f.name), aliases: list(f.aliases), address: nn(f.address), city: nn(f.city), state: nn(f.state), country: nn(f.country), notes: nn(f.notes),
      });
      setMsg("Saved. Every photo here shows it now.");
      await load();
    } catch (e2) {
      setError(`Could not save (${(e2 as Error).message})`);
    }
  }
  const name = placeName(d);
  return (
    <main className="page">
      <p><a href="#/places">← All places</a></p>
      <h2>{name}</h2>
      <p className="sub">{[d.address, placeWhere(d), plural(d.photo_count, "photo")].filter(Boolean).join(" · ")}</p>
      {error && <p className="error">{error}</p>}
      {d.status === "proposed" && <ProposedBanner type="place" id={id} onDone={() => load()} />}
      <Photos photos={d.photos} kind="place" />
      <RememberBox target_type="place" target_id={id} name={name} onApplied={() => load()} />
      {d.events.length > 0 && (
        <section>
          <h3>Events here</h3>
          <ul className="list recs">
            {d.events.map((v) => (
              <li key={v.id}><a href={`#/events/${v.id}`}><strong>{v.name}</strong><span className="sub">{dateText(v.date_earliest, v.date_latest) || "Date unknown"}</span></a></li>
            ))}
          </ul>
        </section>
      )}
      <section className="card">
        <h3>On the map</h3>
        <p className="sub">{d.lat != null ? <><a href="#/map">Shown on the map</a>.</> : "Not on the map yet."} Typed in by hand, so the address stays private.</p>
        <PositionEditor id={id} lat={d.lat ?? null} lon={d.lon ?? null} onSaved={() => load()} />
      </section>
      <form className="card" onSubmit={save}>
        <h3>About {name}</h3>
        <label>Name<input value={f.name} onChange={set("name")} maxLength={200} placeholder="Grandma's house" /></label>
        <label>Other names (separate with commas)<input value={f.aliases} onChange={set("aliases")} placeholder="the Thornton house, Nana's" /></label>
        <label>Street address<input value={f.address} onChange={set("address")} maxLength={300} placeholder="123 Oak St" /></label>
        <div className="row">
          <label>Town or city<input value={f.city} onChange={set("city")} maxLength={200} /></label>
          <label>State<input value={f.state} onChange={set("state")} maxLength={200} /></label>
        </div>
        <label>Country<input value={f.country} onChange={set("country")} maxLength={200} /></label>
        <label>Notes<textarea rows={3} value={f.notes} onChange={set("notes")} maxLength={2000} /></label>
        <button className="big primary" disabled={!f.name.trim() && !f.city.trim()}>Save</button>
        {!f.name.trim() && !f.city.trim() && <p className="sub">A place needs a name or a town.</p>}
        {msg && <p className="hint">{msg}</p>}
      </form>
      <Merge<Place> type="place" id={id} label={name} nameOf={(r) => [placeName(r), placeWhere(r)].filter(Boolean).join(", ")} />
    </main>
  );
}

// ---- event page ----

export function EventPage({ id }: { id: string }) {
  const { d, error, setError, load, gen } = useRecord<EventDetail>(`/api/events/${id}`);
  const [f, setF] = useState({ name: "", aliases: "", from: "", to: "", place_id: "", notes: "" });
  const [places, setPlaces] = useState<Place[]>([]);
  const [msg, setMsg] = useState("");
  useEffect(() => {
    if (d) setF({ name: d.name, aliases: d.aliases.join(", "), from: typed(d.date_earliest, false), to: typed(d.date_latest, true), place_id: d.place_id ?? "", notes: d.notes ?? "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gen]);
  useEffect(() => { api<{ places: Place[] }>("GET", "/api/places").then((r) => setPlaces(r.places), () => {}); }, []);
  if (!d) return <main className="page">{error ? <p className="error">{error}</p> : <p className="empty">Loading…</p>}</main>;
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => { setF({ ...f, [k]: e.target.value }); setMsg(""); };
  async function save(e: React.FormEvent) {
    e.preventDefault();
    const lo = f.from.trim() ? isoDay(f.from, false) : null, hi = f.from.trim() || f.to.trim() ? isoDay(f.to.trim() || f.from, true) : null;
    if ((f.from.trim() && !lo) || (f.to.trim() && !hi)) return setError("Type a year like 1985, or a date like 1985-12-25.");
    if (!lo && hi) return setError("Fill in “From” too.");
    if (lo && hi && lo > hi) return setError("The first date must come before the second.");
    try {
      await api("PATCH", `/api/events/${id}`, { name: f.name.trim(), aliases: list(f.aliases), date_earliest: lo, date_latest: hi, place_id: f.place_id || null, notes: nn(f.notes) });
      setError("");
      setMsg("Saved. Every photo of it shows it now.");
      await load();
    } catch (e2) {
      setError(`Could not save (${(e2 as Error).message})`);
    }
  }
  const when = dateText(d.date_earliest, d.date_latest);
  return (
    <main className="page">
      <p><a href="#/events">← All events</a></p>
      <h2>{d.name}</h2>
      <p className="sub">
        {when || "Date unknown"}
        {d.place && <> · <a href={`#/places/${d.place.id}`}>{placeName(d.place)}</a></>}
        {` · ${plural(d.photo_count, "photo")}`}
      </p>
      {error && <p className="error">{error}</p>}
      {d.status === "proposed" && <ProposedBanner type="event" id={id} onDone={() => load()} />}
      <Photos photos={d.photos} kind="event" />
      <RememberBox target_type="event" target_id={id} name={d.name} onApplied={() => load()} />
      <form className="card" onSubmit={save}>
        <h3>About {d.name}</h3>
        <label>Name<input value={f.name} onChange={set("name")} maxLength={200} required /></label>
        <label>Other names (separate with commas)<input value={f.aliases} onChange={set("aliases")} placeholder="Christmas '85" /></label>
        <div className="row">
          <label>From<input value={f.from} onChange={set("from")} placeholder="1985" inputMode="numeric" /></label>
          <label>To<input value={f.to} onChange={set("to")} placeholder="same" inputMode="numeric" /></label>
        </div>
        <p className="sub">A year, a month (1985-12) or a day (1985-12-25). Leave “To” empty for the same.</p>
        <label>Where
          <select className="pick" value={f.place_id} onChange={set("place_id")}>
            <option value="">No place yet</option>
            {places.map((p) => <option key={p.id} value={p.id}>{[placeName(p), placeWhere(p)].filter(Boolean).join(", ")}</option>)}
          </select>
        </label>
        <label>Notes<textarea rows={3} value={f.notes} onChange={set("notes")} maxLength={2000} /></label>
        <button className="big primary" disabled={!f.name.trim()}>Save</button>
        {msg && <p className="hint">{msg}</p>}
      </form>
      <Merge<Event> type="event" id={id} label={d.name} nameOf={(r) => [r.name, dateText(r.date_earliest, r.date_latest)].filter(Boolean).join(", ")} />
    </main>
  );
}
