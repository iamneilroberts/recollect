import { useCallback, useEffect, useRef, useState } from "react";
import { type Adjust, adjustPixels, autoAdjust, EDIT_SLIDERS, type EditSlider, moved } from "./adjust";
import { api, imgUrl, usePoll, type PhotoDetail } from "./api";

// "Adjust photo" (worker/src/adjust.ts): Auto-adjust, sliders and crop, saved as parameters. The photo view shows a
// preview drawn here from the plain copy until the home computer has made the edited copies; then the Worker serves
// those at /img/web and /img/thumb. Face boxes stay in the plain copy's coordinates and are moved here for display.

export type Box = { x: number; y: number; w: number; h: number };
type Params = { adjust?: Adjust; crop?: Box };
type Edit = { id: string; kind: "edit" | "revert"; params: Params | null; base: string; reverts_to: string | null; by: string; created_at: number };
type Face = Box & { name: string };
type EditState = {
  can_edit: boolean; why_not: string | null; crop_guard: boolean; faces: Face[]; current: Edit | null; bake: "ready" | "baking" | "failed" | null;
  copies_v: number; edited: boolean; history: Edit[];
};
export type EditHook = ReturnType<typeof useEdit>;

const LABELS: Record<EditSlider, string> = {
  brightness: "Brightness", contrast: "Contrast", saturation: "Color strength", warmth: "Warmth (cool ↔ warm)",
  tint: "Tint (green ↔ magenta)", shadows: "Shadows", highlights: "Highlights",
};
const PREVIEW_SIDE = 1600, EDITOR_SIDE = 900, MIN = 0.05;

/** The photo's edit state, polled while the edited copies are being made; `onBaked` runs when they land (new copies_v). */
export function useEdit(id: string, onBaked: () => void) {
  const [st, setSt] = useState<EditState | null>(null);
  const [open, setOpen] = useState(false);
  const load = useCallback(async () => {
    try { setSt(await api<EditState>("GET", `/api/photos/${id}/edits`)); } catch { /* the photo view shows the plain copy */ }
  }, [id]);
  useEffect(() => { setSt(null); load(); }, [load]);
  usePoll(load, 5000, st?.bake === "baking");
  const was = useRef(st?.bake);
  useEffect(() => {
    if (was.current === "baking" && st?.bake === "ready") onBaked();
    was.current = st?.bake;
  }, [st?.bake]); // eslint-disable-line react-hooks/exhaustive-deps
  return { st, load, open, setOpen };
}

/** The crop to show faces through, or null (none, or while placing a face on the plain copy). */
export const shownCrop = (ed: EditHook, plain: boolean) => (!plain && ed.st?.current?.params?.crop) || null;

/** Face boxes (plain-copy coordinates) moved into a crop and clipped to it; faces outside it are left out. */
export function cropFaces<F extends Box>(faces: F[], c: Box | null): F[] {
  if (!c) return faces;
  return faces.flatMap((f) => {
    const x0 = Math.max(0, (f.x - c.x) / c.w), y0 = Math.max(0, (f.y - c.y) / c.h);
    const x1 = Math.min(1, (f.x + f.w - c.x) / c.w), y1 = Math.min(1, (f.y + f.h - c.y) / c.h);
    return x1 - x0 > 0.01 && y1 - y0 > 0.01 ? [{ ...f, x: x0, y: y0, w: x1 - x0, h: y1 - y0 }] : [];
  });
}

/** The photo view's picture: the edited copy once made, a preview of the edit until then, else the plain copy. */
export function EditedImage({ photo, ed, plain, onSize }: { photo: PhotoDetail; ed: EditHook; plain: boolean; onSize: (s: { w: number; h: number }) => void }) {
  const cur = ed.st?.current;
  const size = (e: React.SyntheticEvent<HTMLImageElement>) => onSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight });
  if (cur && !plain && ed.st!.bake !== "ready")
    return <Preview src={`/img/web/${photo.id}?base=1&v=${ed.st!.copies_v}`} params={cur.params!} max={PREVIEW_SIDE} onSize={onSize} />;
  if (ed.st?.edited) return <img src={`/img/web/${photo.id}?v=${ed.st.copies_v}${plain ? "&base=1" : ""}`} alt="" onLoad={size} />;
  return <img src={imgUrl("web", photo)} alt="" onLoad={size} />;
}

