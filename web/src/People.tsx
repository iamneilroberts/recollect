import { useCallback, useEffect, useState } from "react";
import { ageLabel, api, basisText, displayNames, setPhotoList, useMe, yearLabel, type FaceTile, type PersonRecord, type PersonRow } from "./api";
import { FaceCrop } from "./Faces";
import { RecordTabs } from "./Records";
import { RememberBox } from "./Remember";
import { PersonSharing } from "./Sharing";
import { SlideshowButton } from "./Slideshow";
import { Family, type FamilyData } from "./Family";
import { Badges, tz, type Badge } from "./Kudos";
import { Capped } from "./Capped";
import { NameFacesLink, PeopleViews } from "./PeopleViews";

export function People() {
  const [rows, setRows] = useState<PersonRow[] | null>(null);
  const [error, setError] = useState("");
  const [toName, setToName] = useState({ to_name: 0, groups: 0 });
  const admin = useMe()?.role === "admin";
  useEffect(() => {
    api<PersonRow[]>("GET", "/api/people").then(setRows).catch((e) => setError(`Could not load people (${e.message})`));
    api<{ to_name: number; groups: number }>("GET", "/api/face-groups/count").then(setToName).catch(() => {});
  }, []);
  const label = displayNames(rows ?? []);
  return (
    <main className="page">
      <RecordTabs cur="people" />
      <h2>People</h2>
      <PeopleViews cur="list" />
      <p className="hint">People appear here once you name a face in a photo.</p>
      {toName.to_name > 0 && <p><NameFacesLink n={toName.to_name} groups={toName.groups} /></p>}
      {admin && <a className="card autolink" href="#/family-tree/import">Import a family tree →</a>}
      {error && <p className="error">{error}</p>}
      {rows && rows.length === 0 && <p className="empty">No one yet. Open a photo and tap a face to add someone.</p>}
      <ul className="list people">
        {rows?.map((p) => (
          <li key={p.id}>
            <a href={`#/people/${p.id}`}>
              {p.cover ? <FaceCrop crop={p.cover} className="med" /> : <span className="facecrop med" />}
              <span>
                <strong>{label.get(p.id)}</strong>
                {p.relation_to_me && <span className="sub">{p.relation_to_me}</span>}
                <span className="sub">
                  {p.confirmed_count} photo{p.confirmed_count === 1 ? "" : "s"}
                  {p.suggested_count > 0 && ` · ${p.suggested_count} to check`}
                </span>
              </span>
            </a>
          </li>
        ))}
      </ul>
    </main>
  );
}

type Detail = Partial<PersonRecord> & { person?: PersonRecord; confirmed: FaceTile[]; suggested: FaceTile[] } & Parameters<typeof PersonSharing>[0]["p"];
const nn = (s: string) => (s.trim() === "" ? null : s.trim());
const yr = (s: string) => (s.trim() === "" ? null : Number(s));
const nicks = (p: PersonRecord) => (Array.isArray(p.nicknames) ? p.nicknames : p.nicknames ? (JSON.parse(p.nicknames) as string[]) : []);

