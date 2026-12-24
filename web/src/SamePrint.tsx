import { useCallback, useEffect, useRef, useState } from "react";
import { api, day, imgUrl, type ImgInfo } from "./api";
import { press, useKeys } from "./keys";
import { Blur } from "./Sensitive";

type Side = ImgInfo & { batch_title: string | null; scanned_at: number | null; ready_at: number | null; media: string | null; date_label: string | null; sensitive: boolean };
type Pair = { a: Side; b: Side; sharper: string | null; keep: string; reasons: string[] };

const MEDIA: Record<string, string> = { negative_bw: "negative" };
const label = (s: Side) => [s.date_label, MEDIA[s.media ?? "print"] ?? s.media ?? "print"].filter(Boolean).join(" · ");

/** Two scans that look like one print (GET /api/duplicates), one pair at a time: keep one, keep both, or not the same. */
export function SamePrint() {
  const [pairs, setPairs] = useState<Pair[] | null>(null);
  const [done, setDone] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const load = useCallback(() => api<{ pairs: Pair[] }>("GET", "/api/duplicates").then((r) => setPairs(r.pairs)), []);
  useEffect(() => { load().catch((e) => setError(`The list didn't load (${e.message}). Reload the page to try again.`)); }, [load]);
  useKeys({ y: () => press(box.current, "y"), b: () => press(box.current, "b"), n: () => press(box.current, "n") });

  const p = pairs?.[0];
  async function answer(body: Record<string, string>) {
    if (!p) return;
    setBusy(true);
    setError("");
    try {
      await api("POST", "/api/duplicates/resolve", { a: p.a.id, b: p.b.id, ...body });
      setDone((n) => n + 1);
      await load(); // a kept scan can settle other pairs too
    } catch (e) {
      setError(`That didn't save (${(e as Error).message}). Try again.`);
    } finally {
      setBusy(false);
    }
  }

  const side = p && p.sharper ? (p.sharper === p.a.id ? "left" : "right") : null;
  return (
    <main className="page sameprint">
      <p><a href="#/review">← Review</a></p>
      <h2>Same print scanned twice?</h2>
      {error && <p className="error">{error}</p>}
      {pairs && !p && <p className="empty">No scans that look alike. When two scans seem to be one print, they show up here.</p>}
      {p && (
        <div ref={box}>
          <p className="sub">{done + 1} of {done + pairs!.length} · two scans that look alike</p>
          <div className="duppair">
            {[p.a, p.b].map((s) => (
              <figure key={s.id}>
                <a className="dupframe" href={`#/photo/${s.id}`} aria-label="Open this scan">
                  <Blur on={s.sensitive}><img className={s.rotation % 180 ? "side" : ""} src={imgUrl("web", s)} style={{ transform: `translate(-50%, -50%) rotate(${s.rotation}deg)` }} alt="" /></Blur>
                  {p.sharper === s.id && <span className="duptag">Looks sharper</span>}
                  {label(s) && <span className="duplbl">{label(s)}</span>}
                </a>
                <figcaption><strong>{s.batch_title ?? "Unsorted"}</strong><br /><span className="sub">Scanned {day(s.scanned_at ?? s.ready_at ?? 0)}</span></figcaption>
              </figure>
            ))}
          </div>
          <p className="dupwhy"><strong>Recollect thinks</strong> these are one photo: {p.reasons.join(", ")}.{side && ` The ${side} one is sharper.`}</p>
          <div className="dupacts">
            <button className="big primary" data-key="y" disabled={busy} onClick={() => answer({ action: "keep", keep: p.keep })}>
              {p.sharper ? "Keep the sharper one" : `Keep the ${p.keep === p.a.id ? "left" : "right"} one`}
            </button>
            <button className="big" data-key="b" disabled={busy} onClick={() => answer({ action: "both" })}>Keep both</button>
            <button className="big" data-key="n" disabled={busy} onClick={() => answer({ action: "different" })}>Not the same photo</button>
          </div>
          <p className="sub">Nothing is deleted. The other scan moves to Hidden, with its names and dates copied over.</p>
        </div>
      )}
    </main>
  );
}
