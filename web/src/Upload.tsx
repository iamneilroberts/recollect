import { useEffect, useRef, useState } from "react";
import { api, day, plural, refreshMe, usePoll } from "./api";
import { SyncedFolderGuide } from "./SyncedFolderGuide";

/** Must match MAX_UPLOAD in worker/src/uploads.ts. */
const MAX_BYTES = 95_000_000;
const OK_NAME = /\.(jpe?g|png|tiff?)$/i;

type Local = { key: number; file: File; sent: number; state: "waiting" | "sending" | "error"; error?: string };
export type UploadRow = { id: string; name: string; bytes: number; state: "queued" | "processing" | "done" | "failed"; photo_id: string | null; duplicate: boolean; error: string | null };

/** Every file in what was dropped, walking into folders. */
async function droppedFiles(dt: DataTransfer): Promise<File[]> {
  // entries must be read before the first await, while the drop event is still live
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (!entries.length) return [...dt.files];
  const out: File[] = [];
  const walk = async (e: FileSystemEntry): Promise<void> => {
    if (e.isFile) out.push(await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej)));
    else if (e.isDirectory) {
      const reader = (e as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const some = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!some.length) break;
        for (const x of some) await walk(x);
      }
    }
  };
  for (const e of entries) await walk(e);
  return out;
}

/** PUT one file, reporting bytes sent. */
function send(batchId: string, file: File, progress: (n: number) => void, extra = ""): Promise<void> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("PUT", `/api/batches/${batchId}/uploads?name=${encodeURIComponent(file.name)}&modified=${file.lastModified}${extra}`);
    x.upload.onprogress = (e) => progress(e.loaded);
    x.onload = () => {
      if (x.status === 200) { refreshMe(); return resolve(); }
      let msg = `HTTP ${x.status}`;
      try { msg = JSON.parse(x.responseText).error ?? msg; } catch { /* not JSON */ }
      reject(new Error(msg));
    };
    x.onerror = () => reject(new Error("the connection dropped"));
    x.send(file);
  });
}

export { send as sendFile }; // the phone capture page (#22) sends through the same route

const mb = (n: number) => `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)} MB`;

