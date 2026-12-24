// #30 smart galleries: saved searches that stay up to date, publishable as read-only links. Viewers of a link can
// suggest a correction or take out a photo they're in; both come back here for a member to review.
import { useCallback, useEffect, useState } from "react";
import { api, day, imgUrl, plural, setPhotoList, type Egress, type ImgInfo, type ListMeta } from "./api";
import { ShareSheet } from "./Albums";
import { TileBody } from "./Details";
import { Blur } from "./Sensitive";

type Filters = { q?: string; starred?: boolean; unnamed?: boolean; person?: string; decade?: string; place?: string; event?: string; tag?: string; colour?: string };
type Thumb = ImgInfo & { sensitive?: boolean | number };
type GalleryRow = { id: string; title: string; filters: Filters; photo_count: number; cover: Thumb | null; open_suggestions: number; pending_takedowns: number };
type Detail = {
  gallery: { id: string; title: string; filters: Filters; created_by: string };
  photos: (ImgInfo & ListMeta & { egress: Egress })[];
  takedowns: { id: string; reason: string | null; status: "pending" | "kept"; requested_at: number; photo: Thumb }[];
  suggestions: { id: string; text: string; created_at: number; photo: Thumb }[];
};

/** "beach · ★ Starred · 1980s": what a gallery searches for. */
export const filterText = (f: Filters) =>
  [f.q && `"${f.q}"`, f.starred && "★ Starred", f.unnamed && "Faces to name", f.person && "a person", f.decade && `${f.decade}s`, f.place && "a place", f.event && "an event", f.tag && `tag “${f.tag}”`, f.colour && (f.colour === "bw" ? "black & white" : f.colour)].filter(Boolean).join(" · ");

/** Saves the current search as a gallery and opens it. */
export async function saveGallery(filters: Filters, onError: (m: string) => void) {
  const title = prompt("Name this gallery", filters.q ?? "")?.trim();
  if (!title) return;
  try {
    const r = await api<{ gallery: { id: string } }>("POST", "/api/galleries", { title, filters });
    location.hash = `#/galleries/${r.gallery.id}`;
  } catch (e) {
    onError(`Could not save the gallery (${(e as Error).message})`);
  }
}

