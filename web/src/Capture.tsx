import { useEffect, useRef, useState } from "react";
import { api, type Batch as B } from "./api";
import { findQuad, flatSize, glareShare, GUIDE, meanLevel, straighten, type Quad } from "./edges";
import { MediaSelect } from "./Ingest";
import { sendFile } from "./Upload";

// Phone capture (#22): point the phone at a print (or a negative or slide on a light), line it up with the frame, take
// the photo. The photo as taken is uploaded unchanged (it is the original). The print's corners are found here in the
// browser and sent with it; the homelab straightens the gallery copies from them. The preview shows that result.
// Without camera access (or permission), the phone's own camera app is used instead.

const LIVE_SIDE = 320; // the live check runs on a copy this wide
const GLARE_WARN = 0.005;
const MAX_PX = 12e6;   // the preview is made from at most this many pixels (the original is sent whole)
const FILM = ["negative", "negative_bw", "slide"];
const OK_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/tiff": "tif" };

type Shot = { url: string; quad: number[] | null; straight: boolean };
type Original = { blob: Blob; ext: string };

function canvasOf(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  return c;
}
const free = (...cs: HTMLCanvasElement[]) => cs.forEach((c) => { c.width = 0; c.height = 0; });
const jpeg = (c: HTMLCanvasElement, q: number) =>
  new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("could not make the picture"))), "image/jpeg", q));

/** The print's corners (shares of the upright photo) and a preview, straightened unless as-taken. */
async function develop(src: ImageBitmap, asTaken: boolean): Promise<Shot> {
  const k0 = Math.min(1, Math.sqrt(MAX_PX / (src.width * src.height)));
  const full = canvasOf(Math.round(src.width * k0), Math.round(src.height * k0));
  const fx = full.getContext("2d", { willReadFrequently: true })!;
  fx.drawImage(src, 0, 0, full.width, full.height);
  const k = Math.min(1, 480 / Math.max(full.width, full.height));
  const sm = canvasOf(Math.round(full.width * k), Math.round(full.height * k));
  sm.getContext("2d")!.drawImage(full, 0, 0, sm.width, sm.height);
  const q = findQuad(sm.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, sm.width, sm.height).data, sm.width, sm.height);
  const quad = q ? q.flatMap((p) => [Math.min(1, Math.max(0, p.x / sm.width)), Math.min(1, Math.max(0, p.y / sm.height))]) : null;
  let out = full;
  if (q && !asTaken) {
    const big = q.map((p) => ({ x: p.x / k, y: p.y / k })) as Quad;
    const img = straighten(fx.getImageData(0, 0, full.width, full.height), big, flatSize(big, 2048));
    out = canvasOf(img.width, img.height);
    out.getContext("2d")!.putImageData(img, 0, 0);
  }
  const url = URL.createObjectURL(await jpeg(out, 0.85));
  free(full, sm, out);
  return { url, quad, straight: !!q && !asTaken };
}

