import { useCallback, useEffect, useRef, useState } from "react";
import { BackBox, CameraLine } from "./Ingest";
import { api, basisText, imgUrl, photoList, setPhotoList, usePoll, type Enrich, type Face, type Fix, type Pending, type PersonRow, type PhotoDetail, type Privacy, type Shown } from "./api";
import { FixedOvernight } from "./Overnight";
import { DetailsCard } from "./Details";
import { FaceCrop } from "./Faces";
import { MoveBar } from "./Move";
import { AlbumBar, ShareSheet } from "./Albums";
import { PhotoSharing } from "./Sharing";
import { AskFamily } from "./Ask";
import { CaptionBox, NoteBox } from "./Note";
import { PrivacyBadges, PrivacyControls } from "./Settings";
import { reviewQueue, setReviewQueue } from "./Review";
import { useKeys } from "./keys";
import { Blur } from "./Sensitive";
import { Comments } from "./Comments";
import { PhotoPets } from "./Pets";
import { RestoreCard } from "./Restore";

const RELATIONS = ["wife", "husband", "son", "daughter", "mother", "father", "sister", "brother", "grandmother", "grandfather", "aunt", "uncle", "cousin", "friend"];

/** Stored 0..1 box -> bounding box on screen (0..1 of the rotated picture), for a clockwise CSS rotation. */
function shown(f: Face, rot: number) {
  const pts = [[f.x, f.y], [f.x + f.w, f.y], [f.x, f.y + f.h], [f.x + f.w, f.y + f.h]].map(([x, y]) =>
    rot === 90 ? [1 - y, x] : rot === 180 ? [1 - x, 1 - y] : rot === 270 ? [y, 1 - x] : [x, y],
  );
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { left: Math.min(...xs), right: Math.max(...xs), bottom: Math.max(...ys) };
}

/** Face boxes stay hidden unless asked for; the choice holds while swiping between photos (until reload). */
let facesOn = false;

type M3 = { shown: Record<string, Shown>; pending: Pending[]; enrich?: Enrich; fixes?: Fix[] };
type Loaded = { photo: PhotoDetail; m3: M3 };
// Photos already fetched (and the natural size of their web image), so a swipe shows the next photo at once
// instead of a blank "Loading…" page; neighbours are fetched ahead.
const loaded = new Map<string, Loaded>();
const natural = new Map<string, { w: number; h: number }>();
async function fetchPhoto(id: string): Promise<Loaded> {
  // the Worker returns {photo, back, assertions, faces, year_lo, year_hi}; counts live on `photo`
  const r = await api<{ photo: Omit<PhotoDetail, "faces" | "assertions" | "year_lo" | "year_hi">; faces: PhotoDetail["faces"]; assertions: PhotoDetail["assertions"]; year_lo: number | null; year_hi: number | null; starred?: boolean; privacy?: Privacy; shown?: Record<string, Shown>; pending?: Pending[]; enrich?: Enrich; auto_fixes?: Fix[]; back?: PhotoDetail["back"]; suggested_front?: PhotoDetail["suggested_front"] }>("GET", `/api/photos/${id}`);
  const v = { photo: { ...r.photo, faces: r.faces, assertions: r.assertions, year_lo: r.year_lo, year_hi: r.year_hi, starred: !!r.starred, privacy: r.privacy, back: r.back, suggested_front: r.suggested_front }, m3: { shown: r.shown ?? {}, pending: r.pending ?? [], enrich: r.enrich, fixes: r.auto_fixes ?? [] } };
  loaded.set(id, v);
  return v;
}
function prefetch(id: string) {
  if (loaded.has(id)) return;
  fetchPhoto(id).then((v) => {
    const im = new Image();
    im.onload = () => natural.set(id, { w: im.naturalWidth, h: im.naturalHeight });
    im.src = imgUrl("web", v.photo);
  }).catch(() => {});
}

