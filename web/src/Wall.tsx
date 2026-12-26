import { useCallback, useEffect, useRef, useState } from "react";
import { api, plural, type Crop, type PersonRow } from "./api";
import { FaceCrop } from "./Faces";
import { forget, NamePicker } from "./Feed";
import { NameFacesLink, PeopleViews } from "./PeopleViews";
import { RecordTabs } from "./Records";
import type { GroupTotals } from "./Unknown";

type Group = { id: string; size: number; faces: (Crop & { face_id: string })[] };
type Tile = { key: string; n: number; crop: Crop; person?: PersonRow; group?: Group };
type Face = Group["faces"][number];

/** Biggest third large, next third medium, the rest small (a single unnamed face is always small and isn't ranked);
 *  then each size spread evenly through the wall (unnamed ones spread among themselves), so big faces and unnamed ones
 *  are scattered, not bunched at one end. */
function wallOrder(tiles: Tile[]) {
  const ranked = [...tiles].sort((a, b) => b.n - a.n);
  const sized = ranked.filter((t) => t.person || t.n > 1);
  const tier = new Map(ranked.map((t) => [t.key, 2]));
  sized.forEach((t, i) => tier.set(t.key, i < sized.length / 3 ? 0 : i < (sized.length * 2) / 3 ? 1 : 2));
  const lists = new Map<string, Tile[]>();
  for (const t of ranked) { const k = t.group ? "g" : `${tier.get(t.key)}`; lists.set(k, [...(lists.get(k) ?? []), t]); }
  return [...lists.values()].flatMap((l) => l.map((t, i) => ({ t, size: tier.get(t.key)!, at: (i + 0.5) / l.length })))
    .sort((a, b) => a.at - b.at || a.size - b.size);
}