export function GalleryList() {
  const [rows, setRows] = useState<GalleryRow[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<{ galleries: GalleryRow[] }>("GET", "/api/galleries").then((r) => setRows(r.galleries)).catch((e) => setError(`Could not load galleries (${e.message})`));
  }, []);
  return (
    <section>
      <h3>Smart galleries</h3>
      <p className="hint">A saved search that fills itself as photos are added. In Photos, search or pick filters, then tap Save as gallery.</p>
      {error && <p className="error">{error}</p>}
      <ul className="list albums">
        {rows?.map((g) => (
          <li key={g.id}>
            <a href={`#/galleries/${g.id}`}>
              <span className="cthumb">{g.cover && <Blur on={!!g.cover.sensitive}><img src={imgUrl("thumb", g.cover)} style={{ transform: `rotate(${g.cover.rotation}deg)` }} alt="" loading="lazy" /></Blur>}</span>
              <span>
                <strong>{g.title}</strong>
                <span className="sub">
                  {plural(g.photo_count, "photo")} · {filterText(g.filters)}
                  {g.pending_takedowns > 0 && ` · ${plural(g.pending_takedowns, "removal request")}`}
                  {g.open_suggestions > 0 && ` · ${plural(g.open_suggestions, "suggestion")}`}
                </span>
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function GalleryPage({ id }: { id: string }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  const [sharing, setSharing] = useState(false);
  const load = useCallback(() => {
    api<Detail>("GET", `/api/galleries/${id}`).then(setD).catch((e) => setError(`Could not load this gallery (${e.message})`));
  }, [id]);
  useEffect(load, [load]);
  const run = async (what: string, f: () => Promise<unknown>) => {
    try { await f(); load(); } catch (e) { setError(`${what} (${(e as Error).message})`); }
  };
  if (!d) return <main className="page">{error ? <p className="error">{error}</p> : <p className="empty">Loading…</p>}</main>;
  const out = d.photos.filter((p) => p.egress !== "allowed").length;
  const rename = () => {
    const t = prompt("Gallery name", d.gallery.title)?.trim();
    if (t) run("Could not rename", () => api("PATCH", `/api/galleries/${id}`, { title: t }));
  };
  const remove = () => {
    if (confirm(`Delete the gallery "${d.gallery.title}"? Its links stop working. The photos stay in the vault.`))
      run("Could not delete", async () => { await api("DELETE", `/api/galleries/${id}`); location.hash = "#/albums"; });
  };

  return (
    <main className="page">
      <p><a href="#/albums">← Albums</a></p>
      <h2>{d.gallery.title}</h2>
      <p className="sub">{plural(d.photos.length, "photo")} · {filterText(d.gallery.filters)}{out > 0 && ` · ${out} won't go out in a link yet`}</p>
      {error && <p className="error">{error}</p>}
      <div className="tools">
        <button className="big primary" disabled={!d.photos.length} onClick={() => setSharing(true)}>Publish link</button>
        <button className="big" onClick={rename}>Rename</button>
        <button className="big danger" onClick={remove}>Delete</button>
      </div>

      {d.takedowns.length > 0 && (
        <section className="card">
          <h3>Taken out by a viewer</h3>
          <p className="hint">Someone viewing the link said they're in these and took them out. They stay out until you put them back.</p>
          <ul className="list reviewlist">
            {d.takedowns.map((t) => (
              <li key={t.id}>
                <a href={`#/photo/${t.photo.id}`}><Blur on={!!t.photo.sensitive} box><img className="rthumb" src={imgUrl("thumb", t.photo)} style={{ transform: `rotate(${t.photo.rotation}deg)` }} alt="" /></Blur></a>
                <div>
                  <span className="sub">{day(t.requested_at)}{t.reason ? `: "${t.reason}"` : ""}{t.status === "kept" ? " · kept out" : ""}</span>
                  <div className="row">
                    {t.status === "pending" && <button className="big" onClick={() => run("Could not save", () => api("POST", `/api/galleries/${id}/takedowns/${t.id}`, { decision: "keep" }))}>Keep out</button>}
                    <button className="big" onClick={() => run("Could not save", () => api("POST", `/api/galleries/${id}/takedowns/${t.id}`, { decision: "restore" }))}>Put back</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {d.suggestions.length > 0 && (
        <section className="card">
          <h3>Suggestions from viewers</h3>
          <p className="hint">Check each one; fix the photo's details if it's right, then mark it done.</p>
          <ul className="list reviewlist">
            {d.suggestions.map((s) => (
              <li key={s.id}>
                <a href={`#/photo/${s.photo.id}`}><Blur on={!!s.photo.sensitive} box><img className="rthumb" src={imgUrl("thumb", s.photo)} style={{ transform: `rotate(${s.photo.rotation}deg)` }} alt="" /></Blur></a>
                <div>
                  <p>"{s.text}"</p>
                  <span className="sub">{day(s.created_at)}</span>
                  <div className="row">
                    <a className="big btnlink" href={`#/photo/${s.photo.id}`}>Open photo</a>
                    <button className="big" onClick={() => run("Could not save", () => api("POST", `/api/galleries/${id}/suggestions/${s.id}/done`))}>Done</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="grid strip">
        {d.photos.map((p) => (
          <button key={p.id} className="cell cap" onClick={() => { setPhotoList(d.photos.map((x) => x.id)); location.hash = `#/photo/${p.id}`; }} aria-label="Open photo">
            <TileBody p={p}>{p.egress !== "allowed" && <span className={"badge eg " + p.egress}>{p.egress === "blocked" ? "won't be shared" : "waiting for OK"}</span>}</TileBody>
          </button>
        ))}
      </div>
      {d.photos.length === 0 && <p className="empty">No photos match right now.</p>}
      {sharing && <ShareSheet target_type="album" target_id={`gallery:${id}`} title={d.gallery.title} readOnly onClose={() => setSharing(false)} />}
    </main>
  );
}