export function PhotoView({ id, review }: { id: string; review: boolean }) {
  const [photo, setPhoto] = useState<PhotoDetail | null>(() => loaded.get(id)?.photo ?? null);
  const [m3, setM3] = useState<M3>(() => loaded.get(id)?.m3 ?? { shown: {}, pending: [] });
  const [error, setError] = useState("");
  const [sheetId, setSheetId] = useState<string | null>(null);
  // a face placed by hand where none was detected: tap to place (tap again to move), resize, then name it
  const [placing, setPlacing] = useState(false);
  const [draft, setDraft] = useState<Box | null>(null);
  const [draftOpen, setDraftOpen] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [showFaces, setShowFacesState] = useState(facesOn);
  const setShowFaces = (v: boolean) => { facesOn = v; setShowFacesState(v); };
  const [note, setNote] = useState("");
  const [noteDirty, setNoteDirty] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [nat, setNatState] = useState<{ w: number; h: number } | null>(() => natural.get(id) ?? null);
  const setNat = (v: { w: number; h: number }) => { natural.set(id, v); setNatState(v); };
  const [area, setArea] = useState({ w: 0, h: 0 });
  const stage = useRef<HTMLDivElement>(null);
  // #34: the enhanced web copy shows by default; the untouched original comes through /img/original?view=1 (signed-in only; viewing in the app is not egress)
  const [origUrl, setOrigUrl] = useState<string | null>(null);
  const [showOrig, setShowOrig] = useState(false);
  const [origBusy, setOrigBusy] = useState(false);
  const [origMsg, setOrigMsg] = useState("");
  useEffect(() => () => { if (origUrl) URL.revokeObjectURL(origUrl); }, [origUrl]);

  const load = useCallback(async () => {
    try {
      const v = await fetchPhoto(id);
      setPhoto(v.photo);
      setM3(v.m3);
      setError("");
    } catch (e) {
      setError(`Could not load this photo (${(e as Error).message})`);
    }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  usePoll(load, 3000, photo?.note_status === "parsing");
  usePoll(load, 5000, m3.enrich?.status === "queued" || m3.enrich?.status === "running");

  // swipe left / right: next / previous photo of the list this one was opened from
  const [, relist] = useState(0);
  const list = review ? reviewQueue : photoList;
  const at = list.indexOf(id);
  useEffect(() => {
    if (!photo || at < 0) return;
    for (const n of [list[at + 1], list[at - 1]]) if (n) prefetch(n);
  }, [photo, at, list]);
  // opened directly (a reload, a link, or a screen that keeps no list): swipe through the review queue, or this photo's batch
  const batchId = photo ? ((photo as { batch_id?: string | null }).batch_id ?? "unsorted") : null;
  useEffect(() => {
    if (at >= 0 || (!review && !batchId)) return;
    const url = review ? "/api/review" : `/api/batches/${batchId}/photos`;
    api<{ photos: { id: string; back_of?: string | null }[] }>("GET", url)
      .then((r) => {
        const ids = r.photos.filter((p) => !p.back_of).map((p) => p.id);
        if (!ids.includes(id)) return;
        if (review) setReviewQueue(ids); else setPhotoList(ids);
        relist((n) => n + 1);
      })
      .catch(() => {});
  }, [id, review, batchId, at]);
  const go = (d: number) => {
    const to = at >= 0 ? list[at + d] : undefined;
    if (to) location.replace(`#/photo/${to}${review ? "?review=1" : ""}`);
  };
  const touch = useRef<{ x: number; y: number } | null>(null);
  useKeys({ ArrowRight: () => go(1), ArrowLeft: () => go(-1) }); // desktop: same as a swipe

  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setArea({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setArea({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [photo === null]);

  async function next() {
    try {
      const fresh = (await api<{ photos: { id: string; unidentified_count?: number }[] }>("GET", "/api/review")).photos;
      const open = new Set(fresh.map((p) => p.id));
      const i = reviewQueue.indexOf(id);
      const after = i >= 0 ? reviewQueue.slice(i + 1).find((x) => open.has(x)) : undefined;
      const to = after ?? fresh.find((p) => p.id !== id)?.id;
      location.hash = to ? `#/photo/${to}?review=1` : "#/review";
    } catch (e) {
      setError(`Could not find the next photo (${(e as Error).message})`);
    }
  }

  const back = () => (history.length > 1 ? history.back() : (location.hash = review ? "#/review" : "#/photos"));

  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  async function toggleOriginal() {
    setOrigMsg("");
    if (showOrig || origUrl) return setShowOrig(!showOrig);
    setOrigBusy(true);
    try {
      const r = await fetch(`/img/original/${id}?view=1`);
      if (!r.ok) {
        const j = (await r.json().catch(() => null)) as { error?: string } | null;
        return setOrigMsg(`The original can't be shown: ${j?.error ?? `HTTP ${r.status}`}.`);
      }
      const url = URL.createObjectURL(await r.blob());
      if (!live.current) return URL.revokeObjectURL(url); // swiped away while it loaded
      setOrigUrl(url);
      setShowOrig(true);
      setPlacing(false);
    } catch (e) {
      setOrigMsg(`Could not load the original (${(e as Error).message})`);
    } finally {
      setOrigBusy(false);
    }
  }

  async function toggleStar() {
    if (!photo) return;
    const starred = !photo.starred;
    const set = (v: boolean) => {
      setPhoto((p) => (p ? { ...p, starred: v } : p));
      const c = loaded.get(id);
      if (c) c.photo = { ...c.photo, starred: v };
    };
    set(starred);
    try {
      await api("PUT", `/api/photos/${id}/star`, { starred });
    } catch (e) {
      set(!starred);
      setError(`Could not change the star (${(e as Error).message})`);
    }
  }

  if (!photo) return <main className="page">{error ? <p className="error">{error}</p> : <p className="empty">Loading…</p>}</main>;

  const rot = ((photo.rotation % 360) + 360) % 360;
  const sideways = rot === 90 || rot === 270;
  const sw = nat?.w ?? photo.width ?? 4, sh = nat?.h ?? photo.height ?? 3;
  const [dw, dh] = sideways ? [sh, sw] : [sw, sh];
  const s = area.w && area.h ? Math.min(area.w / dw, area.h / dh) : 0;
  const faces = photo.faces ?? [];
  const unknown = faces.filter((f) => f.status === "unknown" || f.status === "suggested").length;
  const ignored = faces.filter((f) => f.status === "ignored").length;
  const visible = faces.filter((f) => showIgnored || f.status !== "ignored");
  const sheetFace = faces.find((f) => f.id === sheetId) ?? null;
  const boxAt = (cx: number, cy: number, w: number, h: number): Box =>
    ({ w, h, x: Math.min(Math.max(cx - w / 2, 0), 1 - w), y: Math.min(Math.max(cy - h / 2, 0), 1 - h) });
  const placeAt = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height;
    const [x, y] = rot === 90 ? [v, 1 - u] : rot === 180 ? [1 - u, 1 - v] : rot === 270 ? [1 - v, u] : [u, v]; // screen -> stored
    const side = draft ? null : 0.12 * Math.min(sw, sh);
    setDraft(boxAt(x, y, draft?.w ?? side! / sw, draft?.h ?? side! / sh));
  };
  const resize = (k: number) => {
    if (!draft) return;
    const f = k < 1 ? k : Math.min(k, 1 / draft.w, 1 / draft.h);
    if (k < 1 && Math.min(draft.w, draft.h) * k < 0.02) return;
    setDraft(boxAt(draft.x + draft.w / 2, draft.y + draft.h / 2, draft.w * f, draft.h * f));
  };
  const stopPlacing = () => { setPlacing(false); setDraft(null); setDraftOpen(false); };
  const shownCap = m3.shown.caption;
  const typedCaption = String(photo.assertions.find((a) => a.field === "caption" && a.source === "user")?.value ?? (shownCap?.source === "user" ? shownCap.value : ""));
  const aiCaption = !typedCaption && shownCap && shownCap.source !== "user" ? String(shownCap.value ?? "") : "";
  const boxes = showFaces || review || placing; // the face review queue and tagging always show them
  const cls = (f: Face) => (f.status === "confirmed" ? "ok" : f.status === "suggested" ? "maybe" : f.status === "auto" ? "auto" : f.status === "ignored" ? "ign" : "unk");
  const chipText = (f: Face) =>
    f.status === "confirmed" ? `${f.person_name} ✓` : f.status === "suggested" ? `${f.person_name ?? "Someone"}?` : f.status === "auto" ? `${f.person_name} · auto` : f.status === "ignored" ? "Ignored" : "Unknown";

  return (
    <main className="page photo">
      <p className="topline">
        <a href="#" onClick={(e) => { e.preventDefault(); back(); }}>← Back</a>
        {at >= 0 && list.length > 1 && <span className="sub"> · {at + 1} of {list.length} · swipe for more</span>}
      </p>
      {error && <p className="error">{error}</p>}
      {review && unknown === 0 && (
        <div className="card">
          <p>All faces in this photo are handled.</p>
          <button className="big primary" onClick={next}>Next photo</button>
        </div>
      )}
      <div
        className={"stage" + (placing ? " placing" : "")}
        ref={stage}
        style={{ aspectRatio: `${dw} / ${dh}` }}
        onTouchStart={(e) => { touch.current = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; }}
        onTouchEnd={(e) => {
          const t = touch.current;
          touch.current = null;
          if (!t) return;
          const dx = e.changedTouches[0].clientX - t.x, dy = e.changedTouches[0].clientY - t.y;
          if (Math.abs(dx) > 50 && Math.abs(dx) > 1.5 * Math.abs(dy)) go(dx < 0 ? 1 : -1);
        }}
      >
        <Blur on={photo.privacy?.sensitive}>
        <div className="stagebox" style={{ width: dw * s, height: dh * s }} onClick={placing && !showOrig ? placeAt : undefined}>
          <div className="rotbox" style={{ width: sw * s, height: sh * s, transform: `translate(-50%,-50%) rotate(${rot}deg)` }}>
            {showOrig && origUrl ? (
              <img src={origUrl} alt="" style={{ objectFit: "contain" }} onError={() => { setShowOrig(false); setOrigMsg("This browser can't show the original file. Showing the enhanced copy."); }} />
            ) : (
              <img src={imgUrl("web", photo)} alt="" onLoad={(e) => setNat({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
            )}
            {boxes && !showOrig && visible.map((f) => (
              <button
                key={f.id}
                className={"fbox " + cls(f)}
                style={{ left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%` }}
                aria-label={f.person_name ? `Face: ${f.person_name}` : "Face"}
                onClick={() => setSheetId(f.id)}
              />
            ))}
            {draft && <div className="fbox draft" style={{ left: `${draft.x * 100}%`, top: `${draft.y * 100}%`, width: `${draft.w * 100}%`, height: `${draft.h * 100}%` }} />}
          </div>
          {boxes && visible.map((f) => {
            const text = f.status === "confirmed" ? f.person_name : f.status === "suggested" ? `${f.person_name ?? ""}?` : f.status === "auto" ? `${f.person_name ?? ""} · auto` : f.status === "ignored" ? "ignored" : "";
            if (!text) return null;
            const b = shown(f, rot);
            return (
              <span key={f.id} className={"flabel " + cls(f)} style={{ left: `${((b.left + b.right) / 2) * 100}%`, top: `${b.bottom * 100}%` }}>
                {text}
              </span>
            );
          })}
        </div>
        <div className="stagetools">
          <button className={"tool" + (photo.starred ? " on" : "")} onClick={toggleStar} aria-pressed={!!photo.starred} aria-label={photo.starred ? "Remove star" : "Star this photo"}>
            {photo.starred ? "★" : "☆"}
          </button>
          <button className={"tool wide" + (showOrig ? " on" : "")} onClick={toggleOriginal} disabled={origBusy} aria-pressed={showOrig}
            aria-label={showOrig ? "Showing the original scan. Tap for the enhanced copy" : "Showing the enhanced copy. Tap for the original scan"}>
            {origBusy ? "Loading…" : showOrig ? "Original" : "Enhanced"}
          </button>
          {faces.length > 0 && !review && (
            <button className={"tool" + (showFaces ? " on" : "")} onClick={() => setShowFaces(!showFaces)} aria-pressed={showFaces} aria-label={showFaces ? "Hide face boxes" : "Show face boxes"}>
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />
                {!showFaces && <path d="M4 4l16 16" />}
              </svg>
            </button>
          )}
        </div>
        </Blur>
      </div>
      {origMsg && <p className="sub">{origMsg}</p>}

      <CaptionBox
        key={"caption:" + typedCaption + "|" + aiCaption}
        photoId={photo.id}
        caption={typedCaption || null}
        ai={aiCaption || null}
        onSaved={load}
      />
      <div className="chips pchips" aria-label="People in this photo">
        {visible.map((f) => (
          <button key={f.id} className={"chip " + cls(f)} onClick={() => setSheetId(f.id)}>{chipText(f)}</button>
        ))}
        {ignored > 0 && (
          <button className={"chip" + (showIgnored ? " on" : "")} aria-pressed={showIgnored} onClick={() => setShowIgnored(!showIgnored)}>
            {showIgnored ? "Hide ignored" : `${ignored} ignored`}
          </button>
        )}
        {!placing && <button className="chip" onClick={() => { setShowOrig(false); setPlacing(true); }}>+ Tag someone missed</button>}
      </div>
      <PhotoPets photoId={photo.id} />
      {placing && (
        <div className="card placebar">
          <p className="sub">{draft ? "Tap again to move the box. Size it to their face or head." : "Tap the person's face, or where it would be."}</p>
          <div className="row">
            {draft && <button className="big" onClick={() => resize(1 / 1.25)} aria-label="Smaller box">−</button>}
            {draft && <button className="big" onClick={() => resize(1.25)} aria-label="Bigger box">+</button>}
            {draft && <button className="big primary" onClick={() => setDraftOpen(true)}>Who is this?</button>}
            <button className="big" onClick={stopPlacing}>Cancel</button>
          </div>
        </div>
      )}
      <NoteBox key={"note:" + (photo.note ?? "")} photoId={photo.id} note={photo.note} status={photo.note_status} facts={photo.assertions} onDirty={setNoteDirty} onSaved={load} />
      {!!m3.fixes?.length && <FixedOvernight id={photo.id} fixes={m3.fixes} onDone={load} />}
      <Comments photoId={photo.id} onNoted={load} />
      <BackBox id={photo.id} suggestedFront={photo.suggested_front} autoBack={photo.back?.back_auto ? photo.back : null} onChanged={load} />
      <DetailsCard id={photo.id} shown={m3.shown} pending={m3.pending} enrich={m3.enrich} note={photo.note} noteDirty={noteDirty} onChanged={load} />
      <CameraLine p={photo} />
      <PrivacyBadges privacy={photo.privacy} />
      <AskFamily id={photo.id} onAnswered={load} />
      <details className="card more">
        <summary>More: rotate, adjust, restore, move, albums, sharing, hide</summary>
        <button
          className="big"
          onClick={async () => {
            try {
              await api("PATCH", `/api/photos/${photo.id}`, { rotation: (rot + 90) % 360 });
              setNote("Rotated. Faces are found again in about a minute.");
              await load();
            } catch (e) {
              setError(`Could not rotate this photo (${(e as Error).message})`);
            }
          }}
        >
          ↻ Rotate
        </button>
        {note && <p className="note">{note}</p>}
        <RestoreCard id={photo.id} rotation={rot} copiesV={photo.copies_v} sensitive={photo.privacy?.sensitive} onChanged={load} />
        <h4>Move this photo to another batch</h4>
        <MoveBar ids={[photo.id]} onDone={setNote} />
        <h4>Add to an album</h4>
        <AlbumBar ids={[photo.id]} onDone={setNote} />
        <PrivacyControls id={photo.id} privacy={photo.privacy} onChanged={load} />
        <PhotoSharing key={faces.map((f) => f.id + f.status + f.person_id).join()} id={photo.id} />
        <button className="big primary" onClick={() => setSharing(true)}>Share this photo</button>
      </details>
      {sharing && <ShareSheet target_type="photo" target_id={photo.id} title={aiCaption || typedCaption || "A photo"} onClose={() => setSharing(false)} />}

      {sheetFace && (
        <FaceSheet
          key={sheetFace.id + sheetFace.status}
          face={sheetFace}
          photo={photo}
          onClose={() => setSheetId(null)}
          onChanged={async (keepOpen) => {
            await load();
            if (!keepOpen) setSheetId(null);
          }}
        />
      )}
      {draft && draftOpen && (
        <FaceSheet
          face={{ id: "", ...draft, status: "unknown", person_id: null, person_name: null, match_score: null, match_basis: null }}
          draft={draft}
          photo={photo}
          onClose={() => setDraftOpen(false)}
          onChanged={async () => {
            await load();
            stopPlacing();
          }}
        />
      )}
    </main>
  );
}

type Box = { x: number; y: number; w: number; h: number };

function FaceSheet({ face, draft, photo, onClose, onChanged }: {
  face: Face; draft?: Box; photo: PhotoDetail; onClose: () => void; onChanged: (keepOpen: boolean) => Promise<void>;
}) {
  const [mode, setMode] = useState<"main" | "pick" | "new">("main");
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [q, setQ] = useState("");
  const [name, setName] = useState("");
  const [rel, setRel] = useState("");
  const [birth, setBirth] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (mode === "pick")
      api<PersonRow[]>("GET", "/api/people")
        .then((r) => setPeople([...r].sort((a, b) => b.confirmed_count - a.confirmed_count || a.display_name.localeCompare(b.display_name))))
        .catch((e) => setError(`Could not load people (${e.message})`));
  }, [mode]);

  async function act(body: object, keepOpen = false) {
    setBusy(true);
    setError("");
    try {
      const b = body as { action: string; person_id?: string; person?: object };
      if (draft) await api("POST", `/api/photos/${photo.id}/faces`, { ...draft, person_id: b.person_id, person: b.person });
      else await api("POST", `/api/faces/${face.id}`, body);
      await onChanged(keepOpen);
    } catch (e) {
      setError(`That did not work (${(e as Error).message})`);
      setBusy(false);
    }
  }

  const crop = { photo_id: photo.id, copies_v: photo.copies_v, rotation: photo.rotation, x: face.x, y: face.y, w: face.w, h: face.h, sensitive: photo.privacy?.sensitive };
  const who = face.person_name ?? "this person";
  const list = people.filter((p) => (p.display_name + " " + (p.relation_to_me ?? "")).toLowerCase().includes(q.trim().toLowerCase()));

  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <FaceCrop crop={crop} className="med" />
          <div>
            <strong>{face.status === "confirmed" ? face.person_name : face.status === "suggested" ? `Is this ${who}?` : face.status === "auto" ? `Auto-tagged as ${who}. Right?` : face.status === "ignored" ? "Ignored face" : "Who is this?"}</strong>
            {(face.status === "suggested" || face.status === "auto") && <p className="sub">{basisText(face.match_basis)}</p>}
          </div>
          <button className="close-x" onClick={onClose} aria-label="Close">×</button>
        </div>
        {error && <p className="error">{error}</p>}

        {mode === "main" && (
          <div className="stack">
            {(face.status === "suggested" || face.status === "auto") && face.person_id && (
              <div className="row">
                <button className="big primary" disabled={busy} onClick={() => act({ action: "confirm", person_id: face.person_id })}>Yes, {who}</button>
                <button className="big" disabled={busy} onClick={() => act({ action: "reject" }, true)}>No</button>
              </div>
            )}
            {face.status === "confirmed" && (
              <>
                <button className="big" onClick={() => setMode("pick")}>Change to someone else</button>
                <button className="big" onClick={() => setMode("new")}>Change to a new person</button>
                <button className="big" disabled={busy} onClick={() => act({ action: "clear" })}>
                  {face.manual ? "Remove this tag" : `Not ${who}`}
                </button>
              </>
            )}
            {face.status === "ignored" ? (
              <button className="big" disabled={busy} onClick={() => act({ action: "unignore" })}>Stop ignoring this face</button>
            ) : (
              <>
                {face.status !== "confirmed" && <button className="big" onClick={() => setMode("pick")}>Pick someone already added</button>}
                {face.status !== "confirmed" && <button className="big" onClick={() => setMode("new")}>New person</button>}
                {face.status !== "confirmed" && !draft && <button className="big" disabled={busy} onClick={() => act({ action: "ignore" })}>Not family / ignore</button>}
              </>
            )}
          </div>
        )}

        {mode === "pick" && (
          <div className="stack">
            <input placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search people" />
            <ul className="plist">
              {list.map((p) => (
                <li key={p.id}>
                  <button disabled={busy} onClick={() => act({ action: "confirm", person_id: p.id })}>
                    {p.cover ? <FaceCrop crop={p.cover} className="sm" /> : <span className="facecrop sm" />}
                    <span>
                      <strong>{p.display_name}</strong>
                      <span className="sub">{[p.relation_to_me, `${p.confirmed_count} photo${p.confirmed_count === 1 ? "" : "s"}`].filter(Boolean).join(" · ")}</span>
                    </span>
                  </button>
                </li>
              ))}
              {list.length === 0 && <li className="quiet">Nobody matches. Try New person.</li>}
            </ul>
            <button className="big" onClick={() => setMode("main")}>Back</button>
          </div>
        )}

        {mode === "new" && (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              const person: Record<string, unknown> = { display_name: name.trim() };
              if (rel.trim()) person.relation_to_me = rel.trim();
              if (birth.trim()) person.birth_year = Number(birth);
              act({ action: "new_person", person });
            }}
          >
            <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} autoFocus /></label>
            <label>Who they are to you<input value={rel} onChange={(e) => setRel(e.target.value)} placeholder="wife, son, friend…" maxLength={100} /></label>
            <div className="chips">
              {RELATIONS.map((r) => (
                <button type="button" key={r} className={"chip" + (rel === r ? " on" : "")} onClick={() => setRel(r)}>{r}</button>
              ))}
            </div>
            <label>Birth year (if you know it)<input inputMode="numeric" pattern="[0-9]{4}" value={birth} onChange={(e) => setBirth(e.target.value)} placeholder="1968" /></label>
            <div className="row">
              <button className="big primary" disabled={busy || !name.trim()}>Save</button>
              <button type="button" className="big" onClick={() => setMode("main")}>Back</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
