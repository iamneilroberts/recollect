import { useState } from "react";
import { type Crop } from "./api";
import { Blur } from "./Sensitive";

/** One face as a square: the web copy, scaled and shifted so the box (plus ~25% padding) fills the square, rotated like the photo. */
export function FaceCrop({ crop, className }: { crop: Crop; className?: string }) {
  const [ar, setAr] = useState<number | null>(null); // stored width / height
  const { x, y, w, h } = crop;
  let pos: React.CSSProperties = { width: "100%", visibility: "hidden" };
  if (ar) {
    const s = Math.max(w * ar, h) * 1.5; // square side, in units of the image height
    const cx = (x + w / 2) * ar, cy = y + h / 2;
    pos = { width: `${(ar / s) * 100}%`, height: `${(1 / s) * 100}%`, left: `${(0.5 - cx / s) * 100}%`, top: `${(0.5 - cy / s) * 100}%` };
  }
  return (
    <span className={"facecrop " + (className ?? "")}>
      <Blur on={crop.sensitive}>
      <span className="fc-in" style={{ transform: `rotate(${crop.rotation}deg)` }}>
        <img
          src={`/img/web/${crop.photo_id}?v=${crop.copies_v ?? 1}`}
          style={pos}
          alt=""
          loading="lazy"
          onLoad={(e) => setAr(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)}
        />
      </span>
      </Blur>
    </span>
  );
}
