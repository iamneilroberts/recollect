// #35 slideshow: full screen, oldest to newest, auto-advance, pause, swipe. The Worker leaves out photos that
// someone in them blocks (never or a per-photo deny).
import { useEffect, useRef, useState } from "react";
import { api, imgUrl, plural, type ImgInfo, type ListMeta } from "./api";
import { HomeButton } from "./HomeButton";

type Slide = ImgInfo & ListMeta;
const SECONDS = 5;

/** A button that loads the slideshow for an album (a batch is 'batch:<id>') or a person, and plays it. */
export function SlideshowButton({ source, className = "big" }: { source: { album: string } | { person: string }; className?: string }) {
  const [show, setShow] = useState<{ photos: Slide[]; left_out: number } | null>(null);
  const [error, setError] = useState("");
  async function start() {
    setError("");
    const qs = "album" in source ? `album=${encodeURIComponent(source.album)}` : `person=${encodeURIComponent(source.person)}`;
    try {
      const r = await api<{ photos: Slide[]; left_out: number }>("GET", `/api/slideshow?${qs}`);
      if (!r.photos.length) return setError("No photos to show.");
      document.documentElement.requestFullscreen?.().catch(() => {}); // needs this tap; fine if refused
      setShow(r);
    } catch (e) {
      setError(`Could not start the slideshow (${(e as Error).message})`);
    }
  }
  return (
    <>
      <button className={className} onClick={start}>▶ Slideshow</button>
      {error && <span className="error">{error}</span>}
      {show && <Slideshow photos={show.photos} leftOut={show.left_out} onClose={() => { setShow(null); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); }} />}
    </>
  );
}

export function Slideshow({ photos, leftOut = 0, onClose }: { photos: Slide[]; leftOut?: number; onClose: () => void }) {
  const [i, setI] = useState(0);
  const [playing, setPlaying] = useState(true);
  const x0 = useRef<number | null>(null);
  const go = (d: number) => setI((k) => (k + d + photos.length) % photos.length);

  useEffect(() => {
    if (!playing) return;
    const t = setTimeout(() => go(1), SECONDS * 1000);
    return () => clearTimeout(t);
  }, [i, playing]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === " ") { e.preventDefault(); setPlaying((p) => !p); }
      else if (e.key === "Escape") onClose();
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);

  const p = photos[i];
  const next = photos[(i + 1) % photos.length];
  const side = p.rotation === 90 || p.rotation === 270;
  return (
    <div
      className="slideshow"
      role="dialog"
      aria-label="Slideshow"
      onPointerDown={(e) => { x0.current = e.clientX; }}
      onPointerUp={(e) => {
        if (x0.current === null) return;
        const d = e.clientX - x0.current;
        x0.current = null;
        if (Math.abs(d) > 40) go(d < 0 ? 1 : -1);
      }}
    >
      <div className="ss-stage">
        <img key={p.id} className={side ? "sideways" : ""} src={imgUrl("web", p)} alt={p.caption ?? "Photo"} style={{ transform: `rotate(${p.rotation}deg)` }} draggable={false} />
        <link rel="preload" as="image" href={imgUrl("web", next)} />
      </div>
      <div className="ss-cap">
        {p.caption && <strong>{p.caption}</strong>}
        <span>{[p.date_label, `${i + 1} of ${photos.length}`].filter(Boolean).join(" · ")}</span>
        {leftOut > 0 && i === 0 && <span>{plural(leftOut, "photo")} left out: someone in them doesn't allow it.</span>}
      </div>
      <nav className="ss-nav" onPointerDown={(e) => e.stopPropagation()}>
        <button onClick={() => go(-1)} aria-label="Previous">‹</button>
        <button onClick={() => setPlaying(!playing)}>{playing ? "Pause" : "Play"}</button>
        <button onClick={() => go(1)} aria-label="Next">›</button>
        <button onClick={onClose}>Close</button>
        <HomeButton />
      </nav>
    </div>
  );
}
