import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { BackBox, CameraLine } from "./Ingest";
import { api, basisText, displayNames, imgUrl, photoList, setPhotoList, useMe, usePeopleLabels, usePoll, type Enrich, type Face, type Fix, type Pending, type PersonRow, type PhotoDetail, type Privacy, type Shown } from "./api";
import { FixedOvernight } from "./Overnight";
import { DetailsCard } from "./Details";
import { FaceCrop } from "./Faces";
import { MoveBar } from "./Move";
import { AlbumBar, ShareSheet } from "./Albums";
import { PhotoSharing } from "./Sharing";
import { AskFamily } from "./Ask";
import { CaptionBox } from "./Note";
import { Composer } from "./Composer";
import { PrivacyBanner, PrivacyControls } from "./Settings";
import { reviewQueue, setReviewQueue } from "./Review";
import { useKeys } from "./keys";
import { Blur } from "./Sensitive";
import { Comments } from "./Comments";
import { PhotoPets } from "./Pets";
import { RestoreCard } from "./Restore";
import { AdjustEditor, cropFaces, EditedImage, shownCrop, useEdit } from "./Adjust";
import { MiniMap, useZoom, ZoomPill } from "./Zoom";
import { Credits, type Credit } from "./Goals";
import { NamePicker } from "./Feed";
import { HomeButton } from "./HomeButton";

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
/** Phones: full screen holds while swiping between photos (each photo mounts its own PhotoView). */
let fsOn = false;

type M3 = { shown: Record<string, Shown>; pending: Pending[]; enrich?: Enrich; fixes?: Fix[]; credits?: Credit[] };
type Loaded = { photo: PhotoDetail; m3: M3 };
// Photos already fetched (and the natural size of their web image), so a swipe shows the next photo at once
// instead of a blank "Loading…" page; neighbours are fetched ahead.
const loaded = new Map<string, Loaded>();
const natural = new Map<string, { w: number; h: number }>();
async function fetchPhoto(id: string): Promise<Loaded> {
  // the Worker returns {photo, back, assertions, faces, year_lo, year_hi}; counts live on `photo`
  const r = await api<{ photo: Omit<PhotoDetail, "faces" | "assertions" | "year_lo" | "year_hi">; faces: PhotoDetail["faces"]; assertions: PhotoDetail["assertions"]; year_lo: number | null; year_hi: number | null; starred?: boolean; privacy?: Privacy; shown?: Record<string, Shown>; pending?: Pending[]; enrich?: Enrich; auto_fixes?: Fix[]; back?: PhotoDetail["back"]; suggested_front?: PhotoDetail["suggested_front"]; credits?: Credit[] }>("GET", `/api/photos/${id}`);
  const v = { photo: { ...r.photo, faces: r.faces, assertions: r.assertions, year_lo: r.year_lo, year_hi: r.year_hi, starred: !!r.starred, privacy: r.privacy, back: r.back, suggested_front: r.suggested_front }, m3: { shown: r.shown ?? {}, pending: r.pending ?? [], enrich: r.enrich, fixes: r.auto_fixes ?? [], credits: r.credits } };
  loaded.set(id, v);
  return v;
}
const inflight = new Set<string>();
function prefetch(id: string, image = true, done?: () => void) {
  if (loaded.has(id) || inflight.has(id)) return;
  inflight.add(id);
  fetchPhoto(id).then((v) => {
    done?.();
    if (!image) return;
    const im = new Image();
    im.onload = () => natural.set(id, { w: im.naturalWidth, h: im.naturalHeight });
    im.src = imgUrl("web", v.photo);
  }).catch(() => {}).finally(() => inflight.delete(id));
}

