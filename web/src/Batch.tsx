import { useCallback, useEffect, useState } from "react";
import { api, imgUrl, recheck, setPhotoList, useHash, usePoll, type Batch as B, type BatchPhoto, type Priors } from "./api";
import { RedoCopies } from "./RedoCopies";
import { dateText, TileBody } from "./Details";
import { NoteLine, SelectTools, useSelection, type Note } from "./Move";
import { NoteBox } from "./Note";
import { RememberBox } from "./Remember";
import { UploadBox } from "./Upload";
import { ScanIntoToggle } from "./Station";
import { Blur } from "./Sensitive";
import { appendText, MicButton } from "./Dictation";
import { MediaSelect, SuggestedBacks } from "./Ingest";
import { ScannerPanel, scannerCommand, useScanner } from "./Scanner";
import { BatchGoals } from "./Goals";

const emptyPriors: Priors = { people: [], place: null, date_earliest: null, date_latest: null, event: null };
const nn = (s: string) => (s.trim() === "" ? null : s.trim());
type Tab = "photos" | "scan" | "about";
const TABS: [Tab, string][] = [["photos", "Photos"], ["scan", "Scan"], ["about", "About"]];

export function Batch({ id }: { id: string }) {
  const [batch, setBatch] = useState<B | null>(null);
  const [error, setError] = useState("");
  const [title, setTitle] = useState("");
  const [context, setContext] = useState("");
  const [source, setSource] = useState("");
  const [media, setMedia] = useState("print");
  const [priors, setPriors] = useState<Priors>(emptyPriors);
  const [dirty, setDirty] = useState(false);
  const [photos, setPhotos] = useState<BatchPhoto[]>([]);
  const [noteId, setNoteId] = useState<string | null>(null);
  const [undo, setUndo] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const sel = useSelection();
  const [note, setNote] = useState<Note>("");
  const scanner = useScanner();
  // #23: the tab is in the URL (?tab=scan); without one, the page opens on Scan while scanning is on, else on Photos
  const asked = new URLSearchParams(useHash().split("?")[1] ?? "").get("tab") as Tab | null;
  const [first, setFirst] = useState<Tab | null>(null);

  // write the opening tab into the URL once, so a reload keeps it (Unsorted has no tabs)
  useEffect(() => {
    if (first && !asked && id !== "unsorted") history.replaceState(null, "", `#/batches/${id}?tab=${first}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [first]);

  const fail = (what: string) => (e: Error) => setError(`${what} (${e.message})`);

  const load = useCallback(
    async (force: boolean) => {
      try {
        const b = await api<B>("GET", `/api/batches/${id}`);
        setBatch(b);
        setError("");
        setFirst((t) => t ?? (b.active ? "scan" : "photos"));
        if (force) {
          setTitle(b.title);
          setContext(b.context);
          setSource(b.physical_source ?? "");
          setMedia(b.media ?? "print");
        }
        setPriors((old) => (force || !dirty ? (b.priors ?? emptyPriors) : old));
        if (force) setDirty(false);
      } catch (e) {
        fail("Could not load this batch")(e as Error);
      }
    },
    [id, dirty],
  );

  const loadPhotos = useCallback(async () => {
    try {
      setPhotos((await api<{ photos: BatchPhoto[] }>("GET", `/api/batches/${id}/photos`)).photos);
    } catch {}
  }, [id]);

  useEffect(() => {
    load(true);
    loadPhotos();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const parsing = batch?.priors_status === "parsing";
  usePoll(() => load(false), 2000, parsing);
  usePoll(loadPhotos, 2000, !!batch?.active);

  // When parsing finishes, show the new result even if the form was touched meanwhile.
  const [wasParsing, setWasParsing] = useState(false);
  useEffect(() => {
    if (wasParsing && !parsing) load(true);
    setWasParsing(parsing);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsing]);

  async function saveDetails() {
    try {
      await api("PATCH", `/api/batches/${id}`, { title: title.trim(), context, physical_source: nn(source), media });
      setMsg("Saved.");
      await load(false);
    } catch (e) {
      fail("Could not save")(e as Error);
    }
  }
  async function savePriors() {
    try {
      const clean: Priors = {
        ...priors,
        people: priors.people.filter((p) => p.name.trim()).map((p) => ({ name: p.name.trim(), relation: nn(p.relation ?? "") })),
        event: nn(priors.event ?? ""),
        date_earliest: nn(priors.date_earliest ?? ""),
        date_latest: nn(priors.date_latest ?? ""),
        place: priors.place && Object.values(priors.place).some((v) => v && String(v).trim()) ? priors.place : null,
      };
      await api("PATCH", `/api/batches/${id}`, { priors: clean });
      setMsg("Saved.");
      await load(true);
    } catch (e) {
      fail("Could not save what we know")(e as Error);
    }
  }
  async function reparse() {
    try {
      await api("POST", `/api/batches/${id}/parse`);
      setDirty(false);
      await load(false);
    } catch (e) {
      fail("Could not start reading again")(e as Error);
    }
  }
  async function toggle(on: boolean) {
    try {
      await api("POST", `/api/batches/${id}/${on ? "start" : "stop"}`);
      // with scanner control on the homelab (#2), the scan loop follows: on to scan into this batch, off after
      const st = scanner.view?.station;
      if (st?.online && (st.loop === "running") !== on) await scannerCommand({ command: on ? "start" : "stop" }).catch(() => {});
      scanner.reload();
      await load(false);
      await loadPhotos();
    } catch (e) {
      fail("Could not change scanning")(e as Error);
    }
  }
  async function patchPhoto(pid: string, body: object) {
    try {
      await api("PATCH", `/api/photos/${pid}`, body);
      await loadPhotos();
    } catch (e) {
      fail("Could not change that photo")(e as Error);
    }
  }

  const editPriors = (f: (p: Priors) => Priors) => {
    setPriors(f);
    setDirty(true);
    setMsg("");
  };
  const place = priors.place ?? {};
  const setPlace = (k: string, v: string) => editPriors((p) => ({ ...p, place: { ...(p.place ?? {}), [k]: v } }));

  const shown = photos.filter((p) => !p.back_of);
  const hasBack = new Set(photos.filter((p) => p.back_of).map((p) => p.back_of));
  const newest = photos[0];
  // the note box stays on the photo being typed about, even if a newer scan arrives before Save
  const notePhoto = photos.find((p) => p.id === noteId) ?? newest;
  const previous = photos.slice(1).find((p) => !p.back_of);

  if (!batch) return <main className="page">{error ? <p className="error">{error}</p> : <p className="empty">Loading…</p>}</main>;
  const isUnsorted = batch.id === "unsorted";
  // Unsorted has no scanning and no About, so it shows its photos without tabs
  const tab: Tab = isUnsorted ? "photos" : asked && TABS.some(([k]) => k === asked) ? asked : first ?? "photos";
  const tabHref = (t: Tab) => `#/batches/${batch.id}?tab=${t}`;
  const pl = batch.priors?.place;
  const known = [
    [pl?.city || pl?.name, pl?.state].filter(Boolean).join(", "),
    dateText(batch.priors?.date_earliest, batch.priors?.date_latest),
    batch.priors?.event,
    (batch.priors?.people ?? []).map((p) => (p.relation ? `${p.name} (${p.relation})` : p.name)).join(", "),
  ].filter(Boolean).join(" · ");

  return (
    <main className="page">
      <p>
        <a href="#/batches">← All batches</a>
      </p>
      {error && <p className="error">{error}</p>}
      <h2>{batch.title}</h2>
      <p><a href={`#/voice?batch=${batch.id}`}>Review by voice →</a></p>

      {!isUnsorted && (
        <nav className="seg" aria-label="Batch">
          {TABS.map(([k, label]) => (
            <a key={k} href={tabHref(k)} className={k === tab ? "on" : ""} aria-current={k === tab ? "page" : undefined}>{label}</a>
          ))}
        </nav>
      )}
      {isUnsorted && <BatchGoals batchId={batch.id} />}

      {tab === "scan" && (
        <>
          <section className={"card scanbar" + (batch.active ? " on" : "")}>
            {batch.active ? (
              <>
                <p>
                  <span className="dot" /> <strong>Scanning is on.</strong> New scans go into this batch.
                </p>
                <button className="big" onClick={() => toggle(false)}>
                  Stop scanning
                </button>
              </>
            ) : (
              <>
                <p>Scanning is off for this batch. Press the button, then scan your prints.</p>
                <button className="big primary" onClick={() => toggle(true)}>
                  Start scanning
                </button>
              </>
            )}
            <ScannerPanel view={scanner.view} reload={scanner.reload} />
          </section>
          {newest && batch.active && (
            <div className="card actions">
              <p className="sub">Latest scan</p>
              <Blur key={newest.id} box on={newest.sensitive}><img className="latest" src={imgUrl("thumb", newest)} style={{ transform: `rotate(${newest.rotation}deg)` }} alt="" /></Blur>
              <div className="row scanacts">
                <button className="big" onClick={() => patchPhoto(newest.id, { rotation: (newest.rotation + 90) % 360 })}>
                  ↻ Rotate
                </button>
                {newest.back_of ? (
                  <button className="big" onClick={() => patchPhoto(newest.id, { back_of: null })} title={newest.back_auto ? "It looked like the back of the scan before it, so they were paired" : undefined}>
                    Not a back
                  </button>
                ) : (
                  <button className="big" disabled={!previous} onClick={() => previous && patchPhoto(newest.id, { back_of: previous.id })}>
                    Back of previous
                  </button>
                )}
                <button
                  className="big danger"
                  onClick={async () => {
                    await patchPhoto(newest.id, { discarded: true });
                    setUndo(newest.id);
                  }}
                >
                  Discard
                </button>
              </div>
              <NoteBox
                key={notePhoto.id}
                photoId={notePhoto.id}
                note={notePhoto.note}
                status={notePhoto.note_status}
                label={notePhoto.id === newest.id ? undefined : `Note about scan ${notePhoto.seq} (a newer scan arrived)`}
                onEdit={() => setNoteId(notePhoto.id)}
                onSaved={() => { setNoteId(null); loadPhotos(); }}
              />
            </div>
          )}
          {undo && (
            <p className="undo">
              Photo discarded.{" "}
              <button
                className="big"
                onClick={async () => {
                  await patchPhoto(undo, { discarded: false });
                  setUndo(null);
                }}
              >
                Undo
              </button>
            </p>
          )}
          {batch.active && (
            <section className="card">
              <p className="topline">
                {parsing ? "Reading your description…" : known || "Nothing about this batch yet."}{" "}
                <a href={tabHref("about")}>Edit</a>
              </p>
            </section>
          )}
          <ScanIntoToggle batchId={batch.id} />
          <UploadBox batchId={batch.id} onAdded={loadPhotos} />
          <p><a className="big btnlink" href={`#/batches/${batch.id}/capture`}>Take photos of prints with this phone's camera</a></p>
        </>
      )}

      {tab === "photos" && (
        <section>
          <SelectTools
            sel={sel}
            photos={shown}
            exclude={batch.id}
            onMoved={(n) => {
              setNote(n);
              loadPhotos();
            }}
          >
            {shown.length > 0 && (
              <button className="big" onClick={async () => { setNote(await recheck({ batch_id: batch.id })); loadPhotos(); }}>
                Re-check this batch
              </button>
            )}
          </SelectTools>
          <NoteLine note={note} set={(n) => { setNote(n); loadPhotos(); }} />
          <SuggestedBacks photos={photos} onChanged={loadPhotos} />
          <div className="grid strip">
            {shown.map((p) =>
              sel.on ? (
                <button
                  key={p.id}
                  className={"cell cap" + (sel.picked.has(p.id) ? " picked" : "")}
                  onClick={(e) => sel.click(p.id, shown.map((x) => x.id), e.shiftKey)}
                  aria-label="Select photo"
                  aria-pressed={sel.picked.has(p.id)}
                  {...sel.hold(p.id)}
                >
                  <TileBody p={p}>
                    {hasBack.has(p.id) && <span className="badge">+ back</span>}
                    {!!p.unidentified_count && <span className="chip">{p.unidentified_count} to name</span>}
                  </TileBody>
                </button>
              ) : (
                <a key={p.id} className="cell cap" href={`#/photo/${p.id}`} aria-label="Open photo" onClick={() => setPhotoList(shown.map((x) => x.id))} {...sel.hold(p.id)}>
                  <TileBody p={p}>
                    {hasBack.has(p.id) && <span className="badge">+ back</span>}
                    {!!p.unidentified_count && <span className="chip">{p.unidentified_count} to name</span>}
                  </TileBody>
                </a>
              ),
            )}
          </div>
          {shown.length === 0 && <p className="empty">No scans yet.{!isUnsorted && <> <a href={tabHref("scan")}>Scan or upload some</a></>}</p>}
        </section>
      )}

      {!isUnsorted && (
        <div hidden={tab !== "about"}>
          <BatchGoals batchId={batch.id} />
          <RememberBox target_type="batch" target_id={batch.id} name="these photos" onApplied={() => { load(true); loadPhotos(); }} />
          <section className="card">
            <h3>About this batch</h3>
            <label>
              Name
              <input value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label>
              Tell us about these photos
              <textarea
                rows={4}
                value={context}
                onChange={(e) => setContext(e.target.value)}
                placeholder="me and my siblings at the house we lived in from 1972 to 1975 in Thornton, Arizona"
              />
            </label>
            <MicButton onText={(t) => setContext((c) => appendText(c, t))} />
            <label>
              Where the prints are kept
              <input value={source} onChange={(e) => setSource(e.target.value)} placeholder="Mom's blue album, box 3" />
            </label>
            <MediaSelect value={media} onChange={setMedia} note={photos.length ? "A change applies to photos added from now on; after saving you can redo the copies of the ones here." : undefined} />
            <RedoCopies batchId={id} media={batch?.media} />
            <button className="big" onClick={saveDetails} disabled={!title.trim()}>
              Save
            </button>
          </section>

          <section className="card">
            <h3>What we know from your description</h3>
            {parsing ? (
              <p className="quiet">Reading your description…</p>
            ) : (
              <>
                {batch.priors_status === "failed" && <p className="error">We couldn't read the description. You can fill this in yourself or try again.</p>}
                {batch.priors_status === "none" && <p className="hint">Add a description above and we'll fill this in.</p>}
                {batch.priors_status === "edited" && <p className="hint">You edited this, so we won't change it unless you ask.</p>}
                <h4>Who is in these photos</h4>
                {priors.people.map((p, i) => (
                  <div className="row person" key={i}>
                    <input
                      aria-label="Name"
                      placeholder="Name"
                      value={p.name}
                      onChange={(e) => editPriors((x) => ({ ...x, people: x.people.map((q, j) => (j === i ? { ...q, name: e.target.value } : q)) }))}
                    />
                    <input
                      aria-label="Who they are to you"
                      placeholder="Who they are to you"
                      value={p.relation ?? ""}
                      onChange={(e) => editPriors((x) => ({ ...x, people: x.people.map((q, j) => (j === i ? { ...q, relation: e.target.value } : q)) }))}
                    />
                    <button className="big" aria-label="Remove person" onClick={() => editPriors((x) => ({ ...x, people: x.people.filter((_, j) => j !== i) }))}>
                      ×
                    </button>
                  </div>
                ))}
                <button className="big" onClick={() => editPriors((x) => ({ ...x, people: [...x.people, { name: "", relation: null }] }))}>
                  + Add a person
                </button>
                <h4>Where</h4>
                <label>
                  Place
                  <input value={place.name ?? ""} onChange={(e) => setPlace("name", e.target.value)} placeholder="the house we lived in" />
                </label>
                <div className="row">
                  <label>
                    Town or city
                    <input value={place.city ?? ""} onChange={(e) => setPlace("city", e.target.value)} />
                  </label>
                  <label>
                    State
                    <input value={place.state ?? ""} onChange={(e) => setPlace("state", e.target.value)} />
                  </label>
                  <label>
                    Country
                    <input value={place.country ?? ""} onChange={(e) => setPlace("country", e.target.value)} />
                  </label>
                </div>
                <h4>When</h4>
                <div className="row">
                  <label>
                    Earliest
                    <input type="date" value={priors.date_earliest ?? ""} onChange={(e) => editPriors((x) => ({ ...x, date_earliest: e.target.value }))} />
                  </label>
                  <label>
                    Latest
                    <input type="date" value={priors.date_latest ?? ""} onChange={(e) => editPriors((x) => ({ ...x, date_latest: e.target.value }))} />
                  </label>
                </div>
                <label>
                  Occasion
                  <input value={priors.event ?? ""} onChange={(e) => editPriors((x) => ({ ...x, event: e.target.value }))} placeholder="Christmas, a birthday, a trip…" />
                </label>
                <div className="row">
                  <button className="big primary" onClick={savePriors}>
                    Save
                  </button>
                  <button className="big" onClick={reparse} disabled={!batch.context.trim()}>
                    Read my description again
                  </button>
                </div>
                {msg && <p className="hint">{msg}</p>}
              </>
            )}
          </section>
        </div>
      )}
    </main>
  );
}
