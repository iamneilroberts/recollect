import { useCallback, useEffect, useState } from "react";
import { api, day, imgUrl, plural, setPhotoList, type AlbumPhoto, type AlbumRow, type Share } from "./api";
import { TileBody } from "./Details";
import { useSelection } from "./Move";
import { useSearch } from "./Search";
import { Blur } from "./Sensitive";
import { SlideshowButton } from "./Slideshow";
import { ZipButton } from "./Zip";
import { GalleryList } from "./Galleries";
import { ShareVisitorComments } from "./VisitorComments";

export function Albums() {
  const [albums, setAlbums] = useState<AlbumRow[] | null>(null);
  const [error, setError] = useState("");
  const [title, setTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const [admin, setAdmin] = useState(false);
  const [made, setMade] = useState("");

  useEffect(() => {
    api<{ role: string }>("GET", "/api/me").then((r) => setAdmin(r.role === "admin")).catch(() => {});
    api<{ albums: AlbumRow[] }>("GET", "/api/albums").then((r) => setAlbums(r.albums)).catch((e) => setError(`Could not load albums (${e.message})`));
  }, []);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const r = await api<{ album: { id: string } }>("POST", "/api/albums", { title: title.trim() });
      location.hash = `#/album/${r.album.id}`;
    } catch (e2) {
      setError(`Could not make the album (${(e2 as Error).message})`);
    }
  }

  return (
    <main className="page">
      <h2>Albums</h2>
      <p className="hint">Every batch is an album. Make your own to share a few photos.</p>
      {!adding ? (
        <button className="big primary" onClick={() => setAdding(true)}>New album</button>
      ) : (
        <form className="card stack" onSubmit={create}>
          <label>Album name<input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} autoFocus /></label>
          <div className="row">
            <button className="big primary" disabled={!title.trim()}>Make album</button>
            <button type="button" className="big" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      )}
      {admin && (
        <button className="big" onClick={async () => {
          try { const r = await api<{ queued: boolean }>("POST", "/api/memories/refresh"); setMade(r.queued ? "Queued: new memories will appear after the homelab builds them." : "Nothing new to make right now."); }
          catch (e2) { setError(`Could not start it (${(e2 as Error).message})`); }
        }}>Make new memories</button>
      )}
      {made && <p className="note">{made}</p>}
      {error && <p className="error">{error}</p>}
      {albums && albums.length === 0 && <p className="empty">No albums yet.</p>}
      <ul className="list albums">
        {albums?.map((a) => (
          <li key={a.id}>
            <a href={`#/album/${a.id}`}>
              <span className="cthumb">{a.cover && <Blur on={a.cover.sensitive}><img src={imgUrl("thumb", a.cover)} style={{ transform: `rotate(${a.cover.rotation}deg)` }} alt="" loading="lazy" /></Blur>}</span>
              <span>
                <strong>{a.title}</strong>
                <span className="sub">{plural(a.photo_count, "photo")} · {a.kind === "batch" ? "batch" : a.kind === "memory" ? "memory" : "your album"}</span>
              </span>
            </a>
          </li>
        ))}
      </ul>
      <GalleryList />
    </main>
  );
}

const MARK = { blocked: "won't be shared", pending: "waiting for OK" } as const;

