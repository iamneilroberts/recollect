import { useState } from "react";
import { api, plural } from "./api";

type Source = { album: string } | { ids: string[] };

/** Download photos as a zip (#23). The Worker says how they split (at most 200 photos or about 2 GB a zip); a form
 * submit lets the browser save each part straight to disk. Photos whose sharing settings don't allow it are left out,
 * and the zip's README.txt says how many. */
export function ZipButton({ source, label, className = "big" }: { source: Source; label: string; className?: string }) {
  const [parts, setParts] = useState<{ part: number; photos: number }[] | null>(null);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");

  function save(part: number) {
    const f = document.createElement("form");
    f.method = "album" in source ? "GET" : "POST";
    f.action = "/img/zip";
    const fields = { ...("album" in source ? { album: source.album } : { photo_ids: source.ids.join(",") }), part: String(part) };
    for (const [name, value] of Object.entries(fields)) {
      const i = document.createElement("input");
      Object.assign(i, { type: "hidden", name, value });
      f.append(i);
    }
    document.body.append(f);
    f.submit();
    f.remove();
    setMsg("Your download is starting. Photos whose sharing settings don't allow it are left out; README.txt in the zip says how many.");
  }

  async function start() {
    setError(""); setMsg("");
    try {
      const r = await api<{ photos: number; parts: { part: number; photos: number }[] }>("POST", "/api/zip", "album" in source ? { album_id: source.album } : { photo_ids: source.ids });
      if (!r.parts.length) return setError("No photos to download.");
      if (r.parts.length === 1) save(1); else setParts(r.parts);
    } catch (e) {
      setError(`Could not start the download (${(e as Error).message})`);
    }
  }

  return (
    <>
      <button className={className} onClick={start}>{label}</button>
      {parts && (
        <span className="row">
          <span className="sub">Too big for one zip: {plural(parts.length, "part")}.</span>
          {parts.map((p) => <button key={p.part} className={className} onClick={() => save(p.part)}>Part {p.part} ({plural(p.photos, "photo")})</button>)}
        </span>
      )}
      {msg && <span className="sub">{msg}</span>}
      {error && <span className="error">{error}</span>}
    </>
  );
}
