import { useCallback, useEffect, useRef, useState } from "react";
import { type Adjust, adjustPixels, moved, SLIDERS, type Slider } from "./adjust";
import { api, usePoll } from "./api";
import { Blur } from "./Sensitive";

// Restoration (#7) and reset / re-enhance (#34): a repaired copy made on the home computer from the original scan.
// Shown as a before/after; the gallery copy changes only when the person keeps it, and Undo puts the plain copy back.
// Adjust: sliders previewed live in the browser (adjust.ts), saved by the same homelab job on the full-size copy.

type Restoration = {
  id: string; status: "working" | "ready" | "failed" | "kept"; request: { fixes: string[]; base: "enhanced" | "plain"; adjust?: Adjust };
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
const SLIDER_LABELS: Record<Slider, string> = {
  brightness: "Brightness", contrast: "Contrast", warmth: "Warmth", saturation: "Color strength", shadows: "Shadows", highlights: "Highlights",
};
const done = (r: Restoration) =>
  [r.request.base === "plain" ? "plain scan" : "automatic fixes", ...r.request.fixes.filter((f) => !r.settings?.skipped?.[f]).map((f) => LABELS[f].split(/[:(,]/)[0].trim().toLowerCase()),
    ...(Object.keys(r.request.adjust ?? {}).length ? ["your adjustments"] : [])].join(", ");

/** `tools`: the restore choices (fixes, plain scan) for admins (#10); everyone gets Adjust and keep / undo. */
export function RestoreCard({ id, rotation, copiesV, sensitive, tools, onChanged }: { id: string; rotation: number; copiesV: number; sensitive?: boolean; tools?: boolean; onChanged: () => void }) {
  const [st, setSt] = useState<State | null>(null);
  const [fixes, setFixes] = useState<string[]>([]);
  const [plain, setPlain] = useState(false);
  const [adj, setAdj] = useState<Adjust>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    try { setSt(await api<State>("GET", `/api/photos/${id}/restore`)); } catch (e) { setMsg(`Could not load restoration (${(e as Error).message})`); }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  usePoll(load, 5000, st?.candidate?.status === "working");
  // start from what the kept copy was made with, so saving again only changes what the person moves
  const keptId = st ? (st.kept?.id ?? "") : null;
  useEffect(() => {
    if (keptId === null) return;
    const k = st?.kept?.request;
    setFixes(k?.fixes ?? []); setPlain(k?.base === "plain"); setAdj(k?.adjust ?? {});
  }, [keptId]); // eslint-disable-line react-hooks/exhaustive-deps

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
  const open = c?.status !== "working" && c?.status !== "ready";
  const make = () => act("POST", `/api/photos/${id}/restore`, { fixes: fixes.filter((f) => offered.includes(f)), base: plain ? "plain" : "enhanced", adjust: moved(adj) });
  const anyMoved = Object.keys(moved(adj)).length > 0;
  return (
    <div className="restore">
      {open && (
        <div className="adjust">
          <h4>Adjust</h4>
          {/* the preview starts from the plain web copy, like the saved copy starts from the original */}
          <AdjustPreview src={st.kept ? `/img/restore/${st.kept.id}/before` : `/img/web/${id}?v=${copiesV}&base=1`} rotation={rotation} values={adj} sensitive={sensitive} />
          <p className="sub">Press and hold the picture to see it without your changes.{tools && (fixes.length || plain) ? " The restore fixes ticked below are added when the copy is made." : ""}</p>
          {SLIDERS.map((k) => (
            <div key={k} className="slider">
              <div className="slabel">
                <span>{SLIDER_LABELS[k]}</span>
                <span className="sval">{adj[k] ? (adj[k]! > 0 ? `+${adj[k]}` : adj[k]) : "0"}</span>
                <button className="chip" aria-label={`Reset ${SLIDER_LABELS[k]}`} disabled={!adj[k]} onClick={() => setAdj({ ...adj, [k]: 0 })}>Reset</button>
              </div>
              <input type="range" min={-100} max={100} step={1} value={adj[k] ?? 0} aria-label={SLIDER_LABELS[k]}
                onChange={(e) => setAdj({ ...adj, [k]: Number(e.target.value) })} />
            </div>
          ))}
          <div className="row">
            <button className="big primary" disabled={busy || !anyMoved} onClick={make}>Save</button>
            <button className="big" disabled={!anyMoved} onClick={() => setAdj({})}>Reset all</button>
          </div>
          <p className="sub">Save makes a new copy from the original scan, shown below as a before/after to keep or not.</p>
        </div>
      )}
      {(tools || !open || st.kept) && <h4>Restore</h4>}
      {open && tools && <p className="sub">Once the new copy is ready, a before/after slider appears here so you can compare.</p>}
      {st.kept && (
        <>
          <p className="sub">Showing a restored copy ({done(st.kept)}). The original scan is unchanged.</p>
          <div className="row">
            <button className="big" disabled={busy} onClick={() => act("POST", `/api/photos/${id}/restore/undo`, undefined, "Back to the plain copy.")}>Undo: show the plain copy</button>
            <button className="big" onClick={() => download(st.kept!.id)}>Download restored copy</button>
          </div>
        </>
      )}
      {c?.status === "working" && (
        <div className="working" role="status">
          <progress aria-label="Working" />
          <p className="sub">Working on it… usually under a minute.</p>
        </div>
      )}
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
      {open && tools && (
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
          <button className="big" disabled={busy} onClick={make}>
            {fixes.length || anyMoved ? "Make a restored copy" : plain ? "Make a plain copy" : "Redo the automatic fixes"}
          </button>
        </>
      )}
      {msg && <p className="note">{msg}</p>}
    </div>
  );
}

/** The web copy with the sliders applied, redrawn while dragging; press and hold shows it unchanged. */
function AdjustPreview({ src, rotation, values, sensitive }: { src: string; rotation: number; values: Adjust; sensitive?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [base, setBase] = useState<ImageData | null>(null);
  const [before, setBefore] = useState(false);
  const [failed, setFailed] = useState(false);
  const out = useRef<ImageData | null>(null);
  const hist = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      const cv = ref.current;
      if (!cv) return;
      // at most 1000 px on the long side: sharp on a phone, still quick to redraw while dragging
      const k = Math.min(1, 1000 / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
      const side = rotation % 180 !== 0;
      cv.width = side ? h : w; cv.height = side ? w : h;
      const ctx = cv.getContext("2d", { willReadFrequently: true })!;
      ctx.translate(cv.width / 2, cv.height / 2);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.drawImage(img, -w / 2, -h / 2, w, h);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const d = ctx.getImageData(0, 0, cv.width, cv.height);
      out.current = new ImageData(cv.width, cv.height);
      setBase(d);
    };
    img.onerror = () => setFailed(true);
    img.src = src;
    return () => { img.onload = null; img.onerror = null; };
  }, [src, rotation]);

  useEffect(() => {
    if (!base || !ref.current || !out.current) return;
    const frame = requestAnimationFrame(() => {
      const ctx = ref.current?.getContext("2d");
      if (!ctx || !out.current) return;
      if (before || !Object.keys(moved(values)).length) { ctx.putImageData(base, 0, 0); return drawHist(hist.current, base); }
      adjustPixels(base.data, out.current.data, values);
      ctx.putImageData(out.current, 0, 0);
      drawHist(hist.current, out.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [base, values, before]);

  if (failed) return <p className="sub">The preview could not be loaded; the sliders still work when you save.</p>;
  const hold = (on: boolean) => (e: React.PointerEvent) => { e.preventDefault(); setBefore(on); };
  return (
    <>
      <div className="adjview">
        <canvas ref={hist} className="hist" width={240} height={80} role="img" aria-label="Histogram of the picture's brightness" />
        <Blur on={sensitive}>
          <canvas ref={ref} onPointerDown={hold(true)} onPointerUp={hold(false)} onPointerLeave={hold(false)} onPointerCancel={hold(false)}
            onContextMenu={(e) => e.preventDefault()} aria-label="Preview of your adjustments" />
          {before && <span className="cmplabel">Before</span>}
        </Blur>
      </div>
    </>
  );
}

/** Brightness histogram of the shown pixels, sampled to about 256 across; an amber mark at an edge when over 1% are clipped there. */
function drawHist(cv: HTMLCanvasElement | null, img: ImageData) {
  const ctx = cv?.getContext("2d");
  if (!cv || !ctx) return;
  const bins = new Array<number>(256).fill(0);
  const step = Math.max(1, Math.round(img.width / 256));
  let n = 0;
  for (let y = 0; y < img.height; y += step) {
    for (let x = 0; x < img.width; x += step) {
      const i = (y * img.width + x) * 4, d = img.data;
      bins[Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])]++;
      n++;
    }
  }
  const { width: W, height: H } = cv;
  ctx.clearRect(0, 0, W, H);
  const peak = Math.max(1, ...bins.slice(1, 255), bins[0] / 4, bins[255] / 4); // the edge bins can dwarf the rest
  ctx.fillStyle = "rgba(255,255,255,.85)";
  for (let b = 0; b < 256; b++) {
    const h = Math.min(1, bins[b] / peak) * (H - 4);
    ctx.fillRect((b * W) / 256, H - h, W / 256 + 0.5, h);
  }
  ctx.fillStyle = "#f0b13a";
  if (bins[0] > n * 0.01) ctx.fillRect(0, 0, 4, H);
  if (bins[255] > n * 0.01) ctx.fillRect(W - 4, 0, 4, H);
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