/** Loads an image's pixels (stored orientation), scaled so the longer side is at most `max`. */
function usePixels(src: string, max: number) {
  const [px, setPx] = useState<ImageData | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.round(img.naturalWidth * k)); cv.height = Math.max(1, Math.round(img.naturalHeight * k));
      const ctx = cv.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      setPx(ctx.getImageData(0, 0, cv.width, cv.height));
    };
    img.onerror = () => setFailed(true);
    img.src = src;
    return () => { img.onload = null; img.onerror = null; };
  }, [src, max]);
  return { px, failed };
}

/** The adjusted pixels of `px` (cropped to `crop` when given) on a canvas, unrotated. */
function render(px: ImageData, adj: Adjust, crop?: Box | null) {
  const out = new ImageData(px.width, px.height);
  if (Object.keys(moved(adj)).length) adjustPixels(px.data, out.data, adj); else out.data.set(px.data);
  const cv = document.createElement("canvas");
  cv.width = px.width; cv.height = px.height;
  cv.getContext("2d")!.putImageData(out, 0, 0);
  if (!crop) return cv;
  const c = document.createElement("canvas");
  const [sx, sy, sw, sh] = [crop.x * px.width, crop.y * px.height, Math.max(1, crop.w * px.width), Math.max(1, crop.h * px.height)];
  c.width = Math.round(sw); c.height = Math.round(sh);
  c.getContext("2d")!.drawImage(cv, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c;
}

/** The edit drawn from the plain copy, sized like the edited copy will be (the photo view rotates it like the photo). */
function Preview({ src, params, max, onSize }: { src: string; params: Params; max: number; onSize: (s: { w: number; h: number }) => void }) {
  const { px, failed } = usePixels(src, max);
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!px || !ref.current) return;
    const c = render(px, params.adjust ?? {}, params.crop);
    ref.current.width = c.width; ref.current.height = c.height;
    ref.current.getContext("2d")!.drawImage(c, 0, 0);
    onSize({ w: c.width, h: c.height });
  }, [px, params]); // eslint-disable-line react-hooks/exhaustive-deps
  if (failed) return <img src={src} alt="" />;
  return <canvas ref={ref} className="editpreview" aria-label="Your edit (the sharper copy is being made)" />;
}

// ---- display <-> stored coordinates for a clockwise CSS rotation (as PhotoView's shown) ----
const turn = (b: Box, rot: number): Box => {
  const pts = [[b.x, b.y], [b.x + b.w, b.y + b.h]].map(([x, y]) => (rot === 90 ? [1 - y, x] : rot === 180 ? [1 - x, 1 - y] : rot === 270 ? [y, 1 - x] : [x, y]));
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.abs(xs[1] - xs[0]), h: Math.abs(ys[1] - ys[0]) };
};
const toStored = (b: Box, rot: number) => turn(b, (360 - rot) % 360);
/** Faces a crop (stored coordinates) would cut; the Worker refuses such a crop from a member (adjust.ts cutFaces). */
const EPS = 0.002;
const cutFaces = (faces: Face[], c: Box) => faces.filter((f) => f.x < c.x - EPS || f.y < c.y - EPS || f.x + f.w > c.x + c.w + EPS || f.y + f.h > c.y + c.h + EPS);
const and = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** Admin page: the switch that lets members confirmed in a photo adjust it (off at first: admins only). */
export function AdjustSwitch() {
  const [on, setOn] = useState<boolean | null>(null);
  const [msg, setMsg] = useState("");
  useEffect(() => { api<{ by_people: boolean }>("GET", "/api/adjust-setting").then((r) => setOn(r.by_people)).catch((e) => setMsg((e as Error).message)); }, []);
  const set = async (v: boolean) => {
    setOn(v); // at once; put back if the save fails
    try { setOn((await api<{ by_people: boolean }>("PUT", "/api/adjust-setting", { by_people: v })).by_people); setMsg(""); } catch (e) { setOn(!v); setMsg((e as Error).message); }
  };
  return (
    <section className="card">
      <h3>Adjust photo</h3>
      <label className="row"><input type="checkbox" checked={!!on} disabled={on === null} onChange={(e) => set(e.target.checked)} /> Let people in a photo adjust it</label>
      <p className="sub">{on ? "Members who are confirmed in a photo can adjust, crop and undo edits to it. They can't crop a confirmed person out." : "Off: only admins can adjust, crop or undo edits."} The original scan is never changed.</p>
      {msg && <p className="error">{msg}</p>}
    </section>
  );
}

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(t).toLocaleDateString();
};
function what(e: Edit) {
  if (e.kind === "revert") return e.params ? "went back to an earlier version" : "went back to the original";
  return [e.params?.adjust ? "adjusted colors and light" : "", e.params?.crop ? "cropped" : ""].filter(Boolean).join(" and ");
}

