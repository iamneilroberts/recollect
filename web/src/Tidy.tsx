import { useCallback, useEffect, useState } from "react";
import { api, placeName, placeWhere, plural, useMe, type Crop } from "./api";
import { FaceCrop } from "./Faces";
import { RecordTabs } from "./Records";

type PlaceSide = { id: string; name: string | null; aliases: string[]; address: string | null; city: string | null; state: string | null; photo_count: number };
type PersonSide = {
  id: string; display_name: string; full_name: string | null; nicknames: string[]; relation_to_me: string | null;
  birth_year: number | null; death_year: number | null; linked: boolean; photo_count: number; cover: Crop | null;
};
type Pair<T> = { a: T; b: T; reasons: string[] };
type Pairs = { places: Pair<PlaceSide>[]; people: Pair<PersonSide>[] };

const placeLabel = (p: PlaceSide) => placeName(p);
const placeLine = (p: PlaceSide) => [placeWhere(p), p.address, p.aliases.length ? `also “${p.aliases.join("”, “")}”` : null, plural(p.photo_count, "photo")].filter(Boolean).join(" · ");
const personLine = (p: PersonSide) =>
  [p.full_name !== p.display_name ? p.full_name : null, p.nicknames.length ? `also “${p.nicknames.join("”, “")}”` : null, p.relation_to_me,
    p.birth_year ? `born ${p.birth_year}` : null, plural(p.photo_count, "photo")].filter(Boolean).join(" · ");

/** "Possible duplicates (3)" for the top of the People, Places and Events lists, for admins (#13); nothing when there are none. */
export function TidyLink() {
  const [n, setN] = useState(0);
  const admin = useMe()?.role === "admin";
  useEffect(() => { if (admin) api<{ total: number }>("GET", "/api/hygiene/count").then((r) => setN(r.total)).catch(() => {}); }, [admin]);
  return admin && n && !location.hash.startsWith("#/tidy") ? <p><a className="big btnlink" href="#/tidy">Possible duplicates ({n})</a></p> : null;
}

/** Places and people that look like the same one: keep one (the other merges into it), or say they are not the same. */
export function Tidy() {
  const [d, setD] = useState<Pairs | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<Pairs>("GET", "/api/hygiene").then(setD).catch((e) => setErr(`Could not load (${e.message})`)), []);
  useEffect(() => { load(); }, [load]);

  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setErr("");
    try {
      await f();
      await load();
    } catch (e) {
      setErr(`Could not save (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }
  const keep = (kind: "place" | "person", keepId: string, keepName: string, goneId: string, goneName: string) => {
    const what = kind === "place" ? "Its photos, events and notes move there" : "Their faces, notes and sharing choices move there (the stricter choice wins)";
    if (confirm(`Merge “${goneName}” into “${keepName}”? ${what}, and “${goneName}” becomes another name for it.`))
      run(() => api("POST", `/api/${kind === "place" ? "places" : "people"}/${goneId}/merge`, { into: keepId }));
  };
  const notSame = (kind: "place" | "person", a: string, b: string) => run(() => api("POST", "/api/hygiene/dismiss", { kind, a, b }));

  const buttons = (kind: "place" | "person", a: { id: string; n: string }, b: { id: string; n: string }) => (
    <div className="row">
      <button className="big" disabled={busy} onClick={() => keep(kind, a.id, a.n, b.id, b.n)}>Keep “{a.n}”</button>
      <button className="big" disabled={busy} onClick={() => keep(kind, b.id, b.n, a.id, a.n)}>Keep “{b.n}”</button>
      <button className="big" disabled={busy} onClick={() => notSame(kind, a.id, b.id)}>Not the same</button>
    </div>
  );

  return (
    <main className="page">
      <RecordTabs cur="people" />
      <h2>Possible duplicates</h2>
      <p className="hint">Places and people that may be the same one written two ways. Keep one and the other moves into it on every photo. Anything a person confirmed stays confirmed.</p>
      {err && <p className="error">{err}</p>}
      {d && !d.places.length && !d.people.length && <p className="empty">Nothing to tidy right now.</p>}
      {d && d.people.length > 0 && <h3>People</h3>}
      {d?.people.map(({ a, b, reasons }) => (
        <section className="card" key={a.id + b.id}>
          <p className="sub">{reasons.join(" · ")}</p>
          {[a, b].map((p) => (
            <a key={p.id} className="tidyside" href={`#/people/${p.id}`}>
              {p.cover ? <FaceCrop crop={p.cover} className="med" /> : <span className="facecrop med" />}
              <span><strong>{p.display_name}</strong><span className="sub">{personLine(p)}</span></span>
            </a>
          ))}
          {buttons("person", { id: a.id, n: a.display_name }, { id: b.id, n: b.display_name })}
        </section>
      ))}
      {d && d.places.length > 0 && <h3>Places</h3>}
      {d?.places.map(({ a, b, reasons }) => (
        <section className="card" key={a.id + b.id}>
          <p className="sub">{reasons.join(" · ")}</p>
          {[a, b].map((p) => (
            <a key={p.id} className="tidyside" href={`#/places/${p.id}`}>
              <span><strong>{placeLabel(p)}</strong><span className="sub">{placeLine(p)}</span></span>
            </a>
          ))}
          {buttons("place", { id: a.id, n: placeLabel(a) }, { id: b.id, n: placeLabel(b) })}
        </section>
      ))}
    </main>
  );
}
