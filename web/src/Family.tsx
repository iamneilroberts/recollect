import { useCallback, useEffect, useState } from "react";
import { api } from "./api";

export type Rel = { id: string; display_name: string; birth_year: number | null; death_year: number | null; source: "user" | "gedcom" | null };
type Relation = "parent" | "child" | "spouse";
type Who = { id: string; display_name: string };
/** What "Who are they to you?" says: `anchor` is the person marked "self"; `suggest[].relation` is what `other` is to this person. */
type Said = { anchor: Who | null; said: { relation: string } | { others: (Who & { relation: string })[] } | null; suggest: { relation: Relation; other: Who; because: string }[] };
export type FamilyData = { parents: Rel[]; spouses: Rel[]; children: Rel[]; siblings: Rel[]; grandparents: Rel[]; grandchildren: Rel[]; gedcom_fields: string[] } & Said;
type Pick = { id: string; display_name: string; birth_year: number | null };

const to = (p: Who) => <a href={`#/people/${p.id}`}>{p.display_name}</a>;
const span = (r: { birth_year: number | null; death_year: number | null }) => (r.birth_year || r.death_year ? ` (${r.birth_year ?? "?"}–${r.death_year ?? ""})` : "");

function Chips({ title, rows, onRemove }: { title: string; rows: Rel[]; onRemove?: (r: Rel) => void }) {
  if (!rows.length) return null;
  return (
    <div className="rel-row">
      <p className="sub">{title}</p>
      <div className="chips">
        {rows.map((r) => (
          <span key={r.id} className="chip-pair">
            <button className="chip" onClick={() => { location.hash = `#/people/${r.id}`; }}>
              {r.display_name}{span(r)}{r.source === "gedcom" && <span className="sub"> · from family tree</span>}
            </button>
            {onRemove && r.source && <button className="chip" onClick={() => onRemove(r)} aria-label={`Remove ${r.display_name}`}>×</button>}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Family section of the Person page. `onLoaded` hands the parent the data (for "from family tree" marks). */
export function Family({ id, name, self, onLoaded }: { id: string; name: string; self: Rel; onLoaded?: (f: FamilyData) => void }) {
  const [d, setD] = useState<FamilyData | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [rel, setRel] = useState<Relation>("parent");
  const [others, setOthers] = useState<Pick[]>([]);
  const [pick, setPick] = useState("");
  const set = useCallback((f: FamilyData) => { setD(f); onLoaded?.(f); }, [onLoaded]);
  useEffect(() => {
    api<FamilyData>("GET", `/api/people/${id}/family`).then(set).catch((e) => setError(`Could not load the family (${e.message})`));
  }, [id, set]);

  async function openAdd() {
    setAdding(true);
    try { setOthers((await api<Pick[]>("GET", "/api/people")).filter((p) => p.id !== id)); } catch { /* empty picker */ }
  }
  async function add() {
    try { set(await api<FamilyData>("POST", `/api/people/${id}/family`, { relation: rel, person_id: pick })); setAdding(false); setPick(""); setError(""); }
    catch (e) { setError(`Could not add that (${(e as Error).message})`); }
  }
  async function remove(relation: Relation, r: Rel) {
    if (!confirm(`Remove ${r.display_name} from ${name}'s family? Neither person is deleted.`)) return;
    try { set(await api<FamilyData>("DELETE", `/api/people/${id}/family/${relation}/${r.id}`)); } catch (e) { setError(`Could not remove that (${(e as Error).message})`); }
  }
  async function link(xs: FamilyData["suggest"]) {
    try { for (const x of xs) set(await api<FamilyData>("POST", `/api/people/${id}/family`, { relation: x.relation, person_id: x.other.id })); setError(""); }
    catch (e) { setError(`Could not link that (${(e as Error).message})`); }
  }
  if (!d) return error ? <p className="error">{error}</p> : null;
  const none = !d.parents.length && !d.spouses.length && !d.children.length && !d.siblings.length && !d.grandparents.length && !d.grandchildren.length && !d.said && !d.suggest.length;
  const groups = new Map<string, (Who & { relation: string })[]>();
  if (d.said && "others" in d.said) for (const o of d.said.others) groups.set(o.relation.toLowerCase(), [...(groups.get(o.relation.toLowerCase()) ?? []), o]);
  const isAnchor = d.anchor?.id === id;
  return (
    <section className="card">
      <h3>Family</h3>
      {error && <p className="error">{error}</p>}
      {none && <p className="quiet">No family linked yet.</p>}
      {d.anchor && d.said && "relation" in d.said && <p>To {to(d.anchor)}: {d.said.relation}</p>}
      {groups.size > 0 && (
        <div className="rel-row">
          <p className="sub">Family you've described</p>
          {[...groups.values()].map((xs) => (
            <p key={xs[0].relation.toLowerCase()} className="said">
              <strong>{xs[0].relation[0].toUpperCase() + xs[0].relation.slice(1)}</strong>: {xs.map((x, i) => <span key={x.id}>{i > 0 && ", "}{to(x)}</span>)}
            </p>
          ))}
        </div>
      )}
      {d.anchor && d.suggest.length > 0 && (
        <div className="fam-suggest">
          <p className="sub">Link as family?</p>
          {d.suggest.map((x) => (
            <div key={x.other.id + x.relation} className="row spread">
              <span>{isAnchor ? `${x.other.display_name} is ${name}'s ${x.because}` : `${name} is ${x.other.display_name}'s ${x.because}`}</span>
              <button className="chip" onClick={() => link([x])}>Link</button>
            </div>
          ))}
          {d.suggest.length > 1 && <button className="big" onClick={() => link(d.suggest)}>Link all {d.suggest.length}</button>}
        </div>
      )}
      <Chips title="Grandparents" rows={d.grandparents} />
      <Chips title="Parents" rows={d.parents} onRemove={(r) => remove("parent", r)} />
      <Chips title={`${name} and spouse`} rows={d.spouses.length ? [self, ...d.spouses].map((r, i) => (i === 0 ? { ...r, source: null } : r)) : []} onRemove={(r) => remove("spouse", r)} />
      <Chips title="Brothers and sisters" rows={d.siblings} />
      <Chips title="Children" rows={d.children} onRemove={(r) => remove("child", r)} />
      <Chips title="Grandchildren" rows={d.grandchildren} />
      {adding ? (
        <div className="row">
          <label>Add a
            <select value={rel} onChange={(e) => setRel(e.target.value as Relation)}>
              <option value="parent">parent</option><option value="child">child</option><option value="spouse">spouse</option>
            </select>
          </label>
          <label>Who
            <select value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="">Choose a person…</option>
              {others.map((p) => <option key={p.id} value={p.id}>{p.display_name}{p.birth_year ? ` (${p.birth_year})` : ""}</option>)}
            </select>
          </label>
          <button className="big primary" disabled={!pick} onClick={add}>Add</button>
          <button className="big" onClick={() => setAdding(false)}>Cancel</button>
        </div>
      ) : (
        <div className="row">
          <button className="big" onClick={openAdd}>Add a relative</button>
          <a href="#/family-tree/import">Import a family tree</a>
        </div>
      )}
    </section>
  );
}

type Match = { person_id: string; display_name: string; full_name: string | null; birth_year: number | null; death_year: number | null; reasons: string[] };
type Indiv = { xref: string; name: string; sex: "M" | "F" | null; birth_year: number | null; death_year: number | null; matches: Match[] };
type Preview = { individuals: Indiv[]; families: number; warnings: string[] };
type Choice = "new" | "skip" | { person_id: string };

type GedText = { text: string; encoding?: "ansel" };

/**
 * A .ged file as text, by the character set its header names. ANSEL (older genealogy programs) is sent byte for byte
 * (one char per byte) and decoded by the Worker; ANSI as Windows-1252; UTF-16 by its byte-order mark; else UTF-8.
 */
async function readGedcom(file: File): Promise<GedText> {
  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder("utf-16le").decode(buf) };
  if (buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder("utf-16be").decode(buf) };
  const head = String.fromCharCode(...buf.subarray(0, 4000));
  const set = /\n\s*1\s+CHAR\s+(\S+)/i.exec(head)?.[1]?.toUpperCase();
  if (set === "ANSEL") {
    let text = "";
    for (let i = 0; i < buf.length; i += 8192) text += String.fromCharCode(...buf.subarray(i, i + 8192));
    return { text, encoding: "ansel" };
  }
  return { text: new TextDecoder(set === "ANSI" ? "windows-1252" : "utf-8").decode(buf) };
}

/** #/family-tree/import: read a .ged file, check each person against who is already here, then import. */
export function GedcomImport() {
  const [text, setText] = useState<GedText>({ text: "" });
  const [pv, setPv] = useState<Preview | null>(null);
  const [ch, setCh] = useState<Record<string, Choice>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ created: number; linked: number; relationships: number; skipped: number } | null>(null);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true); setError(""); setPv(null);
    try {
      if (file.size > 5_000_000) throw new Error("that file is too big (5 MB at most)");
      const t = await readGedcom(file);
      const r = await api<Preview>("POST", "/api/gedcom/preview", t);
      setText(t); setPv(r);
      setCh(Object.fromEntries(r.individuals.map((i) => [i.xref, i.matches.length ? "skip" : "new"])));
    } catch (e2) { setError(`Could not read that file (${(e2 as Error).message})`); }
    finally { setBusy(false); }
  }
  async function run() {
    setBusy(true);
    try { setDone(await api("POST", "/api/gedcom/import", { ...text, choices: ch })); setError(""); }
    catch (e) { setError(`The import did not work (${(e as Error).message})`); }
    finally { setBusy(false); }
  }
  const same = (a: Choice | undefined, b: Choice) => JSON.stringify(a) === JSON.stringify(b);
  const bulk = (v: (i: Indiv) => Choice) => setCh(Object.fromEntries(pv!.individuals.map((i) => [i.xref, v(i)])));
  const undecided = pv?.individuals.filter((i) => i.matches.length && ch[i.xref] === "skip").length ?? 0;
  const adding = pv?.individuals.filter((i) => ch[i.xref] === "new").length ?? 0;

  if (done)
    return (
      <main className="page">
        <h2>Family tree imported</h2>
        <p>{done.created} new, {done.linked} matched to people already here, {done.relationships} family links added, {done.skipped} skipped.</p>
        <a className="big primary" href="#/people">Back to People</a>
      </main>
    );
  return (
    <main className="page">
      <p><a href="#/people">← People</a></p>
      <h2>Import a family tree</h2>
      <p className="hint">Choose a .ged file (from Ancestry, FamilySearch, MyHeritage and others). Nothing is saved until you press Import. Years only fill empty spaces; nothing you typed is changed.</p>
      <input type="file" accept=".ged,.gedcom,text/plain" onChange={onFile} disabled={busy} aria-label="Family tree file" />
      {busy && !pv && <p className="empty">Reading…</p>}
      {error && <p className="error">{error}</p>}
      {pv && (
        <>
          <p className="sub">{pv.individuals.length} people and {pv.families} families in the file.</p>
          {pv.warnings.length > 0 && <p className="sub">{pv.warnings.slice(0, 3).join(" ")}</p>}
          <div className="row">
            <button className="big" onClick={() => bulk((i) => (i.matches.length ? "skip" : "new"))}>Add all new</button>
            <button className="big" onClick={() => bulk(() => "skip")}>Skip all</button>
          </div>
          <ul className="list">
            {pv.individuals.map((i) => {
              const c = ch[i.xref];
              return (
                <li key={i.xref} className="card">
                  <strong>{i.name || "No name"}</strong><span className="sub">{span(i)}</span>
                  {i.matches.length === 0 ? (
                    <label className="row"><input type="checkbox" checked={c === "new"} onChange={(e) => setCh({ ...ch, [i.xref]: e.target.checked ? "new" : "skip" })} /> New person</label>
                  ) : (
                    <>
                      {i.matches.map((m) => (
                        <div key={m.person_id} className="rel-row">
                          <p>Is this {m.display_name}{m.birth_year ? ` (born ${m.birth_year})` : ""}?</p>
                          <div className="row">
                            <button className={"chip" + (same(c, { person_id: m.person_id }) ? " on" : "")} onClick={() => setCh({ ...ch, [i.xref]: { person_id: m.person_id } })}>Same person</button>
                            <button className={"chip" + (c === "new" ? " on" : "")} onClick={() => setCh({ ...ch, [i.xref]: "new" })}>Different person</button>
                            <button className={"chip" + (c === "skip" ? " on" : "")} onClick={() => setCh({ ...ch, [i.xref]: "skip" })}>Skip</button>
                          </div>
                        </div>
                      ))}
                      {c === "skip" && <p className="sub">Not chosen yet: this one will be skipped.</p>}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          {undecided > 0 && <p className="sub">{undecided} possible match{undecided === 1 ? "" : "es"} not answered yet; they will be skipped.</p>}
          <button className="big primary" disabled={busy} onClick={run}>{busy ? "Importing…" : "Import"}</button>
          <p className="sub">{adding} new people will be added.</p>
        </>
      )}
    </main>
  );
}
