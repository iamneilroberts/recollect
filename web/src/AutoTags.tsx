import { useCallback, useEffect, useState } from "react";
import { api, basisText, setPhotoList, type Crop } from "./api";
import { FaceCrop } from "./Faces";

type Tile = Crop & { face_id: string; match_score: number; match_basis: unknown };
type Group = { id: string; display_name: string; relation_to_me: string | null; faces: Tile[] };
type Data = { threshold: number | null; min_samples: number; min_margin: number; scores: number[]; people: Group[] };

/** Auto-tags: the level (admin), and every auto-tag grouped by person to confirm or reject. */
export function AutoTags() {
  const [d, setD] = useState<Data | null>(null);
  const [admin, setAdmin] = useState(false);
  const [on, setOn] = useState(false);
  const [level, setLevel] = useState(0.6);
  const [wrong, setWrong] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<Data>("GET", "/api/auto");
      setD(r);
      setOn(r.threshold !== null);
      setLevel(r.threshold ?? 0.6);
      setError("");
    } catch (e) {
      setError(`Could not load auto-tags (${(e as Error).message})`);
    }
  }, []);
  useEffect(() => {
    load();
    api<{ role: string }>("GET", "/api/me").then((m) => setAdmin(m.role === "admin")).catch(() => {});
  }, [load]);

  async function saveLevel() {
    setBusy(true);
    try {
      await api("PUT", "/api/auto/level", { threshold: on ? level : null });
      await load();
    } catch (e) {
      setError(`Could not change the level (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  async function finish(g: Group) {
    const no = g.faces.filter((f) => wrong.has(f.face_id)).map((f) => f.face_id);
    const yes = g.faces.filter((f) => !wrong.has(f.face_id)).map((f) => f.face_id);
    setBusy(true);
    try {
      if (no.length) await api("POST", "/api/faces/bulk", { action: "reject", face_ids: no });
      if (yes.length) await api("POST", "/api/faces/bulk", { action: "confirm", face_ids: yes });
      setWrong(new Set());
      await load();
    } catch (e) {
      setError(`That did not work (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  const toggle = (id: string) => setWrong((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  if (!d) return <main className="page">{error ? <p className="error">{error}</p> : <p className="empty">Loading…</p>}</main>;
  const would = d.scores.filter((s) => s >= level).length;
  const changed = on !== (d.threshold !== null) || (on && level !== d.threshold);
  const total = d.people.reduce((n, g) => n + g.faces.length, 0);

  return (
    <main className="page">
      <p className="topline"><a href="#/review">← Review</a></p>
      <h2>Auto-tags</h2>
      {error && <p className="error">{error}</p>}

      <section className="card">
        <h3>Auto-tag level</h3>
        <p className="sub">
          Faces the app is sure about get tagged for you to check here. Only people with {d.min_samples} or more named faces, and only
          when the match clearly beats everyone else. Auto-tags don't count as named until you confirm them.
        </p>
        <label className="check">
          <input type="checkbox" checked={on} disabled={!admin} onChange={(e) => setOn(e.target.checked)} /> Auto-tag faces I haven't named
        </label>
        {on && (
          <>
            <input type="range" min={0.4} max={0.8} step={0.01} value={level} disabled={!admin}
              onChange={(e) => setLevel(Number(e.target.value))} aria-label="Auto-tag level" />
            <div className="row spread"><span className="sub">More tags</span><span className="sub">Fewer, surer</span></div>
            <p><strong>{would}</strong> face{would === 1 ? "" : "s"} would be auto-tagged at this level ({level.toFixed(2)}).</p>
          </>
        )}
        {admin && changed && <button className="big primary" disabled={busy} onClick={saveLevel}>Save level</button>}
        {!admin && <p className="sub">Only an admin can change the level.</p>}
      </section>

      {total === 0 && <p className="empty">No auto-tags to check.</p>}
      {d.people.map((g) => {
        const no = g.faces.filter((f) => wrong.has(f.face_id)).length;
        const yes = g.faces.length - no;
        return (
          <section key={g.id}>
            <h3>{g.display_name}{g.relation_to_me ? ` (${g.relation_to_me})` : ""} · {g.faces.length}</h3>
            <p className="sub">Tap any that aren't {g.display_name}, then confirm the rest.</p>
            <div className="suggest">
              {g.faces.map((t) => (
                <div key={t.face_id} className={"tile" + (wrong.has(t.face_id) ? " wrong" : "")}>
                  <button onClick={() => toggle(t.face_id)} aria-pressed={wrong.has(t.face_id)} aria-label={`Not ${g.display_name}`}>
                    <FaceCrop crop={t} className="fill" />
                  </button>
                  <span className="sub">{wrong.has(t.face_id) ? `Not ${g.display_name}` : basisText(t.match_basis)}</span>
                  <a href={`#/photo/${t.photo_id}`} onClick={() => setPhotoList(g.faces.map((x) => x.photo_id))}>View photo</a>
                </div>
              ))}
            </div>
            <button className="big primary" disabled={busy} onClick={() => finish(g)}>
              {yes ? `Confirm ${yes} as ${g.display_name}` : ""}{yes && no ? ", " : ""}{no ? `${yes ? "r" : "R"}eject ${no}` : ""}
            </button>
          </section>
        );
      })}
    </main>
  );
}
