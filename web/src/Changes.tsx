import { useCallback, useEffect, useState } from "react";
import { api, setPhotoList, type Change } from "./api";
import { ChangeItem, groupChanges } from "./Details";

/** Review → Changes to check: values a re-check (or a visitor's comment on a shared album) wants to change, each waiting for Accept or Keep. */
export function Changes() {
  const [list, setList] = useState<Change[] | null>(null);
  const [batches, setBatches] = useState<{ id: string; title: string }[]>([]);
  const [batch, setBatch] = useState("");
  const [shared, setShared] = useState(() => location.hash.includes("from=shared"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams({ ...(batch ? { batch_id: batch } : {}), ...(shared ? { from: "shared" } : {}) }).toString();
      const r = await api<{ changes: Change[] }>("GET", `/api/changes${q ? `?${q}` : ""}`);
      setList(r.changes);
      setError("");
    } catch (e) {
      setError(`Could not load the changes (${(e as Error).message})`);
    }
  }, [batch, shared]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    api<{ batches: { id: string; title: string }[] }>("GET", "/api/batches").then((r) => setBatches(r.batches)).catch(() => {});
  }, []);

  const rows = groupChanges(list ?? []);
  async function acceptAll() {
    setBusy(true);
    try {
      await api("POST", "/api/changes", { assertion_ids: rows.flatMap((c) => c.ids), action: "accept" });
      await load();
    } catch (e) {
      setError(`Could not accept them (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page">
      <p><a href="#/review">← Review</a></p>
      <h2>Changes to check</h2>
      <p className="hint">A re-check, or a visitor to a shared album, suggested something different from what a photo shows now. Nothing changes until you accept it.</p>
      <div className="chips" role="group" aria-label="Show">
        <button className={"chip" + (shared ? "" : " on")} aria-pressed={!shared} onClick={() => setShared(false)}>All</button>
        <button className={"chip" + (shared ? " on" : "")} aria-pressed={shared} onClick={() => setShared(true)}>From shared albums</button>
      </div>
      {batches.length > 1 && (
        <label>
          Batch
          <select className="pick" value={batch} onChange={(e) => setBatch(e.target.value)}>
            <option value="">All batches</option>
            {batches.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
          </select>
        </label>
      )}
      {error && <p className="error">{error}</p>}
      {rows.length > 1 && (
        <button className="big primary" disabled={busy} onClick={acceptAll}>{busy ? "Accepting…" : `Accept all ${rows.length} shown`}</button>
      )}
      {list && rows.length === 0 && <p className="empty">Nothing to check.</p>}
      <div className="changes" onClickCapture={() => setPhotoList(rows.flatMap((c) => (c.photo ? [c.photo.id] : [])))}>
        {rows.map((c) => <ChangeItem key={c.key} c={c} onDone={load} />)}
      </div>
    </main>
  );
}