export function Album({ id }: { id: string }) {
  const [d, setD] = useState<{ album: { id: string; title: string; kind: "batch" | "manual" | "memory"; batch_id: string | null; intro?: string | null }; photos: AlbumPhoto[] } | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [admin, setAdmin] = useState(false);
  const sel = useSelection();
  const search = useSearch();

  const load = useCallback(async () => {
    try {
      setD(await api("GET", `/api/albums/${id}`));
      setError("");
    } catch (e) {
      setError(`Could not load this album (${(e as Error).message})`);
    }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { api<{ role: string }>("GET", "/api/me").then((r) => setAdmin(r.role === "admin")).catch(() => {}); }, []);
  useEffect(() => { const n = sessionStorage.getItem("albumNote"); if (n) { setNote(n); sessionStorage.removeItem("albumNote"); } }, []);

  if (!d) return <main className="page">{error ? <p className="error">{error}</p> : <p className="empty">Loading…</p>}</main>;
  const manual = d.album.kind === "manual";
  const hitIds = new Set((search.hits ?? []).map((h) => h.id));
  const view = search.hits ? d.photos.filter((p) => hitIds.has(p.id)) : d.photos;
  const out = d.photos.filter((p) => p.egress !== "allowed").length;

  const run = async (what: string, f: () => Promise<unknown>) => {
    try { await f(); } catch (e) { setError(`${what} (${(e as Error).message})`); }
  };
  const rename = () => run("Could not rename", async () => {
    await api("PATCH", `/api/albums/${id}`, { title: renaming!.trim() });
    setRenaming(null);
    await load();
  });
  const remove = () => run("Could not delete", async () => {
    if (!confirm(`Delete the album "${d.album.title}"? Its share links stop working. The photos stay in the vault.`)) return;
    await api("DELETE", `/api/albums/${id}`);
    location.hash = "#/albums";
  });
  const removeMemory = () => run("Could not remove", async () => {
    if (!confirm(`Remove the memory "${d.album.title}"? The photos stay in the vault.`)) return;
    await api("DELETE", `/api/albums/${id}`);
    location.hash = "#/albums";
  });
  const takeOut = () => run("Could not remove", async () => {
    const ids = [...sel.picked];
    const r = await api<{ count: number }>("POST", `/api/albums/${id}/photos`, { photo_ids: ids, remove: true });
    sel.stop();
    setNote(`Removed ${plural(r.count ?? ids.length, "photo")} from this album.`);
    await load();
  });

  return (
    <main className="page">
      <p><a href="#/albums">← Albums</a></p>
      {renaming === null ? (
        <h2>{d.album.title}</h2>
      ) : (
        <form className="row" onSubmit={(e) => { e.preventDefault(); rename(); }}>
          <input aria-label="Album name" value={renaming} onChange={(e) => setRenaming(e.target.value)} required maxLength={200} autoFocus />
          <button className="big primary" disabled={!renaming.trim()}>Save</button>
          <button type="button" className="big" onClick={() => setRenaming(null)}>Cancel</button>
        </form>
      )}
      <p className="sub">
        {plural(d.photos.length, "photo")}
        {out > 0 && ` · ${out} won't go out in a link yet`}
        {d.album.kind === "batch" && d.album.batch_id && <> · <a href={`#/batches/${d.album.batch_id}`}>open the batch</a></>}
      </p>
      {d.album.kind === "memory" && (
        <>
          {d.album.intro && <p>{d.album.intro}</p>}
          <p className="hint">Made automatically from what the family has written about these photos. Only family members signed in can see it.</p>
        </>
      )}
      {error && <p className="error">{error}</p>}
      {d.photos.length > 0 && search.bar(null, search.searching ? `${view.length} of ${d.photos.length}` : undefined)}
      {!sel.on ? (
        <div className="tools">
          <button className="big primary" disabled={!d.photos.length} onClick={() => setSharing(true)}>Share</button>
          {d.photos.length > 0 && <SlideshowButton source={{ album: d.album.id }} />}
          {d.photos.length > 0 && <a className="big btnlink" href={`#/album/${id}/layouts`}>Print and collage</a>}
          {d.photos.length > 0 && <ZipButton source={{ album: d.album.id }} label="Download album" />}
          {manual && <a className="big btnlink" href={`#/album/${id}/add`}>+ Add photos</a>}
          {manual && <button className="big" disabled={!d.photos.length} onClick={() => sel.setOn(true)}>Select</button>}
          {manual && <button className="big" onClick={() => setRenaming(d.album.title)}>Rename</button>}
          {manual && <button className="big danger" onClick={remove}>Delete</button>}
          {d.album.kind === "memory" && admin && <button className="big danger" onClick={removeMemory}>Remove this memory</button>}
        </div>
      ) : (
        <div className="tools selecting">
          <span>{sel.picked.size} selected</span>
          <button className="big" onClick={() => sel.setPicked(new Set(view.map((p) => p.id)))}>Select all</button>
          <button className="big" onClick={sel.stop}>Cancel</button>
          <button className="big danger" disabled={!sel.picked.size} onClick={takeOut}>Remove from album</button>
        </div>
      )}
      {note && <p className="note">{note}</p>}
      <div className="grid strip">
        {view.map((p) => (
          <button
            key={p.id}
            className={"cell cap" + (sel.picked.has(p.id) ? " picked" : "")}
            onClick={() => { if (sel.on) return sel.toggle(p.id); setPhotoList(view.map((x) => x.id)); location.hash = `#/photo/${p.id}`; }}
            aria-label={sel.on ? "Select photo" : "Open photo"}
            aria-pressed={sel.on ? sel.picked.has(p.id) : undefined}
          >
            <TileBody p={p}>{p.egress !== "allowed" && <span className={"badge eg " + p.egress}>{MARK[p.egress]}</span>}</TileBody>
          </button>
        ))}
      </div>
      {d.photos.length === 0 && <p className="empty">{manual ? "No photos yet. Tap + Add photos, or in the Gallery or a batch tap Select, pick photos, then Add to album." : "No photos in this batch."}</p>}
      {sharing && <ShareSheet target_type="album" target_id={d.album.id} title={d.album.title} onClose={() => setSharing(false)} />}
    </main>
  );
}

/** Pick an album (or make one) and add the given photos to it. */
export function AlbumBar({ ids, onDone }: { ids: string[]; onDone: (note: string) => void }) {
  const [albums, setAlbums] = useState<AlbumRow[]>([]);
  const [to, setTo] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ albums: AlbumRow[] }>("GET", "/api/albums")
      .then((r) => setAlbums(r.albums.filter((a) => a.kind === "manual")))
      .catch((e) => setError(`Could not load albums (${e.message})`));
  }, []);

  async function add() {
    setBusy(true);
    setError("");
    try {
      if (to === "new") {
        await api("POST", "/api/albums", { title: title.trim(), photo_ids: ids });
        onDone(`Made the album ${title.trim()} with ${plural(ids.length, "photo")}.`);
      } else {
        const r = await api<{ count: number }>("POST", `/api/albums/${to}/photos`, { photo_ids: ids });
        onDone(`Added ${plural(r.count ?? ids.length, "photo")} to ${albums.find((a) => a.id === to)?.title ?? "the album"}.`);
      }
      setTo("");
      setTitle("");
    } catch (e) {
      setError(`Could not add (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="movebar" onClick={(e) => e.stopPropagation()}>
      <select aria-label="Add to album" value={to} onChange={(e) => setTo(e.target.value)}>
        <option value="">Add to album…</option>
        {albums.map((a) => <option key={a.id} value={a.id}>{a.title}</option>)}
        <option value="new">+ New album</option>
      </select>
      {to === "new" && <input className="albname" aria-label="New album name" placeholder="Album name" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />}
      <button className="big primary" disabled={!to || !ids.length || busy || (to === "new" && !title.trim())} onClick={add}>
        {busy ? "Adding…" : "Add"}
      </button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

const shareState = (s: Share) => (s.revoked_at ? "Revoked" : s.expires_at < Date.now() ? "Expired" : `Works until ${day(s.expires_at)}`);

/** Make a link for an album or one photo, and list (and turn off) the links already made for it. */
export function ShareSheet({ target_type, target_id, title, onClose, readOnly = false }: { target_type: "album" | "photo"; target_id: string; title: string; onClose: () => void; readOnly?: boolean }) {
  const [days, setDays] = useState(30);
  const [download, setDownload] = useState(false);
  const [comments, setComments] = useState(true);
  const [url, setUrl] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [shares, setShares] = useState<Share[] | null>(null);

  const load = useCallback(() => {
    api<{ shares: Share[] }>("GET", `/api/shares?target_type=${target_type}&target_id=${encodeURIComponent(target_id)}`)
      .then((r) => setShares(r.shares))
      .catch((e) => setError(`Could not load links (${e.message})`));
  }, [target_type, target_id]);
  useEffect(load, [load]);

  async function create() {
    setBusy(true);
    setError("");
    try {
      const r = await api<{ share: Share; url: string }>("POST", "/api/shares", { target_type, target_id, expires_days: days, allow_download: download, allow_comments: comments });
      setUrl(r.url);
      setMsg("");
      load();
    } catch (e) {
      setError(`Could not make a link (${(e as Error).message})`);
    } finally {
      setBusy(false);
    }
  }
  async function send() {
    if (navigator.share) {
      try { await navigator.share({ title, url }); } catch { /* the person closed the share sheet */ }
      return;
    }
    copy();
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setMsg("Link copied.");
    } catch {
      setMsg("Could not copy. Press and hold the link to copy it.");
    }
  }
  async function revoke(s: Share) {
    if (!confirm("Revoke this link? Anyone who has it can no longer open it.")) return;
    try {
      await api("POST", `/api/shares/${s.id}/revoke`);
      load();
    } catch (e) {
      setError(`Could not revoke (${(e as Error).message})`);
    }
  }

  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-label="Share" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <div>
            <strong>Share {readOnly ? "this gallery" : target_type === "album" ? "this album" : "this photo"}</strong>
            <p className="sub">{title}</p>
          </div>
          <button className="close-x" onClick={onClose} aria-label="Close">×</button>
        </div>
        {error && <p className="error">{error}</p>}
        {!url ? (
          <div className="stack">
            <span className="dlabel">Link works for</span>
            <div className="chips">
              {[7, 30, 90].map((n) => (
                <button type="button" key={n} className={"chip" + (days === n ? " on" : "")} aria-pressed={days === n} onClick={() => setDays(n)}>{n} days</button>
              ))}
            </div>
            {readOnly ? <p className="sub">Viewers can look, suggest a correction, or take out a photo they're in. No downloads.</p>
              : <label className="check"><input type="checkbox" checked={download} onChange={(e) => setDownload(e.target.checked)} /> Allow download of originals</label>}
            <label className="check"><input type="checkbox" checked={comments} onChange={(e) => setComments(e.target.checked)} /> Visitors can leave a comment (only the family sees it)</label>
            <p className="sub">Photos with someone who said never, or still waiting for an OK, are left out.</p>
            <button className="big primary" disabled={busy} onClick={create}>{busy ? "Making link…" : "Create link"}</button>
          </div>
        ) : (
          <div className="stack">
            <input readOnly value={url} aria-label="Share link" onFocus={(e) => e.currentTarget.select()} />
            <div className="row">
              <button className="big primary" onClick={send}>Share</button>
              <button className="big" onClick={copy}>Copy</button>
            </div>
            {msg && <p className="hint">{msg}</p>}
            <p className="sub">Save or send it now: the app can't show this link again. Photos with someone who said never, or still waiting for an OK, are left out.</p>
            <button className="big" onClick={() => setUrl("")}>Make another link</button>
          </div>
        )}
        {shares && shares.length > 0 && (
          <>
            <h4>Links already made</h4>
            <ul className="shares">
              {shares.map((s) => {
                const live = !s.revoked_at && s.expires_at >= Date.now();
                return (
                  <li key={s.id} className={live ? "" : "off"}>
                    <div>
                      <strong>{shareState(s)}</strong>
                      <span className="sub">
                        {s.visible} shown{s.pending ? ` · ${s.pending} waiting for OK` : ""}{s.blocked ? ` · ${s.blocked} left out` : ""}
                      </span>
                      <span className="sub">
                        Made {day(s.created_at)}{s.created_by ? ` by ${s.created_by}` : ""} · {plural(s.view_count, "view")}{s.allow_download ? " · downloads on" : ""}
                      </span>
                    </div>
                    {live && <button className="big danger" onClick={() => revoke(s)}>Revoke</button>}
                    {(live || s.visitor_comments > 0) && <ShareVisitorComments s={s} live={live} onChanged={load} />}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