/** Drag scans or a folder from this computer into a batch. The homelab adds them when it is on. */
export function UploadBox({ batchId, onAdded }: { batchId: string; onAdded: () => void }) {
  const [items, setItems] = useState<Local[]>([]);
  const [rows, setRows] = useState<UploadRow[]>([]);
  const [skipped, setSkipped] = useState("");
  const [over, setOver] = useState(false);
  const [error, setError] = useState("");
  const nextKey = useRef(0);
  const doneCount = useRef<number | null>(null);

  const load = async () => {
    try {
      const r = await api<{ uploads: UploadRow[] }>("GET", `/api/batches/${batchId}/uploads`);
      setRows(r.uploads);
      const done = r.uploads.filter((u) => u.state === "done").length;
      if (doneCount.current !== null && done > doneCount.current) onAdded();
      doneCount.current = done;
    } catch (e) {
      setError(`Could not check on your uploads (${(e as Error).message})`);
    }
  };
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [batchId]);
  const busy = items.length > 0 || rows.some((u) => u.state === "queued" || u.state === "processing");
  usePoll(load, 3000, busy);

  // one file at a time, in the order added
  useEffect(() => {
    if (items.some((i) => i.state === "sending")) return;
    const next = items.find((i) => i.state === "waiting");
    if (!next) return;
    const set = (f: (i: Local) => Local) => setItems((xs) => xs.map((i) => (i.key === next.key ? f(i) : i)));
    set((i) => ({ ...i, state: "sending", sent: 0 }));
    send(batchId, next.file, (n) => set((i) => ({ ...i, sent: n })))
      .then(() => { setItems((xs) => xs.filter((i) => i.key !== next.key)); load(); })
      .catch((e) => set((i) => ({ ...i, state: "error", error: (e as Error).message })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, batchId]);

  // leaving the page stops the upload in progress
  const sending = items.some((i) => i.state !== "error");
  useEffect(() => {
    if (!sending) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [sending]);

  function add(files: File[]) {
    const wrongType = files.filter((f) => !OK_NAME.test(f.name) && !f.name.startsWith("."));
    const tooBig = files.filter((f) => OK_NAME.test(f.name) && f.size > MAX_BYTES);
    const ok = files.filter((f) => OK_NAME.test(f.name) && f.size <= MAX_BYTES && f.size > 0);
    setSkipped([
      wrongType.length ? `${plural(wrongType.length, "file")} skipped (only JPEG, PNG and TIFF scans)` : "",
      tooBig.length ? `${tooBig.map((f) => f.name).join(", ")} too big (the limit is 95 MB a file)` : "",
    ].filter(Boolean).join(". "));
    setItems((xs) => [...xs, ...ok.map((file) => ({ key: nextKey.current++, file, sent: 0, state: "waiting" as const }))]);
  }

  async function retry(id: string) {
    try {
      await api("POST", `/api/uploads/${id}/retry`);
      load();
    } catch (e) {
      setError(`Could not try again (${(e as Error).message})`);
    }
  }

  const n = (s: UploadRow["state"]) => rows.filter((u) => u.state === s).length;
  const waiting = n("queued"), working = n("processing"), added = rows.filter((u) => u.state === "done" && !u.duplicate).length;
  const dups = rows.filter((u) => u.state === "done" && u.duplicate);
  const failed = rows.filter((u) => u.state === "failed");
  const pending = rows.filter((u) => u.state === "queued" || u.state === "processing");

  return (
    <section className="card uploadbox">
      <h3>Add scans from this computer</h3>
      <div
        className={"dropzone" + (over ? " over" : "")}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={async (e) => { e.preventDefault(); setOver(false); add(await droppedFiles(e.dataTransfer)); }}
      >
        <p>Drag scans or a whole folder here.</p>
        <div className="row">
          <label className="big filebtn">
            Choose scans
            <input type="file" multiple accept=".jpg,.jpeg,.png,.tif,.tiff" onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
          </label>
          <label className="big filebtn">
            Choose a folder
            <input type="file" {...{ webkitdirectory: "" }} onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
          </label>
        </div>
        <p className="sub">JPEG, PNG or TIFF, up to 95 MB each.</p>
      </div>
      {skipped && <p className="hint">{skipped}.</p>}
      {error && <p className="error">{error}</p>}

      {items.length > 0 && (
        <ul className="uplist">
          {items.map((i) => (
            <li key={i.key}>
              <span className="upname">{i.file.name}</span>
              {i.state === "error" ? (
                <span className="uperr">
                  Did not upload: {i.error}{" "}
                  <button className="linkish" onClick={() => setItems((xs) => xs.map((x) => (x.key === i.key ? { ...x, state: "waiting" } : x)))}>Try again</button>{" "}
                  <button className="linkish" onClick={() => setItems((xs) => xs.filter((x) => x.key !== i.key))}>Remove</button>
                </span>
              ) : (
                <>
                  <progress max={i.file.size} value={i.state === "sending" ? i.sent : 0} />
                  <span className="sub">{i.state === "sending" ? `${Math.round((100 * i.sent) / i.file.size)}% of ${mb(i.file.size)}` : "Waiting to upload"}</span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {rows.length > 0 && (
        <p className="topline">
          {[
            added ? `${plural(added, "scan")} added` : "",
            working ? `${working} being added now` : "",
            waiting ? `${waiting} waiting for the homelab` : "",
            failed.length ? `${failed.length} could not be added` : "",
          ].filter(Boolean).join(" · ")}
        </p>
      )}
      {waiting > 0 && working === 0 && <p className="hint">Uploaded scans are kept safe until the homelab is on. You can close this page.</p>}
      {(pending.length > 0 || failed.length > 0 || dups.length > 0) && (
        <ul className="uplist">
          {failed.map((u) => (
            <li key={u.id}>
              <span className="upname">{u.name}</span>
              <span className="uperr">Could not be added{u.error ? `: ${u.error}` : ""}. <button className="linkish" onClick={() => retry(u.id)}>Try again</button></span>
            </li>
          ))}
          {pending.slice(0, 50).map((u) => (
            <li key={u.id}>
              <span className="upname">{u.name}</span>
              <span className="sub">{u.state === "processing" ? "Being added now…" : "Uploaded, waiting for the homelab"}</span>
            </li>
          ))}
          {dups.slice(0, 20).map((u) => (
            <li key={u.id}>
              <span className="upname">{u.name}</span>
              <span className="sub">Already in the vault{u.photo_id ? <> (<a href={`#/photo/${u.photo_id}`}>see it</a>)</> : null}</span>
            </li>
          ))}
        </ul>
      )}
      <FolderUploader batchId={batchId} />
    </section>
  );
}

type Key = { id: string; label: string; batch_id: string; created_at: number; last_used_at: number | null };

/** Keys for the folder uploader, a small program for a Windows PC that sends new scans in a folder to this batch. */
function FolderUploader({ batchId }: { batchId: string }) {
  const [open, setOpen] = useState(false);
  const [keys, setKeys] = useState<Key[]>([]);
  const [label, setLabel] = useState("");
  const [made, setMade] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = () =>
    api<{ keys: Key[] }>("GET", "/api/upload-keys")
      .then((r) => setKeys(r.keys.filter((k) => k.batch_id === batchId)))
      .catch((e) => setError(`Could not load your keys (${e.message})`));
  useEffect(() => { if (open) load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [open, batchId]);

  async function make() {
    try {
      const r = await api<{ key: string }>("POST", "/api/upload-keys", { batch_id: batchId, label: label.trim() });
      setMade(r.key);
      setLabel("");
      load();
    } catch (e) {
      setError(`Could not make a key (${(e as Error).message})`);
    }
  }
  async function off(id: string) {
    try {
      await api("DELETE", `/api/upload-keys/${id}`);
      load();
    } catch (e) {
      setError(`Could not turn that key off (${(e as Error).message})`);
    }
  }

  if (!open) return <p><button className="linkish" onClick={() => setOpen(true)}>Scanning on a Windows PC? Send each new scan here by itself</button></p>;
  return (
    <div className="folderup">
      <h4>Send new scans from a folder</h4>
      <ol className="steps">
        <li>Make a key for that computer below.</li>
        <li><a href="/recollect-uploader.ps1" download>Download the folder uploader</a> onto that computer.</li>
        <li>Right-click the file and choose <strong>Run with PowerShell</strong>. Paste the key and pick the folder your scanner saves into.</li>
      </ol>
      <p className="hint">While it runs, every scan saved in that folder is sent to this batch, then moved into an "Uploaded" folder inside it.</p>
      {error && <p className="error">{error}</p>}
      {made && (
        <div className="note">
          <p>Copy this key now. It won't be shown again.</p>
          <input readOnly value={made} onFocus={(e) => e.target.select()} aria-label="Upload key" />
          <div className="row">
            <button className="big" onClick={() => navigator.clipboard?.writeText(made)}>Copy</button>
            <button className="big" onClick={() => setMade(null)}>Done</button>
          </div>
        </div>
      )}
      <div className="row">
        <label>
          Which computer is it for?
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Aunt Sue's laptop" />
        </label>
        <button className="big primary" disabled={!label.trim()} onClick={make}>Make a key</button>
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
      <p><button className="linkish" onClick={() => setOpen(false)}>Hide</button></p>
    </div>
  );
}