export function Person({ id }: { id: string }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [f, setF] = useState({ display_name: "", full_name: "", nicknames: "", relation_to_me: "", birth_year: "", death_year: "", notes: "" });
  const [mine, setMine] = useState<string | null | undefined>(undefined); // account's person_id
  const admin = useMe()?.role === "admin";
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [selecting, setSelecting] = useState(false); // #14: the bulk bar shows only after "Select"
  const [editing, setEditing] = useState(false); // #14: About is read-only until "Edit"
  const [busy, setBusy] = useState(false);
  const [fromTree, setFromTree] = useState<string[]>([]);
  const [badges, setBadges] = useState<Badge[]>([]);
  const onFamily = useCallback((x: FamilyData) => setFromTree(x.gedcom_fields), []);

  const fill = (p: PersonRecord) => setF({
    display_name: p.display_name ?? "", full_name: p.full_name ?? "", nicknames: nicks(p).join(", "), relation_to_me: p.relation_to_me ?? "",
    birth_year: p.birth_year?.toString() ?? "", death_year: p.death_year?.toString() ?? "", notes: p.notes ?? "",
  });
  const load = useCallback(
    async (fillForm: boolean) => {
      try {
        const r = await api<Detail>("GET", `/api/people/${id}`);
        setD(r);
        if (fillForm) fill(r.person ?? (r as PersonRecord));
        setPicked((s) => new Set([...s].filter((x) => r.suggested.some((t) => t.face_id === x))));
        setError("");
      } catch (e) {
        setError(`Could not load this person (${(e as Error).message})`);
      }
    },
    [id],
  );
  useEffect(() => {
    load(true);
    api<{ person_id?: string | null }>("GET", "/api/users/me").then((m) => setMine(m.person_id ?? null)).catch(() => {}); // which person I am; the role comes from useMe
    api<{ badges: Badge[] }>("GET", `/api/people/${id}/badges?tz=${tz()}`).then((r) => setBadges(r.badges)).catch(() => {});
  }, [load, id]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api("PATCH", `/api/people/${id}`, {
        display_name: f.display_name.trim(), full_name: nn(f.full_name), relation_to_me: nn(f.relation_to_me), notes: nn(f.notes),
        nicknames: f.nicknames.split(",").map((s) => s.trim()).filter(Boolean), birth_year: yr(f.birth_year), death_year: yr(f.death_year),
      });
      setMsg("Saved.");
      setEditing(false);
      await load(false);
    } catch (e2) {
      setError(`Could not save (${(e2 as Error).message})`);
    }
  }
  async function setMe(on: boolean) {
    try {
      await api("PATCH", "/api/users/me", { person_id: on ? id : null });
      setMine(on ? id : null);
    } catch (e) {
      setError(`Could not change that (${(e as Error).message})`);
    }
  }
  async function bulk(action: "confirm" | "reject", one?: string) {
    const face_ids = one ? [one] : [...picked];
    setBusy(true);
    try {
      await api("POST", "/api/faces/bulk", { face_ids, action });
      if (one) setPicked((s) => { const n = new Set(s); n.delete(one); return n; }); // a tile's Yes/No keeps the rest of the selection
      else { setPicked(new Set()); setSelecting(false); }
      await load(false);
    } catch (e) {
      setError(`That did not work (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  if (!d) return <main className="page">{error ? <p className="error">{error}</p> : <p className="empty">Loading…</p>}</main>;
  const name = f.display_name || "this person";
  const birth = d.person?.birth_year ?? d.birth_year ?? null;
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { setF({ ...f, [k]: e.target.value }); setMsg(""); };
  const toggle = (fid: string) => { setSelecting(true); setPicked((s) => { const n = new Set(s); if (n.has(fid)) n.delete(fid); else n.add(fid); return n; }); };
  const all = d.suggested.map((t) => t.face_id);
  const rec = d.person ?? (d as PersonRecord);
  const fromFile = (k: string) => fromTree.includes(k) && <span className="sub"> · from family tree file</span>;
  const about = [
    rec.full_name && <li key="full">Full name: {rec.full_name}</li>,
    nicks(rec).length > 0 && <li key="nick">Also called {nicks(rec).join(", ")}</li>,
    rec.relation_to_me && <li key="rel">Who they are to you: {rec.relation_to_me}</li>,
    rec.birth_year != null && <li key="born">Born {rec.birth_year}{fromFile("birth_year")}</li>,
    rec.death_year != null && <li key="died">Died {rec.death_year}{fromFile("death_year")}</li>,
  ].filter(Boolean);

  return (
    <main className="page">
      <p><a href="#/people">← All people</a></p>
      <h2>{d.person?.display_name ?? d.display_name}</h2>
      {badges.length > 0 && <Badges list={badges} />}
      <FaceShot id={id} faces={d.confirmed} chosen={d.person?.cover_face_id ?? d.cover_face_id ?? null} onSaved={() => load(false)} />
      {error && <p className="error">{error}</p>}

      <section>
        <h3>Timeline</h3>
        {d.confirmed.length === 0 ? (
          <p className="quiet">No confirmed photos yet.</p>
        ) : (
          <>
            <p className="hint">Oldest to newest, so you can see {name} grow up.</p>
            <div className="tools">
              <a className="chip" href={`#/explore?person=${encodeURIComponent(id)}`}>See all photos of {name}, with filters →</a>
              <SlideshowButton source={{ person: id }} />
            </div>
            <div className="timeline">
              {d.confirmed.map((t) => (
                <a key={t.face_id} href={`#/photo/${t.photo_id}`} onClick={() => setPhotoList(d.confirmed.map((x) => x.photo_id))}>
                  <FaceCrop crop={t} className="big" />
                  <span className="sub">{yearLabel(t.year_lo, t.year_hi)}{ageLabel(t.year_lo, t.year_hi, birth) && ` · ${ageLabel(t.year_lo, t.year_hi, birth)}`}</span>
                </a>
              ))}
            </div>
          </>
        )}
      </section>

      {d.suggested.length > 0 && (
        <section>
          <h3>Is this {name}?</h3>
          {selecting ? (
            <div className="tools selecting">
              <span>{picked.size} selected</span>
              <button className="big" onClick={() => setPicked(new Set(all))}>Select all</button>
              <button className="big primary" disabled={!picked.size || busy} onClick={() => bulk("confirm")}>Confirm</button>
              <button className="big" disabled={!picked.size || busy} onClick={() => bulk("reject")}>Not {name}</button>
              <button className="big" onClick={() => { setSelecting(false); setPicked(new Set()); }}>Cancel</button>
            </div>
          ) : d.suggested.length > 1 && <div className="tools"><button className="big" onClick={() => setSelecting(true)}>Select</button></div>}
          <div className="suggest">
            {/* while selecting, every face shows, so Select all never picks one nobody saw */}
            <Capped limit={selecting ? Infinity : 6} btn="big" items={d.suggested.map((t) => (
              <div key={t.face_id} className={"tile" + (picked.has(t.face_id) ? " picked" : "")}>
                <button onClick={() => toggle(t.face_id)} aria-pressed={picked.has(t.face_id)} aria-label="Select face">
                  <FaceCrop crop={t} className="fill" />
                </button>
                <span className="sub">{basisText(t.match_basis)}</span>
                <span className="row yn">
                  <button className="big" disabled={busy} onClick={() => bulk("confirm", t.face_id)} aria-label={`Yes, this is ${name}`}>Yes</button>
                  <button className="big" disabled={busy} onClick={() => bulk("reject", t.face_id)} aria-label={`No, not ${name}`}>No</button>
                </span>
                <a href={`#/photo/${t.photo_id}`} onClick={() => setPhotoList(d.suggested.map((x) => x.photo_id))}>View photo</a>
              </div>
            ))} />
          </div>
        </section>
      )}

      <RememberBox target_type="person" target_id={id} name={name} onApplied={() => load(true)} />

      <Family id={id} name={name} self={{ id, display_name: d.person?.display_name ?? d.display_name ?? name, birth_year: birth, death_year: d.person?.death_year ?? d.death_year ?? null, source: null }} onLoaded={onFamily} />

      <PersonSharing id={id} name={name} p={d} admin={admin} onSaved={() => load(false)} />

      <section className="card">
        <h3>About {name}</h3>
        {/* linking an account to a person is admin-only: it decides who can approve sharing for them */}
        {(admin || mine === d.id || mine === id) && (
          mine === d.id || mine === id ? (
            <p>This is you.{admin && <> <button type="button" className="big" onClick={() => setMe(false)}>This isn't me</button></>}</p>
          ) : (
            <button type="button" className="big" onClick={() => setMe(true)} disabled={mine === undefined}>This is me</button>
          )
        )}
        {editing ? (
        <form onSubmit={save}>
        <label>Name<input value={f.display_name} onChange={set("display_name")} required maxLength={100} /></label>
        <label>Full name<input value={f.full_name} onChange={set("full_name")} maxLength={200} /></label>
        <label>Nicknames (separate with commas)<input value={f.nicknames} onChange={set("nicknames")} /></label>
        <label>Who they are to you<input value={f.relation_to_me} onChange={set("relation_to_me")} maxLength={100} placeholder="wife, son, Kat's mother…" /></label>
        <div className="row">
          <label>Born (year){fromTree.includes("birth_year") && <span className="sub"> · from family tree file</span>}<input inputMode="numeric" value={f.birth_year} onChange={set("birth_year")} /></label>
          <label>Died (year){fromTree.includes("death_year") && <span className="sub"> · from family tree file</span>}<input inputMode="numeric" value={f.death_year} onChange={set("death_year")} /></label>
        </div>
        <label>Notes<textarea rows={3} value={f.notes} onChange={set("notes")} maxLength={2000} /></label>
        <div className="row">
          <button className="big primary" disabled={!f.display_name.trim()}>Save</button>
          <button type="button" className="big" onClick={() => { fill(rec); setEditing(false); setMsg(""); }}>Cancel</button>
        </div>
        </form>
        ) : (
          <>
            {about.length > 0 ? <ul>{about}</ul> : !rec.notes && <p className="quiet">Nothing added yet.</p>}
            {rec.notes && <p style={{ whiteSpace: "pre-wrap" }}>{rec.notes}</p>}
            <button className="big" onClick={() => { fill(rec); setEditing(true); setMsg(""); }}>Edit</button>
          </>
        )}
        {msg && <p className="hint">{msg}</p>}
      </section>
    </main>
  );
}

