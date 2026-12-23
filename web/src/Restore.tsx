import { useCallback, useEffect, useState } from "react";
import { api, usePoll } from "./api";
import { Blur } from "./Sensitive";

// Restoration (#7) and reset / re-enhance (#34): a repaired copy made on the home computer from the original scan.
// Shown as a before/after; the gallery copy changes only when the person keeps it, and Undo puts the plain copy back.

type Restoration = {
  id: string; status: "working" | "ready" | "failed" | "kept"; request: { fixes: string[]; base: "enhanced" | "plain" };
  settings: { skipped?: Record<string, string>; upscale?: { factor: number } } | null; width: number | null; height: number | null;
  created_by: string; created_at: number; error: string | null;
};
type State = { kept: Restoration | null; candidate: Restoration | null; bw: boolean | null };

const LABELS: Record<string, string> = {
  dust: "Dust and scratches",
  fade: "Fading: bring back contrast and color",
  colorize: "Add colors (an AI guess, not the real colors)",
  upscale: "Make it bigger, for printing",
};
const done = (r: Restoration) =>
  [r.request.base === "plain" ? "plain scan" : "automatic fixes", ...r.request.fixes.filter((f) => !r.settings?.skipped?.[f]).map((f) => LABELS[f].split(/[:(,]/)[0].trim().toLowerCase())].join(", ");

export function RestoreCard({ id, rotation, sensitive, onChanged }: { id: string; rotation: number; sensitive?: boolean; onChanged: () => void }) {
  const [st, setSt] = useState<State | null>(null);
  const [fixes, setFixes] = useState<string[]>([]);
  const [plain, setPlain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    try { setSt(await api<State>("GET", `/api/photos/${id}/restore`)); } catch (e) { setMsg(`Could not load restoration (${(e as Error).message})`); }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  usePoll(load, 5000, st?.candidate?.status === "working");

  async function act(method: string, url: string, body?: unknown, after?: string) {
    setBusy(true);
    setMsg("");
    try {
      await api(method, url, body);
      await load();
      if (after) { setMsg(after); onChanged(); }
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function download(rid: string) {
    setMsg("");
    const r = await fetch(`/img/restore/${rid}/full`);
    if (!r.ok) {
      const j = (await r.json().catch(() => null)) as { error?: string } | null;
      return setMsg(`Can't download: ${j?.error ?? `HTTP ${r.status}`}.`);
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await r.blob());
    a.download = `restored-${id}.jpg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  if (!st) return msg ? <p className="error">{msg}</p> : null;
  const c = st.candidate;
  const offered = Object.keys(LABELS).filter((f) => f !== "colorize" || st.bw === true);
  return (
    <div className="restore">
      <h4>Restore</h4>
      {st.kept && (
        <>
          <p className="sub">Showing a restored copy ({done(st.kept)}). The original scan is unchanged.</p>
          <div className="row">
            <button className="big" disabled={busy} onClick={() => act("POST", `/api/photos/${id}/restore/undo`, undefined, "Back to the plain copy.")}>Undo: show the plain copy</button>
            <button className="big" onClick={() => download(st.kept!.id)}>Download restored copy</button>
          </div>
        </>
      )}
      {c?.status === "working" && <p className="sub">Working on it on the home computer. This takes a minute or two…</p>}
      {c?.status === "failed" && <p className="error">That didn't work: {c.error}</p>}
      {c?.status === "ready" && c.width && c.height && (
        <div className="card">
          <Compare before={`/img/restore/${c.id}/before`} after={`/img/restore/${c.id}/after`} w={c.width} h={c.height} rotation={rotation} sensitive={sensitive} />
          <p className="sub">Fixed: {done(c)}.{c.request.fixes.includes("colorize") && !c.settings?.skipped?.colorize ? " The colors are a computer's guess, not the real ones." : ""}</p>
          {Object.entries(c.settings?.skipped ?? {}).map(([f, why]) => <p key={f} className="sub">{LABELS[f].split(" (")[0]}: skipped, {why}.</p>)}
          <div className="row">
            <button className="big primary" disabled={busy} onClick={() => act("POST", `/api/photos/${id}/restore/${c.id}/keep`, undefined, "Kept. The gallery now shows the restored copy.")}>Keep this</button>
            <button className="big" disabled={busy} onClick={() => act("POST", `/api/photos/${id}/restore/${c.id}/discard`)}>Not this one</button>
          </div>
        </div>
      )}
      {c?.status !== "working" && c?.status !== "ready" && (
        <>
          <p className="sub">Makes a repaired copy from the original scan. The original never changes, and nothing changes in the gallery until you keep it.</p>
          {offered.map((f) => (
            <label key={f} className="check">
              <input type="checkbox" checked={fixes.includes(f)} onChange={(e) => setFixes(e.target.checked ? [...fixes, f] : fixes.filter((x) => x !== f))} />
              {LABELS[f]}
            </label>
          ))}
          <label className="check">
            <input type="checkbox" checked={plain} onChange={(e) => setPlain(e.target.checked)} />
            Start from the plain scan, without the automatic color and light fixes
          </label>
          <button className="big" disabled={busy} onClick={() => act("POST", `/api/photos/${id}/restore`, { fixes, base: plain ? "plain" : "enhanced" })}>
            {fixes.length ? "Make a restored copy" : plain ? "Make a plain copy" : "Redo the automatic fixes"}
          </button>
        </>
      )}
      {msg && <p className="note">{msg}</p>}
    </div>
  );
}

/** Before on the left, after on the right of the slider; turned like the photo. */
function Compare({ before, after, w, h, rotation, sensitive }: { before: string; after: string; w: number; h: number; rotation: number; sensitive?: boolean }) {
  const [x, setX] = useState(50);
  const side = rotation % 180 !== 0;
  const img = (src: string, alt: string) => (
    <img src={src} alt={alt} className="cmpimg" style={{ width: side ? `${(w / h) * 100}%` : "100%", height: side ? `${(h / w) * 100}%` : "100%", transform: `translate(-50%,-50%) rotate(${rotation}deg)` }} />
  );
  return (
    <div className="compare" style={{ aspectRatio: side ? `${h} / ${w}` : `${w} / ${h}` }}>
      <Blur on={sensitive}>
        {img(before, "Before")}
        <div className="cmplayer" style={{ clipPath: `inset(0 0 0 ${x}%)` }}>{img(after, "After")}</div>
        <div className="cmpline" style={{ left: `${x}%` }} />
        <span className="cmplabel">Before</span><span className="cmplabel right">After</span>
        <input type="range" min={0} max={100} value={x} onChange={(e) => setX(Number(e.target.value))} aria-label="Slide to compare before and after" />
      </Blur>
    </div>
  );
}