export function PhotoView({ id, review }: { id: string; review: boolean }) {
  const [photo, setPhoto] = useState<PhotoDetail | null>(() => loaded.get(id)?.photo ?? null);
  const [m3, setM3] = useState<M3>(() => loaded.get(id)?.m3 ?? { shown: {}, pending: [] });
  const [error, setError] = useState("");
  const labels = usePeopleLabels(photo?.faces?.map((f) => f.person_id).join()); // "Bea (b. 1990)" where two people share a name (#8)
  const [sheetId, setSheetId] = useState<string | null>(null);
  // a face placed by hand where none was detected: tap to place (tap again to move), resize, then name it
  const [placing, setPlacing] = useState(false);
  const [draft, setDraft] = useState<Box | null>(null);
  const [draftOpen, setDraftOpen] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [showFaces, setShowFacesState] = useState(facesOn);
  const setShowFaces = (v: boolean) => { facesOn = v; setShowFacesState(v); };
  // naming mode: face boxes on, a bar that says what to do, and the next unknown face opens after each one is named
  const [naming, setNaming] = useState(false);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [ready, setReady] = useState<File | null>(null);
  const [noteDirty, setNoteDirty] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [full, setFull] = useState(false); // phones: the details sheet pulled up over the photo
  // #10: "More" is a short list of actions; the bigger tools open on their own panel
  const [panel, setPanel] = useState<null | "menu" | "album" | "edit" | "privacy" | "sharing" | "move">(null);
  const [posted, setPosted] = useState(0); // the composer posted: the comments and questions reload
  const admin = useMe()?.role === "admin";
  const [fs, setFsState] = useState(fsOn);
  const [chrome, setChrome] = useState(false); // full screen: the exit and position, shown by a single tap
  const setFs = (v: boolean) => { fsOn = v; setFsState(v); setChrome(false); };
  const exitFs = () => { setFs(false); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
  // the browser left full screen (Android back, Esc): leave the mode too; leaving the photo view leaves both
  useEffect(() => {
    const on = () => { if (!document.fullscreenElement) setFs(false); };
    document.addEventListener("fullscreenchange", on);
    return () => {
      document.removeEventListener("fullscreenchange", on);
      if (!location.hash.startsWith("#/photo/")) { fsOn = false; if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); }
    };
  }, []);
  const zoom = useZoom(fs ? () => setChrome((c) => !c) : undefined);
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
  const ed = useEdit(id, load); // "Adjust photo": the edited picture, and face boxes moved into its crop
  usePoll(load, 3000, photo?.note_status === "parsing");
  usePoll(load, 5000, m3.enrich?.status === "queued" || m3.enrich?.status === "running");

  // swipe left / right: next / previous photo of the list this one was opened from
  const [, relist] = useState(0);
  const list = review ? reviewQueue : photoList;
  const at = list.indexOf(id);
  useEffect(() => {
    if (!photo || at < 0) return;
    for (const n of [list[at + 1], list[at - 1]]) if (n) prefetch(n, true, () => relist((k) => k + 1));
    // the filmstrip needs each neighbour's version, rotation and sensitivity before it shows a thumbnail
    for (const n of list.slice(Math.max(0, at - 3), at + 4)) prefetch(n, false, () => relist((k) => k + 1));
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
  const goTo = (to: string) => location.replace(`#/photo/${to}${review ? "?review=1" : ""}`);
  const go = (d: number) => {
    const to = at >= 0 ? list[at + d] : undefined;
    if (to) goTo(to);
  };
  const touch = useRef<{ x: number; y: number } | null>(null);
  // Y: yes to every face on this photo that has a suggested or auto-tagged name (same as tapping "Yes, <name>" on each)
  const yesBusy = useRef(false);
  const yesAll = async () => {
    const ids = (photo?.faces ?? []).filter((f) => (f.status === "suggested" || f.status === "auto") && f.person_id).map((f) => f.id);
    if (!ids.length || yesBusy.current) return;
    yesBusy.current = true;
    try { await api("POST", "/api/faces/bulk", { action: "confirm", face_ids: ids }); await load(); }
    catch (e) { setError(`Could not confirm the faces (${(e as Error).message})`); }
    finally { yesBusy.current = false; }
  };
  useKeys(panel ? { Escape: () => setPanel(null) } // the More sheet: Esc closes it, other keys do nothing behind it
    : { y: yesAll, ArrowRight: () => go(1), ArrowLeft: () => go(-1), "+": () => zoom.zoomBy(1.5), "=": () => zoom.zoomBy(1.5), "-": () => zoom.zoomBy(1 / 1.5), "0": zoom.reset, ...(fs ? { Escape: exitFs } : {}) }); // desktop: same as a swipe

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
      // the next photo of the run replaces this one, so Back leaves the run in one step; with none left, back to where the run began
      if (to) location.replace(`#/photo/${to}?review=1`);
      else if (history.length > 1) history.back();
      else location.replace("#/review");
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
  const named = faces.filter((f) => (f.status === "suggested" || f.status === "auto") && f.person_id).length;
  const ignored = faces.filter((f) => f.status === "ignored").length;
  const visible = cropFaces(faces.filter((f) => showIgnored || f.status !== "ignored"), shownCrop(ed, placing));
  const sheetFace = faces.find((f) => f.id === sheetId) ?? null;
  const isUnknown = (f: Face) => f.status === "unknown" || (f.status === "suggested" && !f.person_id);
  const unknowns = faces.filter(isUnknown);
  const guesses = faces.filter((f) => (f.status === "suggested" || f.status === "auto") && f.person_id); // Yes / No on each
  const namedFaces = [...new Map(faces.filter((f) => f.status === "confirmed" && f.person_id).map((f) => [f.person_id, f])).values()];
  // answering "who is this?" turns the face boxes on and marks the face asked about (the boxes then stay on)
  // (phones: the details sheet drops to half, so the photo and the marked face show above it)
  const ask = (fid: string) => { setShowOrig(false); setShowFaces(true); setFull(false); setSheetId(fid); };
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
  // iPhone Safari has no Fullscreen API: the in-page mode (black, the photo alone) works without it
  const enterFs = () => { stopPlacing(); setFull(false); setFs(true); document.documentElement.requestFullscreen?.()?.catch(() => {}); };
  const shownCap = m3.shown.caption;
  const typedCaption = String(photo.assertions.find((a) => a.field === "caption" && a.source === "user")?.value ?? (shownCap?.source === "user" ? shownCap.value : ""));
  const aiCaption = !typedCaption && shownCap && shownCap.source !== "user" ? String(shownCap.value ?? "") : "";
  const boxes = !fs && (showFaces || review || placing); // the face review queue and tagging always show them; full screen never
  const cls = (f: Face) => (f.status === "confirmed" ? "ok" : f.status === "suggested" ? "maybe" : f.status === "auto" ? "auto" : f.status === "ignored" ? "ign" : "unk");
  const zb = zoom.bind(area.w, area.h, dw * s, dh * s);
  const mk = 96 / Math.max(dw, dh); // mini-map scale
  // a label made before a rename is ignored: it must still start with the name the face has now
  const nm = (f: Face) => { const l = f.person_id && labels.get(f.person_id); return l && f.person_name && l.startsWith(f.person_name) ? l : f.person_name; };
  // a first name says enough unless someone else in this photo has it too; then the full label (#8)
  const first = (f: Face) => (f.person_name ?? "").trim().split(/\s+/)[0];
  const shortName = (f: Face) => namedFaces.some((g) => g !== f && first(g).toLowerCase() === first(f).toLowerCase()) ? nm(f) : first(f);
  const chipText = (f: Face) =>
    f.status === "confirmed" ? `${nm(f)} ✓` : f.status === "suggested" ? `${nm(f) ?? "Someone"}?` : f.status === "auto" ? `${nm(f)} · auto` : f.status === "ignored" ? "Ignored" : "Unknown";

  // Save one photo with its caption and date embedded. Phones and the home-screen app use the share sheet (iPhone: Save Image);
  // iOS drops the tap's permission while a big original downloads, so then the file waits behind a second "Save photo" tap.
  const sheetOk = matchMedia("(pointer: coarse), (display-mode: standalone)").matches;
  const shareReady = async (f: File) => {
    try { await navigator.share({ files: [f] }); setReady(null); } catch (e) { if ((e as Error).name !== "AbortError") throw e; }
  };
  const download = async () => {
    setSaving(true);
    setError("");
    try {
      const r = await fetch(ed.st?.edited ? `/img/edit/${photo.id}/full` : `/img/original/${photo.id}`);
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(r.status === 404 ? "This photo isn't available." : j.state === "pending" || /waiting/.test(j.error ?? "") ? "Asked the people in this photo; you can download it once they allow it." : j.error ?? `HTTP ${r.status}`);
      }
      const blob = await r.blob();
      const ext = { "image/jpeg": "jpg", "image/png": "png", "image/tiff": "tif", "image/webp": "webp", "image/heic": "heic" }[blob.type] ?? "jpg";
      const when = photo.taken_at?.slice(0, 10) ?? photo.year_lo ?? "undated";
      const file = new File([blob], `recollect-${when}-${photo.id}.${ext}`, { type: blob.type });
      if (sheetOk && navigator.canShare?.({ files: [file] })) {
        try { await shareReady(file); } catch (e) {
          if ((e as Error).name !== "NotAllowedError") throw e;
          setReady(file);
        }
      } else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(file);
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      }
    } catch (e) {
      setError(e instanceof TypeError ? "No connection; try again." : (e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  // the second tap: share() runs first thing, with no await before it
  const dlTap = () => { if (ready) shareReady(ready).catch((e) => setError((e as Error).message)); else download(); };

  return (
    <main className={"page photo" + (fs ? " fs" : "")}>
      <p className="topline">
        <a href="#" onClick={(e) => { e.preventDefault(); back(); }}>← Back</a>
        {at >= 0 && list.length > 1 && <span className="sub"> · {at + 1} of {list.length}</span>}
      </p>
      <div className="pbar">
        <a href="#" onClick={(e) => { e.preventDefault(); back(); }} aria-label={review ? "Back to Review" : "Back to Photos"}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>
          <span className="pblabel">{review ? "Review" : "Photos"}</span>
        </a>
        <HomeButton />
        <span className="ppos" aria-label={at >= 0 && list.length > 1 ? `${at + 1} of ${list.length}` : undefined}>{at >= 0 && list.length > 1 ? `${at + 1}/${list.length}` : ""}</span>
        <button className="ptool" onClick={enterFs} aria-label="Full screen">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" /></svg>
        </button>
        <button className="ptool" onClick={toggleStar} aria-pressed={!!photo.starred} aria-label={photo.starred ? "Remove star" : "Star this photo"}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill={photo.starred ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true"><path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9z" /></svg>
        </button>
        <button className="ptool" onClick={dlTap} disabled={saving} aria-label={saving ? "Preparing download" : ready ? "Save photo" : "Download this photo"}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 4v11M7 11l5 5 5-5M5 20h14" /></svg>
        </button>
        <button className="ptool" aria-label="More" onClick={() => { setNote(""); setPanel("menu"); }}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" /></svg>
        </button>
      </div>
      {error && !panel && <p className="error">{error}</p>}
      {!fs && <PrivacyBanner privacy={photo.privacy} />}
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
        {...zoom.handlers}
        // while zoomed a one-finger drag pans (useZoom), so only a swipe at 1x moves to the next photo
        onTouchStart={(e) => { touch.current = e.touches.length === 1 && !zoom.zoomed ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; }}
        onTouchEnd={(e) => {
          const t = touch.current;
          touch.current = null;
          if (!t) return;
          const dx = e.changedTouches[0].clientX - t.x, dy = e.changedTouches[0].clientY - t.y;
          if (Math.abs(dx) > 50 && Math.abs(dx) > 1.5 * Math.abs(dy)) go(dx < 0 ? 1 : -1);
        }}
      >
        <Blur on={photo.privacy?.sensitive}>
        <div className="stagebox" style={{ width: dw * s, height: dh * s, ...zb.style }} onClick={placing && !showOrig ? placeAt : undefined}>
          <div className="rotbox" style={{ width: sw * s, height: sh * s, transform: `translate(-50%,-50%) rotate(${rot}deg)` }}>
            {showOrig && origUrl ? (
              <img src={origUrl} alt="" style={{ objectFit: "contain" }} onError={() => { setShowOrig(false); setOrigMsg("This browser can't show the original file. Showing the enhanced copy."); }} />
            ) : (
              <EditedImage photo={photo} ed={ed} plain={placing} onSize={setNat} />
            )}
            {boxes && !showOrig && visible.map((f) => (
              <button
                key={f.id}
                className={"fbox " + cls(f) + (f.id === sheetId ? " asked" : "")}
                data-face={f.id}
                style={{ left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%` }}
                aria-label={f.person_name ? `Face: ${f.person_name}` : "Face"}
                onClick={() => setSheetId(f.id)}
              />
            ))}
            {draft && <div className="fbox draft" style={{ left: `${draft.x * 100}%`, top: `${draft.y * 100}%`, width: `${draft.w * 100}%`, height: `${draft.h * 100}%` }} />}
          </div>
          {boxes && visible.map((f) => {
            const text = f.status === "confirmed" ? nm(f) : f.status === "suggested" ? `${nm(f) ?? ""}?` : f.status === "auto" ? `${nm(f) ?? ""} · auto` : f.status === "ignored" ? "ignored" : "";
            if (!text) return null;
            const b = shown(f, rot);
            return (
              <span key={f.id} className={"flabel " + cls(f)} style={{ left: `${((b.left + b.right) / 2) * 100}%`, top: `${b.bottom * 100}%` }}>
                {text}
              </span>
            );
          })}
        </div>
        <ZoomPill z={zb.z} onReset={zoom.reset} />
        {zoom.zoomed ? (
          <MiniMap w={dw * mk} h={dh * mk} view={zb.view} centreOn={zoom.centreOn}>
            <div className="rotbox" style={{ width: sw * mk, height: sh * mk, transform: `translate(-50%,-50%) rotate(${rot}deg)` }}>
              <img src={imgUrl("thumb", photo)} alt="" />
            </div>
          </MiniMap>
        ) : !photo.privacy?.sensitive && (<>
          <span className="zhint">{list.length > 1 && at >= 0 ? "Swipe for next · pinch to zoom" : "Pinch to zoom"}</span>
          <span className="khint" aria-hidden="true">{list.length > 1 && at >= 0 && <><kbd>←</kbd><kbd>→</kbd> previous / next · </>}<kbd>+</kbd><kbd>−</kbd> zoom · <kbd>0</kbd> fit{named > 0 && <> · <kbd>Y</kbd> yes to {named === 1 ? "the named face" : `all ${named} named faces`}</>}</span>
        </>)}
        <div className="stagetools">
          <button className="tool fsgo" onClick={enterFs} aria-label="Full screen"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" /></svg></button>
          <button className={"tool star" + (photo.starred ? " on" : "")} onClick={toggleStar} aria-pressed={!!photo.starred} aria-label={photo.starred ? "Remove star" : "Star this photo"}>
            {photo.starred ? "★" : "☆"}
          </button>
          <button className={"tool wide" + (showOrig ? " on" : "")} onClick={toggleOriginal} disabled={origBusy} aria-pressed={showOrig}
            aria-label={showOrig ? "Showing the original scan. Tap for the enhanced copy" : "Showing the enhanced copy. Tap for the original scan"}>
            {origBusy ? "Loading…" : showOrig ? "Original" : "Enhanced"}
          </button>
          <button className="tool dl" onClick={dlTap} disabled={saving} aria-label={saving ? "Preparing download" : ready ? "Save photo" : "Download this photo"}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 4v11M7 11l5 5 5-5M5 20h14" /></svg>
          </button>
          {faces.length > 0 && !review && (
            <button className={"tool facetool" + (showFaces ? " on" : "")} onClick={() => setShowFaces(!showFaces)} aria-pressed={showFaces} aria-label={showFaces ? "Hide face boxes" : "Show face boxes"}>
              {/* a face box: corner brackets around a head and shoulders, filled while the boxes show */}
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3" />
                <circle cx="12" cy="10" r="3" fill={showFaces ? "currentColor" : "none"} />
                <path d="M7 18c.8-2.4 2.7-3.6 5-3.6s4.2 1.2 5 3.6" fill={showFaces ? "currentColor" : "none"} />
              </svg>
            </button>
          )}
        </div>
        </Blur>
        {at > 0 && <button className="parr prev" onClick={() => go(-1)} aria-label="Previous photo"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg></button>}
        {at >= 0 && at < list.length - 1 && <button className="parr next" onClick={() => go(1)} aria-label="Next photo"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></button>}
      </div>
      {fs && (
        <div className={"fsbar" + (chrome ? " on" : "")}>
          {at >= 0 && list.length > 1 && <span>{at + 1} / {list.length}</span>}
          <HomeButton />
          <button onClick={exitFs} aria-label="Exit full screen">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M20 15h-5v5M4 15h5v5" /></svg>
          </button>
        </div>
      )}
      {origMsg && <p className="sub">{origMsg}</p>}
      {at >= 0 && list.length > 1 && (
        <nav className="pstrip" aria-label="Photos in this list">
          {[-3, -2, -1, 0, 1, 2, 3].map((k) => {
            const n = list[at + k];
            if (!n) return <span key={k} />;
            const p = loaded.get(n)?.photo;
            return (
              <a key={n} href={`#/photo/${n}${review ? "?review=1" : ""}`} aria-current={k === 0 ? "true" : undefined} aria-label={`Photo ${at + k + 1} of ${list.length}`}
                onClick={(e) => { e.preventDefault(); if (k) goTo(n); }}>
                {p && <Blur on={p.privacy?.sensitive}><img src={imgUrl("thumb", p)} style={{ transform: `rotate(${p.rotation}deg)` }} alt="" /></Blur>}
              </a>
            );
          })}
        </nav>
      )}

      <DetailSheet full={full} setFull={setFull}>
      <CaptionBox
        key={"caption:" + typedCaption + "|" + aiCaption}
        photoId={photo.id}
        caption={typedCaption || null}
        ai={aiCaption || null}
        onSaved={load}
      />
      {/* compact: the named people as one line of names, every unknown face behind one chip, the rest as small links;
          fixing a named face goes through its box (Fix names), as each box opens that face's sheet */}
      <div className="pchips ppeople" aria-label="People in this photo">
        {namedFaces.length > 0 && (
          <span className="pnames">
            <span className="sub">In this photo: </span>
            {namedFaces.map((f, i) => <Fragment key={f.id}>{i > 0 && ", "}<a href={`#/people/${f.person_id}`}>{shortName(f)}</a></Fragment>)}
          </span>
        )}
        {unknowns.length > 0 && (
          <button className="chip unk" onClick={() => { setNaming(true); ask(unknowns[0].id); }}>
            {unknowns.length === 1 ? "Who is this?" : `Who are these ${unknowns.length}?`}
          </button>
        )}
        {guesses.map((f) => <button key={f.id} className={"chip " + cls(f)} onClick={() => ask(f.id)}>{chipText(f)}</button>)}
        {/* naming: every named face as a chip too, since a box can be tiny in a group photo */}
        {naming && faces.filter((f) => f.status === "confirmed").map((f) => <button key={f.id} className="chip ok" onClick={() => ask(f.id)}>{chipText(f)}</button>)}
        {showIgnored && faces.filter((f) => f.status === "ignored").map((f) => <button key={f.id} className="chip ign" onClick={() => ask(f.id)}>Ignored</button>)}
        <span className="plinks">
          {!placing && <button className="linkish" onClick={() => { setNaming(false); setShowOrig(false); setPlacing(true); setFull(false); }}>+ Tag someone missed</button>}
          {namedFaces.length > 0 && !naming && <button className="linkish" onClick={() => { setNaming(true); setShowOrig(false); setShowFaces(true); setFull(false); }}>Fix names</button>}
          {ignored > 0 && <button className="linkish" aria-pressed={showIgnored} onClick={() => setShowIgnored(!showIgnored)}>{showIgnored ? "Hide ignored" : `${ignored} ignored`}</button>}
        </span>
      </div>
      {naming && !placing && (
        <div className="card placebar">
          <p className="sub">{unknowns.length ? `Tap a face box to say who it is. ${unknowns.length} still unknown.` : "Tap a face box to change who it is."}</p>
          <div className="row">
            {unknowns.length > 0 && <button className="big primary" onClick={() => ask(unknowns[0].id)}>Next face</button>}
            <button className="big" onClick={() => setNaming(false)}>Done</button>
          </div>
        </div>
      )}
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
      {/* #12: what people do, in order: who's in it, the details, then the note box and comments */}
      <DetailsCard id={photo.id} shown={m3.shown} pending={m3.pending} enrich={m3.enrich} note={photo.note} noteDirty={noteDirty} onChanged={load} />
      <CameraLine p={photo} />
      <Credits credits={m3.credits} />
      {!!m3.fixes?.length && <FixedOvernight id={photo.id} fixes={m3.fixes} onDone={load} />}
      <Composer key={photo.id} photoId={photo.id} note={photo.note} status={photo.note_status} facts={photo.assertions} onDirty={setNoteDirty} onSaved={load} onPosted={() => setPosted((n) => n + 1)} />
      <Comments photoId={photo.id} v={posted} onNoted={load} />
      <AskFamily id={photo.id} v={posted} onAnswered={load} />
      <BackBox id={photo.id} suggestedFront={photo.suggested_front} autoBack={photo.back?.back_auto ? photo.back : null} onChanged={load} />
      <button className="big pmore" onClick={() => { setNote(""); setPanel("menu"); }}>⋯ More</button>
      </DetailSheet>
      {panel && (
        <div className="backdrop" onClick={() => setPanel(null)}>
          <div className="sheet" role="dialog" aria-label={PANELS[panel]} onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head">
              <div><strong>{PANELS[panel]}</strong></div>
              <button className="close-x" onClick={() => setPanel(null)} aria-label="Close">×</button>
            </div>
            {panel === "menu" ? (
              <div className="stack">
                <button className="big" onClick={() => setPanel("album")}>Add to album</button>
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
                {ed.st?.can_edit && <button className="big" onClick={() => { setPanel(null); ed.setOpen(true); }}>Adjust photo…</button>}
                <button className="big" onClick={() => setPanel("edit")}>Edit picture…</button>
                <button className="big" onClick={() => setPanel("privacy")}>Privacy…</button>
                <button className="big" onClick={() => setPanel("sharing")}>Sharing…</button>
                {admin && <button className="big" onClick={() => setPanel("move")}>Move to batch</button>}
                {error && <p className="error">{error}</p>}
                {note && <p className="note">{note}</p>}
              </div>
            ) : (
              <div className="stack">
                {panel === "album" && <AlbumBar ids={[photo.id]} onDone={(t) => { setNote(t); setPanel("menu"); }} />}
                {panel === "move" && <MoveBar ids={[photo.id]} onDone={(t) => { setNote(t); setPanel("menu"); }} />}
                {panel === "edit" && <RestoreCard id={photo.id} rotation={rot} copiesV={photo.copies_v} sensitive={photo.privacy?.sensitive} tools={admin} onChanged={load} />}
                {panel === "privacy" && <PrivacyControls id={photo.id} privacy={photo.privacy} onChanged={load} />}
                {panel === "sharing" && <>
                  <PhotoSharing key={faces.map((f) => f.id + f.status + f.person_id).join()} id={photo.id} />
                  <button className="big primary" onClick={() => { setPanel(null); setSharing(true); }}>Share this photo</button>
                </>}
                <div className="row">
                  <button className="big" onClick={() => setPanel("menu")}>Back</button>
                  <button className="big primary" onClick={() => setPanel(null)}>Done</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {sharing && <ShareSheet target_type="photo" target_id={photo.id} title={aiCaption || typedCaption || "A photo"} onClose={() => setSharing(false)} />}

      {sheetFace && (
        <FaceSheet
          key={sheetFace.id + sheetFace.status}
          face={sheetFace}
          photo={photo}
          onClose={() => setSheetId(null)}
          onSwitch={setSheetId}
          onChanged={async (keepOpen) => {
            await load();
            if (keepOpen) return;
            // naming mode: on to the next face nobody has named yet
            const next = naming ? loaded.get(id)?.photo.faces?.find((f) => f.id !== sheetFace.id && isUnknown(f)) : undefined;
            setSheetId(next?.id ?? null);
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
      {ed.open && <AdjustEditor photo={photo} ed={ed} onClose={() => ed.setOpen(false)} onSaved={load} />}
    </main>
  );
}

type Box = { x: number; y: number; w: number; h: number };
const PANELS = { menu: "More", album: "Add to an album", edit: "Edit picture", privacy: "Privacy", sharing: "Sharing", move: "Move this photo to another batch" };

/** Phones: the details below the photo as a sheet that starts half open; its handle drags (or taps) to full and back.
 *  On wider screens it is display:contents, so the page reads as before. */
function DetailSheet({ full, setFull, children }: { full: boolean; setFull: (v: boolean) => void; children: React.ReactNode }) {
  const drag = useRef<{ y: number; dy: number } | null>(null);
  const dragged = useRef(false);
  const [dy, setDy] = useState(0);
  const end = () => {
    const d = drag.current;
    drag.current = null;
    setDy(0);
    if (d && d.dy < -40) setFull(true);
    else if (d && d.dy > 40) setFull(false);
  };
  // follow the finger while dragging: a half sheet grows upward, a full one slides down
  const style = !dy ? undefined : full ? { transform: `translateY(${Math.max(dy, 0)}px)` } : { marginTop: Math.min(dy, 160) };
  return (
    <section className={"psheet" + (full ? " full" : "")} aria-label="Details" style={style}>
      <button
        className="pgrab" aria-label={full ? "Show less" : "Show more details"} aria-expanded={full}
        onPointerDown={(e) => { drag.current = { y: e.clientY, dy: 0 }; dragged.current = false; e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          d.dy = e.clientY - d.y;
          if (Math.abs(d.dy) > 8) dragged.current = true;
          if (dragged.current) setDy(d.dy);
        }}
        onPointerUp={end}
        onPointerCancel={end}
        // the click a drag ends with is not a tap; a keyboard click (detail 0) always toggles
        onClick={(e) => { if (dragged.current && e.detail) dragged.current = false; else setFull(!full); }}
      >
        <span aria-hidden="true" />
      </button>
      {children}
    </section>
  );
}

function FaceSheet({ face, draft, photo, onClose, onSwitch, onChanged }: {
  face: Face; draft?: Box; photo: PhotoDetail; onClose: () => void; onSwitch?: (faceId: string) => void; onChanged: (keepOpen: boolean) => Promise<void>;
}) {
  const [mode, setMode] = useState<"main" | "pick" | "new">("main");
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [q, setQ] = useState("");
  const [name, setName] = useState("");
  const [rel, setRel] = useState("");
  const [birth, setBirth] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // loaded at once: the name box on the first screen matches people as you type
  useEffect(() => {
    api<PersonRow[]>("GET", "/api/people")
      .then((r) => setPeople([...r].sort((a, b) => b.confirmed_count - a.confirmed_count || a.display_name.localeCompare(b.display_name))))
      .catch((e) => setError(`Could not load people (${e.message})`));
  }, []);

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
  const label = displayNames(people);

  return (
    <div className="backdrop light" onClick={(e) => {
      // a tap on another face box behind the sheet switches to that face in one tap, instead of only closing
      const box = onSwitch && document.elementsFromPoint(e.clientX, e.clientY).find((el): el is HTMLElement => el instanceof HTMLElement && !!el.dataset.face);
      if (box) onSwitch!(box.dataset.face!); else onClose();
    }}>
      <div className="sheet" role="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <FaceCrop crop={crop} className="med" />
          <div>
            <strong>{face.status === "confirmed" ? <a href={`#/people/${face.person_id}`}>{face.person_name}</a> : face.status === "suggested" ? `Is this ${who}?` : face.status === "auto" ? `Auto-tagged as ${who}. Right?` : face.status === "ignored" ? "Ignored face" : "Who is this?"}</strong>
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
                {face.status !== "confirmed" && (
                  <NamePicker draft={`sheet|${face.id}`} people={face.person_id ? people.filter((p) => p.id !== face.person_id) : people} all={people} count={1} busy={busy}
                    focus={face.status === "unknown" || !!draft}
                    onSave={(t) => act("person_id" in t ? { action: "confirm", ...t } : { action: "new_person", ...t })} />
                )}
                {face.status !== "confirmed" && <button className="linkish" onClick={() => setMode("new")}>New person with relation and birth year</button>}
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
                      <strong>{label.get(p.id)}</strong>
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