/** Everyone named, as a wall of faces sized by how many photos they're in, with unknown look-alike groups mixed in to name. */
export function Wall() {
  const [people, setPeople] = useState<PersonRow[] | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [singles, setSingles] = useState<Face[]>([]);
  const [toName, setToName] = useState({ to_name: 0, groups: 0 });
  const [unnamed, setUnnamed] = useState(true);
  const [open, setOpen] = useState<Group | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const opener = useRef<HTMLElement | null>(null); // the tile that opened the sheet, to give focus back
  const close = () => { setOpen(null); opener.current?.focus(); };

  const load = useCallback(async () => {
    try {
      // preview: each group's first face, for its tile; the sheet loads the rest when it opens
      const [p, g, s] = await Promise.all([api<PersonRow[]>("GET", "/api/people"), api<{ groups: Group[]; totals: GroupTotals }>("GET", "/api/face-groups?preview=1"),
        api<{ faces: Face[] }>("GET", "/api/face-groups/singles")]);
      setPeople([...p].sort((a, b) => b.confirmed_count - a.confirmed_count || a.display_name.localeCompare(b.display_name)));
      setGroups(g.groups);
      setSingles(s.faces);
      setToName(g.totals);
      setError("");
    } catch (e) {
      setError(`Could not load the faces (${(e as Error).message})`);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const named = (people ?? []).filter((p) => p.cover && p.confirmed_count > 0);
  const tiles: Tile[] = [
    ...named.map((p) => ({ key: p.id, n: p.confirmed_count, crop: p.cover!, person: p })),
    ...(unnamed ? groups.map((g) => ({ key: "g" + g.id, n: g.size, crop: g.faces[0], group: g })) : []),
    ...(unnamed ? singles.map((f) => ({ key: "s" + f.face_id, n: 1, crop: f, group: { id: f.face_id, size: 1, faces: [f] } })) : []),
  ];

  return (
    <main className="page">
      <RecordTabs cur="people" />
      <h2>People</h2>
      <PeopleViews cur="wall" />
      {error && <p className="error">{error}</p>}
      {note && <p className="note">{note}</p>}
      <div className="row walltools">
        <span className="sub">{plural(named.length, "person", "people")}{toName.to_name > 0 && <> · <NameFacesLink n={toName.to_name} groups={toName.groups} /></>}</span>
        <label className="check"><input type="checkbox" checked={unnamed} onChange={(e) => setUnnamed(e.target.checked)} /> Show unnamed faces</label>
      </div>
      {people && tiles.length === 0 && <p className="empty">No faces yet. Open a photo and tap a face to name someone.</p>}
      <div className="wall">
        {wallOrder(tiles).map(({ t, size }) => {
          const cls = "wt " + ["l", "m", "s"][size];
          const label = t.person ? `${t.person.display_name}, ${plural(t.n, "photo")}` : t.n > 1 ? `Unnamed: ${plural(t.n, "face")} that look like the same person` : "Unnamed face";
          const inner = (
            <>
              <FaceCrop crop={t.crop} className="fill" />
              {t.person ? <span className="wn">{t.person.display_name}<span className="wc"> · {t.n}</span></span> : <span className="wq" aria-hidden="true">?</span>}
            </>
          );
          return t.person ? (
            <a key={t.key} className={cls} href={`#/people/${t.person.id}`} title={label} aria-label={label}>{inner}</a>
          ) : (
            <button key={t.key} className={cls + " unk"} onClick={(e) => { opener.current = e.currentTarget; setOpen(t.group!); }} title={label} aria-label={label}>{inner}</button>
          );
        })}
      </div>
      {open && <NameSheet g={open} people={people ?? []} onClose={close}
        onDone={async (msg, ok) => { close(); setNote(ok ? msg : ""); await load(); if (!ok) setError(msg); }} />}
    </main>
  );
}

/** Name an unknown look-alike group (or a single unknown face) from the wall: one answer for all its faces, the same call the Unknown faces page makes. */
function NameSheet({ g: tile, people, onClose, onDone }: { g: Group; people: PersonRow[]; onClose: () => void; onDone: (msg: string, ok: boolean) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [full, setFull] = useState<Group | null>(tile.size > 1 ? null : tile); // the wall has only a group's first face
  const g = full ?? tile;
  const draft = `wall|${g.id}`;
  useEffect(() => {
    if (tile.size > 1) api<{ groups: Group[] }>("GET", `/api/face-groups?group=${tile.id}`)
      .then((r) => (r.groups[0] ? setFull(r.groups[0]) : onDone("Someone just named these faces. The faces have been reloaded.", false)))
      .catch((e) => onDone(`Could not load these faces (${(e as Error).message}). The faces have been reloaded.`, false));
  }, [tile]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  async function save(target: object, name: string) {
    setBusy(true);
    try {
      const r = await api<{ named: number; skipped: number }>("POST", "/api/face-groups/name", { face_ids: g.faces.map((f) => f.face_id), ...target });
      forget(draft);
      await onDone(`Named ${plural(r.named, "face")} as ${name}.` + (r.skipped ? ` ${plural(r.skipped, "face")} left as they were (already named, or someone said they aren't ${name}).` : ""), true);
    } catch (e) {
      // the group may have changed under us (409 when none of its faces can be named now): close and reload the wall
      await onDone(`That did not work (${(e as Error).message}). The faces have been reloaded.`, false);
    }
  }
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-label="Who is this?" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <FaceCrop crop={g.faces[0]} className="med" />
          <div>
            <strong>Who is this?</strong>
            <p className="sub">{g.size > 1 ? `${plural(g.size, "face")} that look like the same person.` : "No one has named this face yet."}</p>
          </div>
          <button className="close-x" onClick={onClose} aria-label="Close">×</button>
        </div>
        {g.faces.length > 1 && <div className="wallgroup">{g.faces.slice(0, 12).map((f) => <FaceCrop key={f.face_id} crop={f} className="sm" />)}</div>}
        <div className="stack">
          <NamePicker draft={draft} people={people} count={full ? full.faces.length : tile.size} busy={busy || !full} focus onSave={save} />
          {g.size > 1 ? <a href="#/review/unknown">One of these isn't the same person? Check them one by one →</a>
            : <a href={`#/photo/${g.faces[0].photo_id}`}>See it in the photo →</a>}
        </div>
      </div>
    </div>
  );
}
