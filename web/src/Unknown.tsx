import { useCallback, useEffect, useState } from "react";
import { api, displayNames, plural, setPhotoList, type Crop, type PersonRow } from "./api";
import { FaceCrop } from "./Faces";

type Tile = Crop & { face_id: string };
type Group = { id: string; size: number; faces: Tile[] };
export type GroupTotals = { groups: number; grouped_faces: number; to_name: number };

/** Unknown faces that look like one person, biggest groups first: one name for the whole group. */
export function UnknownFaces() {
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [totals, setTotals] = useState<GroupTotals | null>(null);
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<{ groups: Group[]; totals: GroupTotals }>("GET", "/api/face-groups");
      setGroups(r.groups);
      setTotals(r.totals);
      setError("");
    } catch (e) {
      setError(`Could not load the faces (${(e as Error).message})`);
    }
    api<PersonRow[]>("GET", "/api/people")
      .then((r) => setPeople([...r].sort((a, b) => b.confirmed_count - a.confirmed_count || a.display_name.localeCompare(b.display_name))))
      .catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);

  return (
    <main className="page">
      <p className="topline"><a href="#/review">← Review</a></p>
      <h2>Unknown faces</h2>
      <p className="hint">Faces nobody has named yet that look like the same person. Tap any face that doesn't belong, then say who the rest are.</p>
      {error && <p className="error">{error}</p>}
      {note && <p className="note">{note}</p>}
      {totals && totals.groups > 0 && <p className="sub">{plural(totals.groups, "group")} of look-alikes · {plural(totals.grouped_faces, "face")} in them</p>}
      {groups && groups.length === 0 && (
        <p className="empty">No groups right now. New ones appear after new photos are checked for faces. Faces that show up only once are in <a href="#/review">Review</a>.</p>
      )}
      {groups?.map((g) => <GroupCard key={g.id + ":" + g.faces.map((f) => f.face_id).join(",")} g={g} people={people} onNamed={async (msg) => { setNote(msg); await load(); }} />)}
    </main>
  );
}

function GroupCard({ g, people, onNamed }: { g: Group; people: PersonRow[]; onNamed: (msg: string) => Promise<void> }) {
  const [out, setOut] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const [chosen, setPick] = useState<PersonRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const toggle = (id: string) => setOut((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const typed = q.trim();
  const matches = typed ? people.filter((p) => (p.display_name + " " + (p.relation_to_me ?? "")).toLowerCase().includes(typed.toLowerCase())).slice(0, 6) : [];
  // a typed name that is exactly someone already added means them, not a second person with the same name
  const same = typed ? people.filter((p) => p.display_name.toLowerCase() === typed.toLowerCase()) : [];
  const pick = chosen ?? (same.length === 1 ? same[0] : null); // two people with this name: tap the one you mean (#8)
  const label = displayNames(people);
  const yes = g.faces.filter((f) => !out.has(f.face_id)).map((f) => f.face_id);
  const name = (pick && label.get(pick.id)) ?? typed;

  async function save() {
    setBusy(true);
    setError("");
    try {
      const target = pick ? { person_id: pick.id } : { person: { display_name: typed } };
      const r = await api<{ named: number; skipped: number }>("POST", "/api/face-groups/name", { face_ids: yes, not_ids: g.faces.filter((f) => out.has(f.face_id)).map((f) => f.face_id), ...target });
      setOut(new Set()); setQ(""); setPick(null); setBusy(false);
      await onNamed(`Named ${plural(r.named, "face")} as ${name}.` + (r.skipped ? ` ${plural(r.skipped, "face")} left as they were (already named, or someone said they aren't ${name}).` : ""));
    } catch (e) {
      setError(`That did not work (${(e as Error).message})`);
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h3>Same person? · {plural(g.size, "face")}</h3>
      <div className="suggest">
        {g.faces.map((t) => (
          <div key={t.face_id} className={"tile" + (out.has(t.face_id) ? " wrong" : "")}>
            <button onClick={() => toggle(t.face_id)} aria-pressed={out.has(t.face_id)} aria-label="Not this person">
              <FaceCrop crop={t} className="fill" />
            </button>
            {out.has(t.face_id) && <span className="sub">Not this person</span>}
            <a href={`#/photo/${t.photo_id}`} onClick={() => setPhotoList(g.faces.map((x) => x.photo_id))}>View photo</a>
          </div>
        ))}
      </div>
      {g.faces.length < g.size && <p className="sub">Showing {g.faces.length} of {g.size}. The rest stay here for next time.</p>}
      <label>Who is this?
        <input value={q} onChange={(e) => { setQ(e.target.value); setPick(null); }} placeholder="Type a name" maxLength={100} />
      </label>
      {matches.length > 0 && (
        <div className="chips">
          {matches.map((p) => (
            <button key={p.id} type="button" className={"chip" + (pick?.id === p.id ? " on" : "")} onClick={() => { setPick(p); setQ(p.display_name); }}>
              {label.get(p.id)}{label.get(p.id) === p.display_name && p.relation_to_me ? ` (${p.relation_to_me})` : ""}
            </button>
          ))}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {typed && (
        <button className="big primary" disabled={busy || !yes.length || (!pick && same.length > 1)} onClick={save}>
          {!yes.length ? "Every face is marked as not this person" : !pick && same.length > 1 ? `Tap the ${typed} you mean` : pick ? (yes.length === 1 ? `This one is ${name}` : `These ${yes.length} are ${name}`) : `Add ${name} as a new person (${plural(yes.length, "face")})`}
        </button>
      )}
    </section>
  );
}