/** The face shown for this person on People, the Faces wall and Connections: chosen here, or picked automatically (the largest face). */
function FaceShot({ id, faces, chosen, onSaved }: { id: string; faces: FaceTile[]; chosen: string | null; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    addEventListener("keydown", esc);
    return () => removeEventListener("keydown", esc);
  }, [open]);
  if (!faces.length) return null;
  const size = (t: FaceTile) => (t.w * t.h >= 1 ? -1 : t.w * t.h);
  const cur = faces.find((t) => t.face_id === chosen) ?? faces.reduce((a, b) => (size(b) > size(a) ? b : a));
  const byHand = cur.face_id === chosen;
  const pick = async (face_id: string | null) => {
    try { await api("PUT", `/api/people/${id}/cover`, { face_id }); setErr(""); setOpen(false); onSaved(); }
    catch (e) { setErr(`Could not save the face shot (${(e as Error).message})`); }
  };
  return (
    <div className="faceshot">
      <FaceCrop crop={cur} className="med" />
      <span className="sub">{byHand ? "Face shot (you chose it)" : "Face shot (picked automatically)"}</span>
      <button className="big" onClick={() => setOpen(true)}>Change</button>
      {open && (
        <div className="backdrop" onClick={() => setOpen(false)}>
          <div className="sheet" role="dialog" aria-label="Choose the face shot" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head">
              <div><strong>Choose the face shot</strong><p className="sub">Shown on People, the Faces wall and Connections.</p></div>
              <button className="close-x" onClick={() => setOpen(false)} aria-label="Close">×</button>
            </div>
            {err && <p className="error">{err}</p>}
            <div className="faceshots">
              {faces.map((t, i) => (
                <button key={t.face_id} aria-pressed={t.face_id === cur.face_id} aria-label={`Face ${i + 1} of ${faces.length}`} onClick={() => pick(t.face_id)}>
                  <FaceCrop crop={t} className="fill" />
                </button>
              ))}
            </div>
            {byHand && <button className="linkish" onClick={() => pick(null)}>Let the app choose again</button>}
          </div>
        </div>
      )}
    </div>
  );
}