export function Capture({ id }: { id: string }) {
  const [batch, setBatch] = useState<B | null>(null);
  const [media, setMedia] = useState("print");
  const [camera, setCamera] = useState<"starting" | "on" | "off">("starting");
  const [quad, setQuad] = useState<Quad | null>(null);
  const [tips, setTips] = useState<string[]>([]);
  const [source, setSource] = useState<ImageBitmap | null>(null);
  const [original, setOriginal] = useState<Original | null>(null);
  const [shot, setShot] = useState<Shot | null>(null);
  const [busy, setBusy] = useState("");
  const [sent, setSent] = useState(0);
  const [error, setError] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const fileIn = useRef<HTMLInputElement>(null);
  const stream = useRef<MediaStream | null>(null);

  useEffect(() => {
    api<B>("GET", `/api/batches/${id}`).then((b) => { setBatch(b); setMedia(b.media ?? "print"); }).catch((e) => setError(`Could not load this batch (${e.message})`));
  }, [id]);

  // the back camera, as sharp as it offers
  useEffect(() => {
    let stopped = false;
    if (!navigator.mediaDevices?.getUserMedia) { setCamera("off"); return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 3840 }, height: { ideal: 2160 } }, audio: false })
      .then((s) => {
        if (stopped) return s.getTracks().forEach((t) => t.stop());
        stream.current = s;
        setCamera("on");
      })
      .catch(() => setCamera("off"));
    return () => { stopped = true; stream.current?.getTracks().forEach((t) => t.stop()); };
  }, []);
  // the video element comes back after each photo is sent or retaken
  useEffect(() => {
    const v = video.current;
    if (camera === "on" && !shot && v && stream.current && v.srcObject !== stream.current) {
      v.srcObject = stream.current;
      v.play().catch(() => {});
    }
  }, [camera, shot]);

  // twice a second: find the print's edges and look for glare or darkness
  const film = FILM.includes(media);
  useEffect(() => {
    if (camera !== "on" || shot) return;
    const c = canvasOf(1, 1), cx = c.getContext("2d", { willReadFrequently: true })!;
    const t = setInterval(() => {
      const v = video.current;
      if (!v || !v.videoWidth) return;
      c.width = LIVE_SIDE; c.height = Math.round((LIVE_SIDE * v.videoHeight) / v.videoWidth);
      cx.drawImage(v, 0, 0, c.width, c.height);
      const d = cx.getImageData(0, 0, c.width, c.height).data;
      const q = findQuad(d, c.width, c.height);
      setQuad(q ? (q.map((p) => ({ x: p.x / c.width, y: p.y / c.height })) as Quad) : null);
      const say: string[] = [];
      if (!film && glareShare(d, c.width, c.height) > GLARE_WARN) say.push("Glare: tilt the phone a little or move away from the lamp.");
      if (meanLevel(d) < 50) say.push("Too dark: find more light.");
      if (!q) say.push(film ? "Line the negative or slide up with the dashed frame." : "Line the print's edges up with the dashed frame.");
      setTips(say);
    }, 500);
    return () => clearInterval(t);
  }, [camera, shot, film]);

  async function show(src: ImageBitmap, asTaken = false) {
    setBusy("Straightening…");
    await new Promise((r) => setTimeout(r, 30)); // let the message paint first
    try {
      const s = await develop(src, asTaken);
      setShot((old) => { if (old) URL.revokeObjectURL(old.url); return s; });
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy("");
  }

  async function take() {
    const v = video.current;
    if (!v) return;
    setError("");
    let blob: Blob | null = null;
    try {
      // a full-resolution photo where the browser offers it (Chrome on Android), sent as the camera made it
      const IC = (window as any).ImageCapture;
      if (IC) blob = await new IC(stream.current!.getVideoTracks()[0]).takePhoto();
    } catch { /* fall back to the video frame */ }
    if (!blob || !OK_TYPES[blob.type]) {
      // else the video frame at the sensor's full size, encoded once
      const c = canvasOf(v.videoWidth, v.videoHeight);
      c.getContext("2d")!.drawImage(v, 0, 0);
      blob = await jpeg(c, 0.95);
      free(c);
    }
    await use(blob);
  }

  async function use(blob: Blob) {
    try {
      const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
      setOriginal({ blob, ext: OK_TYPES[blob.type] });
      setSource(bmp);
      await show(bmp);
    } catch {
      setError("That picture could not be opened.");
    }
  }

  function reset() {
    if (shot) URL.revokeObjectURL(shot.url);
    source?.close();
    setShot(null); setSource(null); setOriginal(null);
  }

  async function picked(f: File | undefined) {
    if (!f) return;
    setError("");
    if (OK_TYPES[f.type]) return use(f); // the camera app's photo, unchanged
    // another format (HEIC): the vault takes JPEG, PNG or TIFF, so it is encoded once at full size
    try {
      const bmp = await createImageBitmap(f, { imageOrientation: "from-image" });
      const c = canvasOf(bmp.width, bmp.height);
      c.getContext("2d")!.drawImage(bmp, 0, 0);
      bmp.close();
      const b = await jpeg(c, 0.95);
      free(c);
      await use(b);
    } catch {
      setError("That picture could not be opened.");
    }
  }

  async function upload() {
    if (!shot || !original) return;
    setBusy("Sending…");
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
    const hint = "&source=phone" + (shot.straight && shot.quad ? `&quad=${shot.quad.map((x) => x.toFixed(4)).join(",")}` : "");
    try {
      const file = new File([original.blob], `phone-${stamp}.${original.ext}`, { type: original.blob.type, lastModified: Date.now() });
      await sendFile(id, file, () => {}, hint);
      setSent((n) => n + 1);
      reset();
    } catch (e) {
      setError(`Could not send it (${(e as Error).message}). Try again.`);
    }
    setBusy("");
  }

  async function changeMedia(m: string) {
    setMedia(m);
    try { await api("PATCH", `/api/batches/${id}`, { media: m }); } catch (e) { setError(`Could not change it (${(e as Error).message})`); }
  }

  const g = GUIDE;
  return (
    <main className="page capture">
      <p><a href={`#/batches/${id}?tab=scan`}>← {batch?.title ?? "Back to the batch"}</a></p>
      {error && <p className="error">{error}</p>}
      {!shot && <MediaSelect value={media} onChange={changeMedia} note="Applies to photos added from now on." />}
      {film && !shot && <p className="hint">Lay the negative or slide on a bright, even light (a tablet or laptop showing a blank white page works) and turn the room light off.</p>}
      {sent > 0 && <p className="note">Sent {sent} {sent === 1 ? "photo" : "photos"}. They show up in the batch once the homelab has added them.</p>}

      {shot ? (
        <section>
          <img className="shot" src={shot.url} alt="The photo you took" />
          <p className="hint">
            {shot.straight ? "The copies will be straightened to the print's edges like this. The photo itself is kept as taken." : shot.quad ? "As taken." : "The edges were not found, so it will be kept as taken."}
          </p>
          <div className="row">
            <button className="big primary" disabled={!!busy} onClick={upload}>Send to this batch</button>
            <button className="big" disabled={!!busy} onClick={reset}>Take it again</button>
            {shot.quad && source && (
              <button className="big" disabled={!!busy} onClick={() => show(source, shot.straight)}>{shot.straight ? "Use as taken" : "Straighten"}</button>
            )}
          </div>
        </section>
      ) : camera === "on" ? (
        <section>
          <div className="viewfinder">
            <video ref={video} playsInline muted />
            <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
              <rect x={g.x} y={g.y} width={g.w} height={g.h} className="guide" />
              {quad && <polygon points={quad.map((p) => `${p.x},${p.y}`).join(" ")} className="found" />}
            </svg>
          </div>
          {tips.map((t) => <p key={t} className="hint">{t}</p>)}
          <div className="row">
            <button className="big primary" disabled={!!busy} onClick={take}>Take photo</button>
            <button className="big" onClick={() => fileIn.current?.click()}>Use the camera app</button>
          </div>
        </section>
      ) : (
        <section>
          {camera === "off" && <p className="hint">This browser did not open the camera here, so your phone's camera app will open. Fill the picture with the print.</p>}
          <button className="big primary" onClick={() => fileIn.current?.click()}>Take photo</button>
        </section>
      )}
      <input ref={fileIn} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={(e) => { picked(e.target.files?.[0]); e.target.value = ""; }} />
      {busy && <p className="quiet">{busy}</p>}
    </main>
  );
}
