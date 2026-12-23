import { useEffect, useRef, useState } from "react";
import { api, type Batch as B } from "./api";
import { findQuad, flatSize, glareShare, GUIDE, meanLevel, straighten, type Quad } from "./capture";
import { MediaSelect } from "./Ingest";
import { sendFile } from "./Upload";

// Phone capture (#22): point the phone at a print (or a negative or slide on a light), line it up with the frame, take
// the photo. The edges are found and the print straightened here in the browser; the result is uploaded into the
// batch like any other scan. Without camera access (or permission), the phone's own camera app is used instead.

const LIVE_SIDE = 320; // the live check runs on a copy this wide
const GLARE_WARN = 0.005;
const FILM = ["negative", "negative_bw", "slide"];

type Shot = { blob: Blob; url: string; straight: boolean; found: boolean; w: number; h: number };

function canvasOf(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  return c;
}

/** The photo straightened (when its edges are found), with a dark frame round a print so the homelab crops it
 * like a scanner scan. as-taken: the photo unchanged. */
async function develop(src: CanvasImageSource & { width: number; height: number }, media: string, asTaken: boolean): Promise<Shot> {
  const full = canvasOf(src.width, src.height);
  const fx = full.getContext("2d", { willReadFrequently: true })!;
  fx.drawImage(src, 0, 0);
  const k = Math.min(1, 480 / Math.max(src.width, src.height));
  const sm = canvasOf(Math.round(src.width * k), Math.round(src.height * k));
  const sx = sm.getContext("2d", { willReadFrequently: true })!;
  sx.drawImage(src, 0, 0, sm.width, sm.height);
  const q = findQuad(sx.getImageData(0, 0, sm.width, sm.height).data, sm.width, sm.height);
  let out: HTMLCanvasElement = full;
  if (q && !asTaken) {
    const big = q.map((p) => ({ x: p.x / k, y: p.y / k })) as Quad;
    const size = flatSize(big);
    const pad = FILM.includes(media) ? 0 : Math.max(24, Math.round(0.03 * Math.max(size.w, size.h)));
    const img = straighten(fx.getImageData(0, 0, full.width, full.height), big, size, pad);
    out = canvasOf(img.width, img.height);
    out.getContext("2d")!.putImageData(img, 0, 0);
  }
  const blob = await new Promise<Blob>((res, rej) => out.toBlob((b) => (b ? res(b) : rej(new Error("could not make the picture"))), "image/jpeg", 0.92));
  return { blob, url: URL.createObjectURL(blob), straight: !!q && !asTaken, found: !!q, w: out.width, h: out.height };
}

export function Capture({ id }: { id: string }) {
  const [batch, setBatch] = useState<B | null>(null);
  const [media, setMedia] = useState("print");
  const [camera, setCamera] = useState<"starting" | "on" | "off">("starting");
  const [quad, setQuad] = useState<Quad | null>(null);
  const [tips, setTips] = useState<string[]>([]);
  const [source, setSource] = useState<ImageBitmap | null>(null);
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
      const s = await develop(src, media, asTaken);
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
    let bmp: ImageBitmap;
    try {
      const track = stream.current!.getVideoTracks()[0];
      const IC = (window as any).ImageCapture;
      // a full-resolution photo where the browser offers it (Chrome on Android), else the video frame
      bmp = IC ? await createImageBitmap(await new IC(track).takePhoto()) : await createImageBitmap(v);
    } catch {
      bmp = await createImageBitmap(v);
    }
    setSource(bmp);
    await show(bmp);
  }

  async function picked(f: File | undefined) {
    if (!f) return;
    setError("");
    try {
      const bmp = await createImageBitmap(f, { imageOrientation: "from-image" });
      setSource(bmp);
      await show(bmp);
    } catch {
      setError("That picture could not be opened.");
    }
  }

  async function upload() {
    if (!shot) return;
    setBusy("Sending…");
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
    try {
      await sendFile(id, new File([shot.blob], `phone-${stamp}.jpg`, { type: "image/jpeg", lastModified: Date.now() }), () => {});
      setSent((n) => n + 1);
      URL.revokeObjectURL(shot.url);
      setShot(null);
      setSource(null);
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
      <p><a href={`#/batches/${id}`}>← {batch?.title ?? "Back to the batch"}</a></p>
      {error && <p className="error">{error}</p>}
      {!shot && <MediaSelect value={media} onChange={changeMedia} note="Applies to photos added from now on." />}
      {film && !shot && <p className="hint">Lay the negative or slide on a bright, even light (a tablet or laptop showing a blank white page works) and turn the room light off.</p>}
      {sent > 0 && <p className="note">Sent {sent} {sent === 1 ? "photo" : "photos"}. They show up in the batch once the homelab has added them.</p>}

      {shot ? (
        <section>
          <img className="shot" src={shot.url} alt="The photo you took" />
          <p className="hint">
            {shot.straight ? "Straightened to the print's edges." : shot.found ? "As taken." : "The edges were not found, so it will be sent as taken."}
          </p>
          <div className="row">
            <button className="big primary" disabled={!!busy} onClick={upload}>Send to this batch</button>
            <button className="big" disabled={!!busy} onClick={() => { URL.revokeObjectURL(shot.url); setShot(null); setSource(null); }}>Take it again</button>
            {shot.found && source && (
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
