// Lane P: the Windows scan station app. Its keys live in Settings; the batch it sends into is chosen on a batch page.
import { useEffect, useState } from "react";
import { api, day, refreshMe } from "./api";
import { SyncedFolderGuide } from "./SyncedFolderGuide";

const SETUP_URL = "https://github.com/iamneilroberts/recollect/releases";

type Target = { batch_id: string | null; title: string | null; keys: number };
type Key = { id: string; label: string; created_at: number; last_used_at: number | null };

/** Settings: make and turn off scan station keys, and say where scans go now. */
export function StationKeys() {
  const [keys, setKeys] = useState<Key[]>([]);
  const [target, setTarget] = useState<Target | null>(null);
  const [label, setLabel] = useState("");
  const [made, setMade] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = () =>
    Promise.all([api<{ keys: Key[] }>("GET", "/api/station-keys"), api<Target>("GET", "/api/scan-target")])
      .then(([k, t]) => { setKeys(k.keys); setTarget(t); })
      .catch((e) => setError(`Could not load your scan station keys (${e.message})`));
  useEffect(() => { load(); }, []);

  async function make() {
    setError("");
    try {
      const r = await api<{ key: string }>("POST", "/api/station-keys", { label: label.trim() });
      refreshMe();
      setMade(r.key);
      setLabel("");
      load();
    } catch (e) {
      setError(`Could not make a key (${(e as Error).message})`);
    }
  }
  async function off(id: string) {
    setError("");
    try {
      await api("DELETE", `/api/station-keys/${id}`);
      load();
    } catch (e) {
      setError(`Could not turn that key off (${(e as Error).message})`);
    }
  }

  return (
    <section className="card">
      <h3>Scan station (Windows)</h3>
      <p className="sub">
        The Recollect Scan app sends each scan saved on a Windows computer to the batch you pick. <a href={SETUP_URL} target="_blank" rel="noreferrer">Get the installer</a>.
      </p>
      {target && (
        <p>
          {target.batch_id ? <>Scans go into <a href={`#/batches/${target.batch_id}?tab=scan`}>{target.title}</a>.</> : <>No batch picked yet. Open a batch and turn on <strong>Scan into this batch</strong>.</>}
        </p>
      )}
      {error && <p className="error">{error}</p>}
      {made && (
        <div className="note">
          <p>Paste this key into the installer now. It won't be shown again.</p>
          <input readOnly value={made} onFocus={(e) => e.target.select()} aria-label="Scan station key" />
          <div className="row">
            <button className="big" onClick={() => navigator.clipboard?.writeText(made)}>Copy</button>
            <button className="big" onClick={() => setMade(null)}>Done</button>
          </div>
        </div>
      )}
      <div className="row">
        <label>
          Which computer is it for?
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="My laptop" />
        </label>
        <button className="big primary" disabled={!label.trim()} onClick={make}>Make a scan station key</button>
      </div>
      {keys.length > 0 && (
        <ul className="uplist">
          {keys.map((k) => (
            <li key={k.id}>
              <span className="upname">{k.label}</span>
              <span className="sub">{k.last_used_at ? `last used ${day(k.last_used_at)}` : "not used yet"}</span>{" "}
              <button className="linkish" onClick={() => off(k.id)}>Turn off</button>
            </li>
          ))}
        </ul>
      )}
      <SyncedFolderGuide />
    </section>
  );
}

/** Batch page: "Scan into this batch" for members with a scan station key. One batch per member. */
export function ScanIntoToggle({ batchId }: { batchId: string }) {
  const [t, setT] = useState<Target | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { api<Target>("GET", "/api/scan-target").then(setT).catch(() => {}); }, [batchId]);
  if (!t || t.keys === 0) return null;

  const on = t.batch_id === batchId;
  async function set(v: boolean) {
    setError("");
    try {
      setT({ ...(await api<Target>("PUT", "/api/scan-target", { batch_id: v ? batchId : null })), keys: t!.keys });
    } catch (e) {
      setError(`Could not save that (${(e as Error).message})`);
    }
  }
  return (
    <section className="card">
      <label>
        <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} /> <strong>Scan into this batch</strong>
      </label>
      <p className="sub">
        {on ? "Scans from your Windows scan station come here." : t.batch_id ? `Your scan station sends to “${t.title}” now.` : "Your scan station has no batch to send to yet."}
      </p>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
