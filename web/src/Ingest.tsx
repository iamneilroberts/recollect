// Lane K ingest: what a batch holds (#5, #6), camera details (#6), and pairing print backs (#4).
import { useState } from "react";
import { api, imgUrl, type BatchPhoto, type ImgInfo } from "./api";
import { Blur } from "./Sensitive";

export const MEDIA: [string, string][] = [
  ["print", "Prints"],
  ["digital", "Photos that are already digital (camera or phone)"],
  ["negative", "Colour negatives"],
  ["negative_bw", "Black-and-white negatives"],
  ["slide", "Slides"],
  ["document", "Letters, certificates and other papers"],
];

export function MediaSelect({ value, onChange, note }: { value: string; onChange: (v: string) => void; note?: string }) {
  return (
    <label>
      What's in this batch
      <select className="pick" value={value} onChange={(e) => onChange(e.target.value)}>
        {MEDIA.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
      </select>
      {note && <span className="hint" style={{ display: "block" }}>{note}</span>}
    </label>
  );
}

export type CameraInfo = { camera?: string | null; taken_at?: string | null; gps_lat?: number | null; gps_lon?: number | null };

/** "Canon PowerShot A80 · 4 Jul 2009, 14:03 · position 41.5, -73.26", or nothing. */
export function CameraLine({ p }: { p: CameraInfo }) {
  const when = p.taken_at
    ? new Date(p.taken_at).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : null;
  const where = p.gps_lat != null && p.gps_lon != null ? `position ${p.gps_lat}, ${p.gps_lon}` : null;
  const parts = [p.camera, when, where].filter(Boolean);
  return parts.length ? <p className="sub">From the camera: {parts.join(" · ")}</p> : null;
}

type Side = ImgInfo & { seq: number; sensitive?: boolean };

/** The photo view's back questions: "is this the back of scan N?", or undo a back paired automatically. */
export function BackBox({ id, suggestedFront, autoBack, onChanged }: {
  id: string; suggestedFront?: Side | null; autoBack?: { id: string } | null; onChanged: () => void;
}) {
  const [err, setErr] = useState("");
  const patch = async (pid: string, body: object) => {
    try { await api("PATCH", `/api/photos/${pid}`, body); onChanged(); } catch (e) { setErr(`Could not change that (${(e as Error).message})`); }
  };
  if (suggestedFront)
    return (
      <section className="card">
        <p>This looks like the back of scan {suggestedFront.seq}.</p>
        <img className="pairthumb" src={imgUrl("thumb", suggestedFront)} style={{ transform: `rotate(${suggestedFront.rotation}deg)` }} alt="" />
        <div className="row">
          <button className="big primary" onClick={() => patch(id, { back_of: suggestedFront.id })}>Yes, it's the back</button>
          <button className="big" onClick={() => patch(id, { back_suggest: null })}>No</button>
        </div>
        {err && <p className="error">{err}</p>}
      </section>
    );
  if (autoBack)
    return (
      <section className="card">
        <p className="sub">The scan after this one looked like its back, so they were paired.</p>
        <button className="big" onClick={() => patch(autoBack.id, { back_of: null })}>Not its back</button>
        {err && <p className="error">{err}</p>}
      </section>
    );
  return null;
}

/** On the batch page: scans that look like the back of the scan next to them, waiting for a yes or no. */
export function SuggestedBacks({ photos, onChanged }: { photos: (BatchPhoto & { back_suggest?: string | null })[]; onChanged: () => void }) {
  const [err, setErr] = useState("");
  const pairs = photos.flatMap((b) => {
    const f = b.back_suggest ? photos.find((p) => p.id === b.back_suggest) : undefined;
    return f ? [[b, f] as const] : [];
  });
  if (!pairs.length) return null;
  const patch = async (pid: string, body: object) => {
    try { await api("PATCH", `/api/photos/${pid}`, body); onChanged(); } catch (e) { setErr(`Could not change that (${(e as Error).message})`); }
  };
  return (
    <section className="card">
      <h3>Backs of prints?</h3>
      {pairs.map(([b, f]) => (
        <div key={b.id} className="pairrow">
          <Blur box on={b.sensitive}><img className="pairthumb" src={imgUrl("thumb", b)} style={{ transform: `rotate(${b.rotation}deg)` }} alt="" /></Blur>
          <Blur box on={f.sensitive}><img className="pairthumb" src={imgUrl("thumb", f)} style={{ transform: `rotate(${f.rotation}deg)` }} alt="" /></Blur>
          <div>
            <p className="sub">Scan {b.seq} looks like the back of scan {f.seq}.</p>
            <div className="row">
              <button className="big primary" onClick={() => patch(b.id, { back_of: f.id })}>Pair them</button>
              <button className="big" onClick={() => patch(b.id, { back_suggest: null })}>No</button>
            </div>
          </div>
        </div>
      ))}
      {err && <p className="error">{err}</p>}
    </section>
  );
}
