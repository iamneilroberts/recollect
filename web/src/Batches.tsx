import { useEffect, useState } from "react";
import { api, refreshMe } from "./api";
import { MediaSelect } from "./Ingest";

type Row = { id: string; title: string; physical_source: string | null; priors_status: string; active: boolean; photo_count: number };

export function Batches() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(location.hash.includes("new=1")); // Home's "Start scanning" opens the form
  const [title, setTitle] = useState("");
  const [context, setContext] = useState("");
  const [source, setSource] = useState("");
  const [media, setMedia] = useState("print");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ batches: Row[] }>("GET", "/api/batches")
      .then((r) => setRows(r.batches))
      .catch((e) => setError(`Could not load batches (${e.message})`));
  }, []);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      const b = await api<{ id: string }>("POST", "/api/batches", { title: title.trim(), context, physical_source: source.trim() || null, media });
      refreshMe();
      location.hash = `#/batches/${b.id}?tab=scan`;
    } catch (err) {
      setError(`Could not create the batch (${(err as Error).message})`);
      setBusy(false);
    }
  }

  return (
    <main className="page">
      <h2>Batches</h2>
      <p className="hint">A batch is a stack of photos you scan together, like one album or one box.</p>
      {error && <p className="error">{error}</p>}
      {!adding ? (
        <button className="big primary" onClick={() => setAdding(true)}>
          New batch
        </button>
      ) : (
        <form className="card" onSubmit={create}>
          <label>
            Name for this batch
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Arizona years" required />
          </label>
          <label>
            Tell us about these photos
            <textarea
              rows={4}
              value={context}
              onChange={(e) => setContext(e.target.value)}
              placeholder="me and my siblings at the house we lived in from 1972 to 1975 in Thornton, Arizona"
            />
          </label>
          <label>
            Where the prints are kept
            <input value={source} onChange={(e) => setSource(e.target.value)} placeholder="Mom's blue album, box 3" />
          </label>
          <MediaSelect value={media} onChange={setMedia} />
          <div className="row">
            <button className="big primary" disabled={busy || !title.trim()}>
              Create batch
            </button>
            <button type="button" className="big" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {rows === null && !error && <p className="empty">Loading…</p>}
      <ul className="list">
        {rows?.map((b) => (
          <li key={b.id}>
            <a href={`#/batches/${b.id}`}>
              <strong>{b.title}</strong>
              {b.active && <span className="pill live">Scanning now</span>}
              <span className="sub">
                {b.photo_count} {b.photo_count === 1 ? "photo" : "photos"}
                {b.physical_source ? ` · ${b.physical_source}` : ""}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </main>
  );
}