type Handle = "nw" | "ne" | "sw" | "se" | "move";

/** The editor: a full-screen sheet on phones. Save sends params only; the home computer makes the copies. */
export function AdjustEditor({ photo, ed, onClose, onSaved }: { photo: PhotoDetail; ed: EditHook; onClose: () => void; onSaved: () => void }) {
  const cur = ed.st?.current ?? null;
  const rot0 = ((photo.rotation % 360) + 360) % 360;
  const [rot, setRot] = useState(rot0);
  const [adj, setAdj] = useState<Adjust>(cur?.params?.adjust ?? {});
  const [crop, setCrop] = useState<Box | null>(cur?.params?.crop ? turn(cur.params.crop, rot0) : null); // display coordinates
  const [touched, setTouched] = useState(false); // the crop was changed here (else the one in place is sent back as it is)
  const [aspect, setAspect] = useState<string>("Free");
  const [cropping, setCropping] = useState(false);
  const [more, setMore] = useState(false);
  const [hist, setHist] = useState(false);
  const [before, setBefore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const { px, failed } = usePixels(`/img/web/${photo.id}?base=1&v=${ed.st?.copies_v ?? photo.copies_v}`, EDITOR_SIDE);
  const ref = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ h: Handle; x: number; y: number; r: Box } | null>(null);

  // the picture, rotated like the photo; uncropped, so the crop box can be moved anywhere
  useEffect(() => {
    if (!px || !ref.current) return;
    const frame = requestAnimationFrame(() => {
      const src = render(px, before ? {} : adj), cv = ref.current;
      if (!cv) return;
      const side = rot % 180 !== 0;
      cv.width = side ? src.height : src.width; cv.height = side ? src.width : src.height;
      const ctx = cv.getContext("2d")!;
      ctx.translate(cv.width / 2, cv.height / 2);
      ctx.rotate((rot * Math.PI) / 180);
      ctx.drawImage(src, -src.width / 2, -src.height / 2);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    });
    return () => cancelAnimationFrame(frame);
  }, [px, adj, rot, before]);

  const side = rot % 180 !== 0;
  const [DW, DH] = px ? (side ? [px.height, px.width] : [px.width, px.height]) : [1, 1];
  const ratios: Record<string, number | null> = {
    Free: null, Original: DW / DH, Square: 1, "4:3": DW >= DH ? 4 / 3 : 3 / 4, "3:2": DW >= DH ? 3 / 2 : 2 / 3,
  };
  const pick = (name: string) => {
    setAspect(name);
    setCropping(true);
    setTouched(true);
    const r = ratios[name];
    if (r === null) return setCrop(crop ?? { x: 0.05, y: 0.05, w: 0.9, h: 0.9 });
    // the largest box of that shape, centered on the current crop (or the photo)
    const c = crop ?? { x: 0, y: 0, w: 1, h: 1 }, cx = c.x + c.w / 2, cy = c.y + c.h / 2;
    let w = 1, h = (w * DW) / (DH * r);
    if (h > 1) { h = 1; w = (h * DH * r) / DW; }
    setCrop({ w, h, x: Math.min(Math.max(cx - w / 2, 0), 1 - w), y: Math.min(Math.max(cy - h / 2, 0), 1 - h) });
  };
  const down = (h: Handle) => (e: React.PointerEvent) => {
    if (!crop) return;
    e.preventDefault(); e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { h, x: e.clientX, y: e.clientY, r: crop };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current, el = box.current;
    if (!d || !el) return;
    const rect = el.getBoundingClientRect();
    const dx = (e.clientX - d.x) / rect.width, dy = (e.clientY - d.y) / rect.height, r = d.r;
    setTouched(true);
    if (d.h === "move") return setCrop({ ...r, x: Math.min(Math.max(r.x + dx, 0), 1 - r.w), y: Math.min(Math.max(r.y + dy, 0), 1 - r.h) });
    const sx = d.h.includes("w") ? -1 : 1, sy = d.h.includes("n") ? -1 : 1;
    const ax = sx < 0 ? r.x + r.w : r.x, ay = sy < 0 ? r.y + r.h : r.y; // the corner that stays put
    const px0 = (sx < 0 ? r.x : r.x + r.w) + dx, py0 = (sy < 0 ? r.y : r.y + r.h) + dy;
    const wMax = sx < 0 ? ax : 1 - ax, hMax = sy < 0 ? ay : 1 - ay;
    let w = Math.min(Math.max(sx * (px0 - ax), MIN), wMax), h = Math.min(Math.max(sy * (py0 - ay), MIN), hMax);
    const ar = ratios[aspect];
    if (ar) {
      h = (w * DW) / (DH * ar);
      if (h > hMax) { h = hMax; w = (h * DH * ar) / DW; }
    }
    setCrop({ w, h, x: sx < 0 ? ax - w : ax, y: sy < 0 ? ay - h : ay });
  };
  const up = () => { drag.current = null; };

  const rotate = () => {
    const next = (rot + 90) % 360;
    if (crop) setCrop(turn(toStored(crop, rot), next));
    setRot(next);
  };

  async function run(fn: () => Promise<unknown>, done: string, close = true) {
    setBusy(true); setMsg("");
    try {
      await fn();
      await ed.load();
      onSaved();
      if (close) onClose(); else setMsg(done);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const save = () => run(async () => {
    if (rot !== rot0) await api("PATCH", `/api/photos/${photo.id}`, { rotation: rot }); // the photo's own turn, as More > Rotate
    const keep = touched ? (crop ? toStored(crop, rot) : undefined) : cur?.params?.crop;
    const params: Params = { ...(Object.keys(moved(adj)).length ? { adjust: moved(adj) } : {}), ...(keep ? { crop: keep } : {}) };
    if (JSON.stringify(params) === JSON.stringify(cur?.params ?? {}) && (cur?.base ?? "enhanced") === "enhanced") return; // nothing new: no history row
    if (params.adjust || params.crop) await api("POST", `/api/photos/${photo.id}/edits`, { params, base: "enhanced" });
    else if (cur) await api("POST", `/api/photos/${photo.id}/edits/revert`, { to: null });
  }, "Saved");
  const revert = (to: string | null) => run(async () => {
    await api("POST", `/api/photos/${photo.id}/edits/revert`, { to });
    const target = to ? ed.st?.history.find((h) => h.id === to)?.params : null;
    setAdj(target?.adjust ?? {});
    setCrop(target?.crop ? turn(target.crop, rot) : null);
    setTouched(false);
  }, to ? "Went back to that version." : "Back to the original. Every version is still listed here.", false);

  const any = Object.keys(moved(adj)).length > 0 || !!crop;
  const faces = ed.st?.faces ?? [];
  const cut = crop && touched && ed.st?.crop_guard ? cutFaces(faces, toStored(crop, rot)) : []; // a crop in place may stay (adjust.ts)
  const cutMsg = cut.length ? `This crop would cut out ${and([...new Set(cut.map((f) => f.name))])}. Ask an admin if it should.` : "";
  const hold = (on: boolean) => (e: React.PointerEvent) => { e.preventDefault(); setBefore(on); };
  return (
    <div className="adjsheet" role="dialog" aria-label="Adjust photo">
      <div className="adjhead">
        <button className="big" onClick={onClose} disabled={busy}>Cancel</button>
        <strong>Adjust photo</strong>
        <button className="big primary" onClick={save} disabled={busy || !px || !!cutMsg}>{busy ? "Saving…" : "Save"}</button>
      </div>
      <div className="adjstage">
        {failed ? <p className="error">The photo could not be loaded.</p> : !px ? <p className="sub">Loading…</p> : (
          <div className={"adjbox" + (cropping ? " cropping" : "")} ref={box} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
            <canvas ref={ref} aria-label="Preview of your changes" />
            {cropping && faces.map((f, i) => {
              const d = turn(f, rot);
              return <span key={i} className={"cropface" + (cut.includes(f) ? " out" : "")} title={f.name}
                style={{ left: `${d.x * 100}%`, top: `${d.y * 100}%`, width: `${d.w * 100}%`, height: `${d.h * 100}%` }} />;
            })}
            {crop && (
              <div className="cropbox" style={{ left: `${crop.x * 100}%`, top: `${crop.y * 100}%`, width: `${crop.w * 100}%`, height: `${crop.h * 100}%` }}
                onPointerDown={cropping ? down("move") : undefined}>
                {cropping && (["nw", "ne", "sw", "se"] as const).map((h) => (
                  <span key={h} className={`ch ${h}`} onPointerDown={down(h)} role="slider" aria-label={`Crop corner ${h}`} aria-valuenow={0} />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="adjtools">
        <button className="big primary adjauto" disabled={!px || busy} onClick={() => px && setAdj(autoAdjust(px.data))}>✨ Auto-adjust</button>
        <div className="row">
          <button className={"big" + (cropping ? " on" : "")} aria-pressed={cropping} onClick={() => { setCropping(!cropping); if (!crop) pick(aspect); }}>✂ Crop</button>
          <button className="big" onClick={rotate}>↻ Rotate</button>
          <button className="big" onPointerDown={hold(true)} onPointerUp={hold(false)} onPointerLeave={hold(false)} onPointerCancel={hold(false)}
            onContextMenu={(e) => e.preventDefault()} disabled={!any}>Hold to compare</button>
        </div>
        {cropping && (
          <div className="chips" role="group" aria-label="Crop shape">
            {Object.keys(ratios).map((k) => <button key={k} className={"chip" + (aspect === k ? " on" : "")} aria-pressed={aspect === k} onClick={() => pick(k)}>{k}</button>)}
            {crop && <button className="chip" onClick={() => { setCrop(null); setCropping(false); setTouched(true); }}>No crop</button>}
          </div>
        )}
        <button className="big adjmore" aria-expanded={more} onClick={() => setMore(!more)}>More adjustments {more ? "▴" : "▾"}</button>
        {more && (
          <div className="adjsliders">
            {EDIT_SLIDERS.map((k) => (
              <div key={k} className="slider">
                <div className="slabel">
                  <span>{LABELS[k]}</span>
                  <span className="sval">{adj[k] ? (adj[k]! > 0 ? `+${adj[k]}` : adj[k]) : "0"}</span>
                  <button className="chip" aria-label={`Reset ${LABELS[k]}`} disabled={!adj[k]} onClick={() => setAdj({ ...adj, [k]: 0 })}>Reset</button>
                </div>
                <input type="range" min={-100} max={100} step={1} value={adj[k] ?? 0} aria-label={LABELS[k]} onChange={(e) => setAdj({ ...adj, [k]: Number(e.target.value) })} />
              </div>
            ))}
            <button className="big" disabled={!any && rot === rot0} onClick={() => { setAdj({}); setCrop(null); setCropping(false); setRot(rot0); setTouched(true); }}>Reset all</button>
          </div>
        )}
        <button className="big adjmore" aria-expanded={hist} onClick={() => setHist(!hist)}>Edit history {hist ? "▴" : "▾"}</button>
        {hist && (
          <div className="adjhist">
            {!ed.st?.history.length ? <p className="sub">No edits yet. The original scan is always kept.</p> : (
              <ul>
                {ed.st.history.map((h, i) => (
                  <li key={h.id}>
                    <span><strong>{h.by}</strong> {what(h)} · {ago(h.created_at)}{i === 0 ? " · showing now" : ""}</span>
                    {i > 0 && h.kind === "edit" && h.params && <button className="chip" disabled={busy} onClick={() => revert(h.id)}>Use this</button>}
                  </li>
                ))}
              </ul>
            )}
            {cur && <button className="big" disabled={busy} onClick={() => revert(null)}>Back to the original</button>}
          </div>
        )}
        {cutMsg && <p className="error" role="alert">{cutMsg}</p>}
        {ed.st?.bake === "failed" && <p className="error">The home computer could not make the edited copy; the preview shows your edit. Save again to retry later.</p>}
        {msg && <p className="note" role="status">{msg}</p>}
        <p className="sub">The original scan is never changed. Saved edits are listed under Edit history, and anyone who can edit this photo can go back.</p>
      </div>
    </div>
  );
}
