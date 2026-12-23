import { useCallback, useEffect, useState } from "react";
import { api, imgUrl, setPhotoList, type ImgInfo } from "./api";
import { Blur } from "./Sensitive";
import { RecordTabs } from "./Records";

type Cover = ImgInfo & { sensitive: boolean };
type Pet = { id: string; name: string; species: string | null; birth_year: number | null; death_year: number | null; notes: string | null; photo_count: number; cover: Cover | null };
type Mini = { id: string; name: string; species: string | null };
type PetBody = { name: string; species?: string; birth_year?: number | null; death_year?: number | null; notes?: string };
const yr = (s: string) => (s.trim() === "" ? null : Number(s));
const years = (p: Pet) => (p.birth_year || p.death_year ? ` · ${p.birth_year ?? "?"}–${p.death_year ?? ""}` : "");

function Thumb({ c }: { c: Cover | null }) {
  return c ? <Blur on={c.sensitive}><img src={imgUrl("thumb", c)} style={{ transform: `rotate(${c.rotation}deg)` }} alt="" loading="lazy" /></Blur> : <span className="empty">🐾</span>;
}

/** #/pets: all the pets, and a form to add one. */
export function PetsList() {
  const [pets, setPets] = useState<Pet[] | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: "", species: "", born: "" });
  const load = useCallback(() => { api<{ pets: Pet[] }>("GET", "/api/pets").then((r) => setPets(r.pets)).catch((e) => setError(`Could not load pets (${e.message})`)); }, []);
  useEffect(load, [load]);
  async function add(e: React.FormEvent) {
    e.preventDefault();
    try {
      const body: PetBody = { name: f.name.trim() };
      if (f.species.trim()) body.species = f.species.trim();
      if (f.born.trim()) body.birth_year = Number(f.born);
      const p = await api<Pet>("POST", "/api/pets", body);
      location.hash = `#/pets/${p.id}`;
    } catch (e2) { setError(`Could not add the pet (${(e2 as Error).message})`); }
  }
  return (
    <main className="page">
      <RecordTabs cur="people" />
      <p><a href="#/people">← People</a></p>
      <h2>Pets</h2>
      {error && <p className="error">{error}</p>}
      {pets && pets.length === 0 && <p className="empty">No pets yet.</p>}
      <div className="grid">
        {pets?.map((p) => (
          <a key={p.id} className="cell cap" href={`#/pets/${p.id}`}>
            <span className="th"><Thumb c={p.cover} /></span>
            <span className="meta"><span>{p.name}</span><span className="dl">{[p.species, `${p.photo_count} photo${p.photo_count === 1 ? "" : "s"}`].filter(Boolean).join(" · ")}</span></span>
          </a>
        ))}
      </div>
      {adding ? (
        <form className="card" onSubmit={add}>
          <h3>Add a pet</h3>
          <label>Name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required maxLength={100} autoFocus /></label>
          <label>Kind of animal<input value={f.species} onChange={(e) => setF({ ...f, species: e.target.value })} maxLength={40} list="species" placeholder="dog, cat…" /></label>
          <datalist id="species"><option value="dog" /><option value="cat" /></datalist>
          <label>Born (year)<input inputMode="numeric" value={f.born} onChange={(e) => setF({ ...f, born: e.target.value })} /></label>
          <div className="row">
            <button className="big primary" disabled={!f.name.trim()}>Add</button>
            <button type="button" className="big" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <button className="big primary" onClick={() => setAdding(true)}>Add a pet</button>
      )}
    </main>
  );
}

