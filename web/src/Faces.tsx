import { useState } from "react";
import { type Crop } from "./api";
import { Blur } from "./Sensitive";

/** The square window on a stored image of aspect `ar` (w/h), in units of the image height: side `s` and centre `cx, cy`.
 *  Side is ~1.8x the face box's longer side, centred on the face, then shifted (or shrunk) to stay inside the photo.
 *  Rotation turns the window about its own centre, so the window is computed in stored coordinates. */
export function faceSquare(ar: number, { x, y, w, h }: Pick<Crop, "x" | "y" | "w" | "h">) {
  const face = Math.max(w * ar, h);
  const s = Math.max(Math.min(face * 1.8, ar, 1), face);
  const clamp = (v: number, hi: number) => Math.min(Math.max(v, s / 2), hi - s / 2);
  return { s, cx: clamp((x + w / 2) * ar, ar), cy: clamp(y + h / 2, 1) };
}

/** One face as a square: the web copy, scaled and shifted so the face sits centred with room around it, rotated like the photo. */
export function FaceCrop({ crop, className }: { crop: Crop; className?: string }) {
  const [ar, setAr] = useState<number | null>(null); // stored width / height
  let pos: React.CSSProperties = { width: "100%", visibility: "hidden" };
  if (ar) {
    const { s, cx, cy } = faceSquare(ar, crop);
    pos = { width: `${(ar / s) * 100}%`, height: `${(1 / s) * 100}%`, left: `${(0.5 - cx / s) * 100}%`, top: `${(0.5 - cy / s) * 100}%` };
  }
  return (
    <span className={"facecrop " + (className ?? "")}>
      <Blur on={crop.sensitive}>
      <span className="fc-in" style={{ transform: `rotate(${crop.rotation}deg)` }}>
        <img
          src={`/img/web/${crop.photo_id}?v=${crop.copies_v ?? 1}&base=1`}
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
