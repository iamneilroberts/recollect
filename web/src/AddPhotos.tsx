import { useEffect, useState } from "react";
import { api, plural, type AlbumPhoto, type AlbumRow, type ImgInfo, type ListMeta } from "./api";
import { TileBody } from "./Details";
import { useSearch } from "./Search";

type Tile = ImgInfo & ListMeta;
type Source = { kind: "all" } | { kind: "batches" } | { kind: "albums" } | { kind: "batch" | "album"; id: string; title: string };

/** Pick photos from all photos, a batch or another album, and add them to a manual album. */
export function AddPhotos({ albumId }: { albumId: string }) {
  const [album, setAlbum] = useState<{ title: string; ids: Set<string> } | null>(null);
  const [src, setSrc] = useState<Source>({ kind: "all" });
  const [tiles, setTiles] = useState<Tile[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [batches, setBatches] = useState<{ id: string; title: string; photo_count: number }[]>([]);
  const [albums, setAlbums] = useState<AlbumRow[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const back = () => { location.hash = `#/album/${albumId}`; };

  useEffect(() => {
    api<{ album: { title: string }; photos: AlbumPhoto[] }>("GET", `/api/albums/${albumId}`)
      .then((r) => setAlbum({ title: r.album.title, ids: new Set(r.photos.map((p) => p.id)) }))
      .catch((e) => setError(`Could not load the album (${e.message})`));
  }, [albumId]);

  useEffect(() => {
    setTiles(null);
    setNext(null);
    setError("");
    const fail = (e: Error) => setError(`Could not load photos (${e.message})`);
    if (src.kind === "all") {
      api<{ photos: Tile[]; next: string | null }>("GET", "/api/photos?limit=200").then((r) => { setTiles(r.photos); setNext(r.next); }).catch(fail);
    } else if (src.kind === "batches") {
      api<{ batches: { id: string; title: string; photo_count: number }[] }>("GET", "/api/batches").then((r) => setBatches(r.batches.filter((b) => b.photo_count > 0))).catch(fail);
    } else if (src.kind === "albums") {
      api<{ albums: AlbumRow[] }>("GET", "/api/albums").then((r) => setAlbums(r.albums.filter((a) => a.kind === "manual" && a.id !== albumId && a.photo_count > 0))).catch(fail);
    } else if (src.kind === "batch") {
      api<{ photos: (Tile & { back_of?: string | null })[] }>("GET", `/api/batches/${src.id}/photos`).then((r) => setTiles(r.photos.filter((p) => !p.back_of))).catch(fail);
    } else {
      api<{ photos: AlbumPhoto[] }>("GET", `/api/albums/${src.id}`).then((r) => setTiles(r.photos)).catch(fail);
    }
  }, [src, albumId]);

  async function more() {
    if (!next) return;
    try {
      const r = await api<{ photos: Tile[]; next: string | null }>("GET", `/api/photos?limit=200&before=${encodeURIComponent(next)}`);
      setTiles((t) => [...(t ?? []), ...r.photos]);
      setNext(r.next);
    } catch (e) {
      setError(`Could not load more (${(e as Error).message})`);
    }
  }

  async function add() {
    setBusy(true);
    try {
      const r = await api<{ count: number }>("POST", `/api/albums/${albumId}/photos`, { photo_ids: [...picked] });
      sessionStorage.setItem("albumNote", `Added ${plural(r.count ?? picked.size, "photo")}.`);
      back();
    } catch (e) {
      setError(`Could not add (${(e as Error).message})`);
      setBusy(false);
    }
  }

  const s = useSearch();
  const inAlbum = album?.ids ?? new Set<string>();
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const shown = src.kind === "all" && s.hits ? s.hits : tiles;
  const open = (shown ?? []).filter((t) => !inAlbum.has(t.id));
  const allOn = open.length > 0 && open.every((t) => picked.has(t.id));
  const top = src.kind === "batch" ? "batches" : src.kind === "album" ? "albums" : src.kind;

  return (
    <main className="page addphotos">
      <p><a href={`#/album/${albumId}`}>← {album?.title ?? "Album"}</a></p>
      <h2>Add photos</h2>
      <div className="tabs" role="tablist">
        {(["all", "batches", "albums"] as const).map((k) => (
          <button key={k} role="tab" aria-selected={top === k} className={"big" + (top === k ? " on" : "")} onClick={() => setSrc({ kind: k })}>
            {k === "all" ? "All photos" : k === "batches" ? "Batches" : "Albums"}
          </button>
        ))}
      </div>
      {error && <p className="error">{error}</p>}

      {src.kind === "batches" && (
        <ul className="list">
          {batches.map((b) => (
            <li key={b.id}><button className="rowbtn" onClick={() => setSrc({ kind: "batch", id: b.id, title: b.title })}><strong>{b.title}</strong> <span className="sub">{plural(b.photo_count, "photo")}</span></button></li>
          ))}
        </ul>
      )}
      {src.kind === "albums" && (
        <ul className="list">
          {albums.length === 0 && <li className="empty">No other albums with photos.</li>}
          {albums.map((a) => (
            <li key={a.id}><button className="rowbtn" onClick={() => setSrc({ kind: "album", id: a.id, title: a.title })}><strong>{a.title}</strong> <span className="sub">{plural(a.photo_count, "photo")}</span></button></li>
          ))}
        </ul>
      )}

      {(src.kind === "all" || src.kind === "batch" || src.kind === "album") && (
        <>
          {(src.kind === "batch" || src.kind === "album") && (
            <p><button className="linkbtn" onClick={() => setSrc({ kind: src.kind === "batch" ? "batches" : "albums" })}>← {src.kind === "batch" ? "Batches" : "Albums"}</button> · <strong>{src.title}</strong></p>
          )}
          {src.kind === "all" && s.box}
          {shown === null ? <p className="empty">Loading…</p> : (
            <>
              {open.length > 0 && (
                <button className="big" onClick={() => setPicked((s) => { const n = new Set(s); open.forEach((t) => (allOn ? n.delete(t.id) : n.add(t.id))); return n; })}>
                  {allOn ? "Unselect these" : `Select all ${open.length}`}
                </button>
              )}
              <div className="grid strip">
                {shown.map((t) => {
                  const there = inAlbum.has(t.id);
                  return (
                    <button
                      key={t.id}
                      className={"cell cap" + (picked.has(t.id) ? " picked" : "") + (there ? " inalbum" : "")}
                      disabled={there}
                      onClick={() => toggle(t.id)}
                      aria-label={there ? "Already in this album" : "Select photo"}
                      aria-pressed={picked.has(t.id)}
                    >
                      <TileBody p={t}>{there && <span className="badge eg">in album</span>}</TileBody>
                    </button>
                  );
                })}
              </div>
              {src.kind === "all" && next && !s.searching && <button className="big" onClick={more}>Load more</button>}
              {shown.length === 0 && <p className="empty">{s.searching && src.kind === "all" ? "No photos match." : "No photos here."}</p>}
            </>
          )}
        </>
      )}

      <div className="addbar">
        <button className="big" onClick={back}>Cancel</button>
        <button className="big primary" disabled={!picked.size || busy} onClick={add}>
          {busy ? "Adding…" : picked.size ? `Add ${plural(picked.size, "photo")}` : "Pick photos"}
        </button>
      </div>
    </main>
  );
}
