import { useEffect, useState } from "react";
import { api, imgUrl, recheck, type Change, type ReviewPhoto } from "./api";
import { groupChanges } from "./Details";

/** The order of the last Review list, so "Next photo" can follow it. */
export let reviewQueue: string[] = [];
export const setReviewQueue = (ids: string[]) => { reviewQueue = ids; };

export function Review() {
  const [photos, setPhotos] = useState<ReviewPhoto[] | null>(null);
  const [auto, setAuto] = useState(0);
  const [error, setError] = useState("");
  const [changes, setChanges] = useState(0);
  const [stale, setStale] = useState(0);
  const [note, setNote] = useState("");
  const [requests, setRequests] = useState(0);
  const [groups, setGroups] = useState(0);
  const [email, setEmail] = useState("");

  useEffect(() => {
    api<{ photos: ReviewPhoto[]; totals: { auto?: number; requests?: number } }>("GET", "/api/review")
      .then((r) => {
        reviewQueue = r.photos.map((p) => p.id);
        setPhotos(r.photos);
        setAuto(r.totals?.auto ?? 0);
        setRequests(r.totals?.requests ?? 0);
      })
      .catch((e) => setError(`Could not load the list (${e.message})`));
    api<{ changes: Change[]; stale: number }>("GET", "/api/changes")
      .then((r) => { setChanges(groupChanges(r.changes).length); setStale(r.stale); })
      .catch(() => {});
    api<{ groups: number }>("GET", "/api/face-groups/count").then((r) => setGroups(r.groups)).catch(() => {});
    api<{ email: string }>("GET", "/api/me").then((m) => setEmail(m.email)).catch(() => {});
  }, []);

  const left = photos?.reduce((n, p) => n + (p.unidentified_count ?? 0), 0) ?? 0;
  return (
    <main className="page">
      <h2>Review</h2>
      <p className="hint">Photos with faces that still need a name. The ones with the most come first.</p>
      {requests > 0 && <a className="card autolink" href="#/review/requests">Sharing requests ({requests}) →</a>}
      <a className="card autolink" href="#/review/unknown">{groups ? `Unknown faces: ${groups} group${groups === 1 ? "" : "s"} to name →` : "Unknown faces →"}</a>
      <a className="card autolink" href="#/review/auto">{auto ? `${auto} auto-tag${auto === 1 ? "" : "s"} to check →` : "Auto-tags →"}</a>
      <a className="card autolink" href="#/review/changes">{changes ? `Changes to check (${changes}) →` : "Changes to check →"}</a>
      {stale > 0 && (
        <div className="card">
          <p>{stale} photo{stale === 1 ? " has" : "s have"} new info since {stale === 1 ? "it was" : "they were"} checked.</p>
          <button className="big primary" onClick={async () => { setNote(await recheck({ stale: true })); setStale(0); }}>Re-check them</button>
        </div>
      )}
      {note && <p className="note">{note}</p>}
      {error && <p className="error">{error}</p>}
      {photos && photos.length > 0 && <p className="sub">{photos.length} photo{photos.length === 1 ? "" : "s"} · {left} face{left === 1 ? "" : "s"} to name</p>}
      {photos && photos.length === 0 && <p className="empty">Everyone is named. Nothing to review.</p>}
      <div className="grid review">
        {photos?.map((p) => (
          <a key={p.id} className="cell" href={`#/photo/${p.id}?review=1`} aria-label="Open photo">
            <img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" loading="lazy" />
            <span className="badge">{p.unidentified_count} to name</span>
          </a>
        ))}
      </div>
      {email && <p className="who">Signed in as {email}</p>}
    </main>
  );
}
