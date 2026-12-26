import { useCallback, useEffect, useState } from "react";
import { api, imgUrl, plural, setPhotoList, useMe, type Change, type ImgInfo, type Origin } from "./api";
import { fieldLabel, fmt, groupChanges, keepLabel, type ChangeRow } from "./Details";
import { Blur } from "./Sensitive";
import { VisitorTag } from "./VisitorComments";

/** #15: one card per photo, and per visitor comment on it. A visitor's quote is the first line of each of their fields' evidence, so it shows once. */
type Card = { key: string; photo?: ImgInfo; origin?: Origin | null; quote: string | null; rows: ChangeRow[] };
function toCards(rows: ChangeRow[]): Card[] {
  const m = new Map<string, Card>();
  for (const r of rows) {
    const k = `${r.photo_id ?? r.key}|${r.origin?.comment_id ?? ""}`;
    let c = m.get(k);
    if (!c) m.set(k, (c = { key: r.key, photo: r.photo, origin: r.origin, quote: r.origin ? r.evidence[0] ?? null : null, rows: [] }));
    c.rows.push(r);
  }
  return [...m.values()];
}

/** A photo's suggested fields, old → new, with Accept / Keep for the card. With more than one field, each can be kept on its own first. */
function ChangeCard({ c, onDone }: { c: Card; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function act(ids: string[], action: "accept" | "keep") {
    setBusy(true);
    setErr("");
    try {
      await api("POST", "/api/changes", { assertion_ids: ids, action });
      await onDone();
    } catch (e) {
      setErr(`That did not work (${(e as Error).message})`);
    }
    setBusy(false);
  }
  const one = c.rows.length === 1;
  const all = c.rows.flatMap((r) => r.ids);
  return (
    <div className={"change" + (c.origin ? " visitor" : "")}>
      {c.photo && (
        <a href={`#/photo/${c.photo.id}`} className="cthumb" aria-label="Open photo">
          <Blur on={c.photo.sensitive}><img src={imgUrl("thumb", c.photo)} style={{ transform: `rotate(${c.photo.rotation}deg)` }} alt="" loading="lazy" /></Blur>
        </a>
      )}
      <div className="cbody">
        {c.origin && <VisitorTag o={c.origin} />}
        {c.quote && <blockquote className="ntext">{c.quote}</blockquote>}
        {c.rows.map((r) => {
          const cur = fmt(r.field, r.current);
          const why = r.evidence.filter((e) => e !== c.quote);
          return (
            <div key={r.key} className="cfield">
              <strong>{fieldLabel(r.field)}</strong>
              <p className="cdiff">
                {cur ? <s>{cur}</s> : <span className="sub">(empty)</span>} → <strong>{fmt(r.field, r.value)}</strong>
                {!one && <> <button className="linkish" disabled={busy} onClick={() => act(r.ids, "keep")}>{keepLabel(r)}</button></>}
              </p>
              {why.length > 0 && <ul className="evidence">{why.map((e, i) => <li key={i}>{e}</li>)}</ul>}
            </div>
          );
        })}
        <div className="row">
          <button className="big primary" data-key="y" disabled={busy} onClick={() => act(all, "accept")}>Accept</button>
          <button className="big keep" data-key="n" disabled={busy} onClick={() => act(all, "keep")}>{one ? keepLabel(c.rows[0]) : "Keep as is"}</button>
        </div>
        {err && <p className="error">{err}</p>}
      </div>
    </div>
  );
}

/** Review → Changes to check: values a re-check (or a visitor's comment on a shared album) wants to change, each waiting for Accept or Keep. */
export function Changes() {
  const [list, setList] = useState<Change[] | null>(null);
  const [batches, setBatches] = useState<{ id: string; title: string }[]>([]);
  const [batch, setBatch] = useState("");
  const [shared, setShared] = useState(() => location.hash.includes("from=shared"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const admin = useMe()?.role === "admin"; // #15: the batch filter is an admin tool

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
    if (admin) api<{ batches: { id: string; title: string }[] }>("GET", "/api/batches").then((r) => setBatches(r.batches)).catch(() => {});
  }, [admin]);

  const rows = groupChanges(list ?? []);
  const cards = toCards(rows);
  async function acceptAll() {
    if (!confirm(`Accept all ${plural(rows.length, "change")} on ${plural(new Set(cards.map((c) => c.photo?.id ?? c.key)).size, "photo")}?`)) return;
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
      {admin && batches.length > 1 && (
        <label>
          Batch
          <select className="pick" value={batch} onChange={(e) => setBatch(e.target.value)}>
            <option value="">All batches</option>
            {batches.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
          </select>
        </label>
      )}
      {error && <p className="error">{error}</p>}
      {list && rows.length === 0 && <p className="empty">Nothing to check.</p>}
      <div className="changes" onClickCapture={() => setPhotoList(cards.flatMap((c) => (c.photo ? [c.photo.id] : [])))}>
        {cards.map((c) => <ChangeCard key={c.key} c={c} onDone={load} />)}
      </div>
      {cards.length > 1 && (
        <button className="big primary" disabled={busy} onClick={acceptAll}>{busy ? "Accepting…" : `Accept all ${rows.length}`}</button>
      )}
    </main>
  );
}