/** #/pets/:id: edit a pet and see its photos. */
export function PetPage({ id }: { id: string }) {
  const [d, setD] = useState<{ pet: Pet; photos: Cover[] } | null>(null);
  const [f, setF] = useState({ name: "", species: "", birth: "", death: "", notes: "" });
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const load = useCallback(async () => {
    try {
      const r = await api<{ pet: Pet; photos: Cover[] }>("GET", `/api/pets/${id}`);
      setD(r);
      const p = r.pet;
      setF({ name: p.name, species: p.species ?? "", birth: p.birth_year?.toString() ?? "", death: p.death_year?.toString() ?? "", notes: p.notes ?? "" });
    } catch (e) { setError(`Could not load this pet (${(e as Error).message})`); }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api("PATCH", `/api/pets/${id}`, { name: f.name.trim(), species: f.species.trim(), birth_year: yr(f.birth), death_year: yr(f.death), notes: f.notes.trim() });
      setMsg("Saved."); setError("");
    } catch (e2) { setError(`Could not save (${(e2 as Error).message})`); }
  }
  async function del() {
    if (!confirm(`Delete ${f.name}? The photos stay; only the pet and its tags go.`)) return;
    try { await api("DELETE", `/api/pets/${id}`); location.hash = "#/pets"; } catch (e) { setError(`Could not delete (${(e as Error).message})`); }
  }
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { setF({ ...f, [k]: e.target.value }); setMsg(""); };
  if (!d) return <main className="page">{error ? <p className="error">{error}</p> : <p className="empty">Loading…</p>}</main>;
  return (
    <main className="page">
      <p><a href="#/pets">← All pets</a></p>
      <h2>{d.pet.name}</h2>
      {error && <p className="error">{error}</p>}
      <section>
        <h3>Photos</h3>
        {d.photos.length === 0 ? <p className="quiet">Not tagged in any photo yet. Open a photo and add {d.pet.name} there.</p> : (
          <div className="grid">
            {d.photos.map((p) => (
              <a key={p.id} className="cell" href={`#/photo/${p.id}`} onClick={() => setPhotoList(d.photos.map((x) => x.id))}>
                <Blur on={p.sensitive}><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" /></Blur>
              </a>
            ))}
          </div>
        )}
      </section>
      <form className="card" onSubmit={save}>
        <h3>About {d.pet.name}</h3>
        <label>Name<input value={f.name} onChange={set("name")} required maxLength={100} /></label>
        <label>Kind of animal<input value={f.species} onChange={set("species")} maxLength={40} list="species" placeholder="dog, cat…" /></label>
        <datalist id="species"><option value="dog" /><option value="cat" /></datalist>
        <div className="row">
          <label>Born (year)<input inputMode="numeric" value={f.birth} onChange={set("birth")} /></label>
          <label>Died (year)<input inputMode="numeric" value={f.death} onChange={set("death")} /></label>
        </div>
        <label>Notes<textarea rows={3} maxLength={2000} value={f.notes} onChange={set("notes")} /></label>
        <div className="row">
          <button className="big primary" disabled={!f.name.trim()}>Save</button>
          <button type="button" className="big danger" onClick={del}>Delete this pet</button>
        </div>
        {msg && <p className="hint">{msg}</p>}
      </form>
    </main>
  );
}

/** On the photo page: which pets are in this photo, and a nudge when Claude's tags mention an animal. */
export function PhotoPets({ photoId }: { photoId: string }) {
  const [pets, setPets] = useState<Mini[]>([]);
  const [sug, setSug] = useState<{ animal: string; pets: Mini[] } | null>(null);
  const [all, setAll] = useState<Pet[]>([]);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    try {
      const r = await api<{ pets: Mini[]; suggestion: { animal: string; pets: Mini[] } | null }>("GET", `/api/photos/${photoId}/pets`);
      setPets(r.pets); setSug(r.suggestion);
    } catch (e) { setErr(`Could not load pets (${(e as Error).message})`); }
  }, [photoId]);
  useEffect(() => { load(); }, [load]);
  async function run(fn: () => Promise<unknown>) {
    try { await fn(); setErr(""); setOpen(false); await load(); } catch (e) { setErr(`That did not work (${(e as Error).message})`); }
  }
  const tag = (pid: string) => run(() => api("PUT", `/api/photos/${photoId}/pets/${pid}`));
  const untag = (pid: string) => run(() => api("DELETE", `/api/photos/${photoId}/pets/${pid}`));
  async function openPicker() {
    setOpen(true);
    try { setAll((await api<{ pets: Pet[] }>("GET", "/api/pets")).pets); } catch { /* picker still offers New pet */ }
  }
  async function newPet(animal?: string) {
    const name = prompt("Pet's name?")?.trim();
    if (!name) return;
    await run(async () => {
      const body: PetBody = { name };
      const sp = animal ?? prompt("Kind of animal? (dog, cat…)")?.trim();
      if (sp) body.species = sp;
      const p = await api<Pet>("POST", "/api/pets", body);
      await api("PUT", `/api/photos/${photoId}/pets/${p.id}`);
    });
  }
  const free = all.filter((p) => !pets.some((t) => t.id === p.id));
  return (
    <div className="petsbox">
      <div className="chips" aria-label="Pets in this photo">
        {pets.map((p) => (
          <span key={p.id} className="chip-pair">
            <button className="chip" onClick={() => { location.hash = `#/pets/${p.id}`; }}>🐾 {p.name}</button>
            <button className="chip" onClick={() => untag(p.id)} aria-label={`Remove ${p.name} from this photo`}>×</button>
          </span>
        ))}
        {!open && <button className="chip" onClick={openPicker}>+ Add a pet</button>}
      </div>
      {open && (
        <div className="card">
          <div className="chips">
            {free.map((p) => <button key={p.id} className="chip" onClick={() => tag(p.id)}>{p.name}</button>)}
            <button className="chip" onClick={() => newPet()}>New pet…</button>
            <button className="chip" onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </div>
      )}
      {sug && !pets.length && (
        <div className="card">
          <p>Recollect sees {/^[aeiou]/i.test(sug.animal) ? "an" : "a"} {sug.animal}. Is it one of yours?</p>
          <div className="chips">
            {sug.pets.map((p) => <button key={p.id} className="chip" onClick={() => tag(p.id)}>{p.name}</button>)}
            <button className="chip" onClick={() => newPet(sug.animal)}>Add a new pet</button>
            <button className="chip" onClick={() => run(() => api("POST", `/api/photos/${photoId}/pets/dismiss`))}>Not a pet</button>
          </div>
        </div>
      )}
      {err && <p className="error">{err}</p>}
    </div>
  );
}
