import { useCallback, useEffect, useState } from "react";
import { api, usePoll } from "./api";

type St = { to_redo: number; kept: number; working: number };
const MAX = 500; // the Worker queues this many per press (RECOPY_MAX)
const photos = (n: number) => `${n} photo${n === 1 ? "" : "s"}`;

/** After a batch's kind changes: redo the copies of the photos made as the old kind, with progress. */
export function RedoCopies({ batchId, media }: { batchId: string; media: string | undefined }) {
  const [st, setSt] = useState<St | null>(null);
  const [total, setTotal] = useState(0);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<St>("GET", `/api/batches/${batchId}/recopy`).then(setSt).catch(() => {}), [batchId]);
  useEffect(() => { load(); }, [load, media]);
  usePoll(load, 3000, !!st?.working);
  if (!st || (!st.to_redo && !st.working && !total)) return null;
  async function redo() {
    setErr("");
    setBusy(true);
    try {
      const r = await api<St>("POST", `/api/batches/${batchId}/recopy`, {});
      setTotal(r.working);
      setSt(r);
    } catch (e) { setErr(`That did not work (${(e as Error).message})`); }
    setBusy(false);
  }
  return (
    <div className="card">
      {st.working > 0 ? (
        <p>Redoing the copies: {Math.max(0, total - st.working)} of {Math.max(total, st.working)} done…</p>
      ) : st.to_redo > 0 ? (
        <>
          <p>{photos(st.to_redo)} here were made as another kind.</p>
          <button className="big" disabled={busy} onClick={redo}>
            {st.to_redo > MAX ? `Redo the copies for the first ${MAX} photos` : `Redo the copies for the ${photos(st.to_redo)} in this batch`}
          </button>
          {st.to_redo > MAX && <p className="hint">Press again for the rest when these are done.</p>}
        </>
      ) : (
        <p>The copies are redone.</p>
      )}
      {st.kept > 0 && <p className="hint">{photos(st.kept)} with a restored copy someone kept {st.kept === 1 ? "is" : "are"} left as {st.kept === 1 ? "it is" : "they are"}.</p>}
      {err && <p className="error">{err}</p>}
    </div>
  );
}
