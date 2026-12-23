import { useEffect, useState } from "react";
import { api, imgUrl, type ReviewPhoto } from "./api";

/** The order of the last Review list, so "Next photo" can follow it. */
export let reviewQueue: string[] = [];

export function Review() {
  const [photos, setPhotos] = useState<ReviewPhoto[] | null>(null);
  const [auto, setAuto] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ photos: ReviewPhoto[]; totals: { auto?: number } }>("GET", "/api/review")
      .then((r) => {
        reviewQueue = r.photos.map((p) => p.id);
        setPhotos(r.photos);
        setAuto(r.totals?.auto ?? 0);
      })
      .catch((e) => setError(`Could not load the list (${e.message})`));
  }, []);

  const left = photos?.reduce((n, p) => n + (p.unidentified_count ?? 0), 0) ?? 0;
  return (
    <main className="page">
      <h2>Review</h2>
      <p className="hint">Photos with faces that still need a name. The ones with the most come first.</p>
      <a className="card autolink" href="#/review/auto">{auto ? `${auto} auto-tag${auto === 1 ? "" : "s"} to check →` : "Auto-tags →"}</a>
      {error && <p className="error">{error}</p>}
      {photos && photos.length > 0 && <p className="sub">{photos.length} photo{photos.length === 1 ? "" : "s"} · {left} face{left === 1 ? "" : "s"} to name</p>}
      {photos && photos.length === 0 && <p className="empty">Everyone is named. Nothing to review.</p>}
      <div className="grid review">
        {photos?.map((p) => (
          <a key={p.id} className="cell" href={`#/photo/${p.id}?review=1`} aria-label="Open photo">
            <img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" />
            <span className="badge">{p.unidentified_count} to name{p.identified_count ? ` · ${p.identified_count} named` : ""}</span>
          </a>
        ))}
      </div>
    </main>
  );
}
