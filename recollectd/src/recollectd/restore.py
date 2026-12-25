"""Restoration (issue #7) and the viewable copy of a TIFF original. Runs on the homelab only; images go nowhere but
back to the Worker, and no AI service sees them. The original is only read: every result is a new copy.

A restoration starts from the original, cropped exactly like the gallery copies (so face boxes still fit), then
applies the fixes a person picked, in this order: dust and scratches, fading, colors (black-and-white only), the
Adjust sliders (adjust.py, the same math as the browser preview), upscale.
The settings returned are everything needed to make the same copies again.
"""
import logging
import shutil
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps

from recollectd import adjust as adjust_
from recollectd.colour import profile
from recollectd.enhance import enhance
from recollectd.remote import SUFFIX, Unreadable
from recollectd.uploader import UploadError
from recollectd.stage0 import _dpi, crop_to_print, flatten, make_derivatives, prepare, to_8bit

log = logging.getLogger("recollectd")
VERSION = 1
FIXES = ("dust", "fade", "colorize", "upscale")  # also the order they run in
# dust and scratches: a pixel that differs from its 5 x 5 median by more than DUST_K noise units (MAD) and at least
# DUST_MIN levels is a candidate; candidates that form a small blob (a speck) or a thin long line (a scratch) are filled in
DUST_MEDIAN, DUST_K, DUST_MIN = 5, 6.0, 20
SPECK_SIDE = 0.004            # a speck covers at most (this x the short side)^2 pixels, and at least 12
SCRATCH_LEN, SCRATCH_W = 0.03, 3.0  # a scratch is at least this x the short side long and at most this wide on average
DUST_MAX_FRACTION = 0.01      # more than this is picture texture, not dust: raise the threshold until under it
INPAINT_RADIUS = 3
# fading: a full per-channel levels stretch (ME uses 80% of one, with limits), local contrast, and back some color
FADE_PCT = (1.0, 99.0)
FADE_MIN_SPAN = 0.2
CLAHE_LIMIT = 1.5
CHROMA_TARGET, CHROMA_MAX_BOOST = 18.0, 1.35  # median Lab chroma of an unfaded color print is around this
# upscaling: Lanczos plus a light unsharp mask. No learned model: see docs/DESIGN.md "Restoration"
UPSCALE, UPSCALE_MAX_SIDE = 2.0, 6000
SHARPEN_SIGMA, SHARPEN_AMOUNT = 1.0, 0.5
COLOR_SIZE = 256              # the colorization model sees the lightness at this size
JPEG_Q = 92


def remove_dust(a: np.ndarray) -> tuple[np.ndarray, dict]:
    g = cv2.cvtColor(a, cv2.COLOR_RGB2GRAY)
    d = np.abs(g.astype(np.int16) - cv2.medianBlur(g, DUST_MEDIAN))
    noise = 1.4826 * float(np.median(d))
    t = max(DUST_MIN, DUST_K * noise)
    short = min(g.shape)
    speck_max = max(12, (SPECK_SIDE * short) ** 2)
    for _ in range(6):
        n, labels, st, _c = cv2.connectedComponentsWithStats((d > t).astype(np.uint8), connectivity=8)
        area, length = st[1:, cv2.CC_STAT_AREA], np.maximum(st[1:, cv2.CC_STAT_WIDTH], st[1:, cv2.CC_STAT_HEIGHT])
        speck = area <= speck_max
        scratch = (length >= SCRATCH_LEN * short) & (area / length <= SCRATCH_W)
        mask = np.concatenate([[False], speck | scratch])[labels]
        if mask.mean() <= DUST_MAX_FRACTION:
            break
        t *= 1.5
    params = {"t": round(t, 1), "specks": int(speck.sum()), "scratches": int((scratch & ~speck).sum()),
              "pixels": round(float(mask.mean()), 5)}
    if not mask.any():
        return a, params
    m = cv2.dilate(mask.astype(np.uint8) * 255, np.ones((3, 3), np.uint8))
    return cv2.inpaint(a, m, INPAINT_RADIUS, cv2.INPAINT_TELEA), params


def fix_fade(a: np.ndarray) -> tuple[np.ndarray, dict]:
    f = a.astype(np.float32) / 255
    sample = f[::4, ::4].reshape(-1, 3)
    lo, hi = np.percentile(sample, FADE_PCT[0], 0), np.percentile(sample, FADE_PCT[1], 0)
    hi = np.maximum(hi, lo + FADE_MIN_SPAN)
    f = np.clip((f - lo) / (hi - lo), 0, 1)
    lab = cv2.cvtColor(f, cv2.COLOR_RGB2Lab)
    L8 = np.clip(lab[..., 0] * 2.55 + .5, 0, 255).astype(np.uint8)
    lab[..., 0] = cv2.createCLAHE(CLAHE_LIMIT, (8, 8)).apply(L8).astype(np.float32) / 2.55
    chroma = float(np.median(np.hypot(lab[::4, ::4, 1], lab[::4, ::4, 2])))
    boost = 1.0 if chroma < 2 else float(np.clip(CHROMA_TARGET / chroma, 1.0, CHROMA_MAX_BOOST))  # < 2: black and white
    lab[..., 1:] *= boost
    out = np.clip(cv2.cvtColor(lab, cv2.COLOR_Lab2RGB) * 255 + .5, 0, 255).astype(np.uint8)
    return out, {"lo": lo.astype(float).round(3).tolist(), "hi": hi.astype(float).round(3).tolist(),
                 "clahe": CLAHE_LIMIT, "chroma": round(boost, 3)}


class Dropped(Unreadable):
    """The person asked for another restoration (or discarded this one) while it was being made: no retry."""


class Colorizer:
    """The ECCV16 colorization model (Zhang et al., BSD-2-Clause) as ONNX, made by scripts/fetch_colorizer.py.
    Optional: when the file is missing, "add colors" is skipped and the person is told."""
    NAME = "eccv16"

    def __init__(self, path: Path):
        self.path, self._session = path, None

    @property
    def available(self) -> bool:
        return self.path.is_file()

    def __call__(self, l: np.ndarray) -> np.ndarray:
        """l: (L - 50) / 100, 1x1xHxW. Returns a and b over 110, 1x2x(H/4)x(W/4)."""
        if self._session is None:
            import onnxruntime as ort
            self._session = ort.InferenceSession(str(self.path), providers=["CPUExecutionProvider"])
        return self._session.run(["ab"], {"l": l.astype(np.float32)})[0]


def colorize(a: np.ndarray, model) -> tuple[np.ndarray, dict]:
    """An AI guess at colors for a black-and-white photo: the lightness is kept, only a and b come from the model."""
    lab = cv2.cvtColor(a.astype(np.float32) / 255, cv2.COLOR_RGB2Lab)
    small = cv2.resize(lab[..., 0], (COLOR_SIZE, COLOR_SIZE), interpolation=cv2.INTER_AREA)
    ab = model(((small - 50) / 100)[None, None])[0].transpose(1, 2, 0) * 110
    lab[..., 1:] = cv2.resize(ab, (a.shape[1], a.shape[0]), interpolation=cv2.INTER_CUBIC)
    out = np.clip(cv2.cvtColor(lab, cv2.COLOR_Lab2RGB) * 255 + .5, 0, 255).astype(np.uint8)
    return out, {"model": getattr(model, "NAME", "custom"), "guess": True}


def upscale(a: np.ndarray) -> tuple[np.ndarray, dict]:
    h, w = a.shape[:2]
    f = min(UPSCALE, UPSCALE_MAX_SIDE / max(h, w))
    if f < 1.1:
        return a, {"factor": 1.0, "note": "already large"}
    out = cv2.resize(a, (round(w * f), round(h * f)), interpolation=cv2.INTER_LANCZOS4)
    blur = cv2.GaussianBlur(out, (0, 0), SHARPEN_SIGMA)
    out = cv2.addWeighted(out, 1 + SHARPEN_AMOUNT, blur, -SHARPEN_AMOUNT, 0)
    return out, {"method": "lanczos+unsharp", "factor": round(f, 3), "sigma": SHARPEN_SIGMA, "amount": SHARPEN_AMOUNT}


def restore(im: Image.Image, dpi: int | None, fixes: list[str], base: str = "enhanced",
            colorizer=None, adjust: dict | None = None, capture: dict | None = None) -> tuple[Image.Image, dict]:
    """base 'enhanced' starts from the automatic fixes (slice ME, run again: "re-enhance"); 'plain' from the
    untouched crop ("reset enhancement"). adjust: the slider values. capture: a phone capture's {quad} (#22), cut like
    its gallery copies. Returns the restored full-size picture and its
    settings."""
    if capture:
        im = to_8bit(ImageOps.exif_transpose(im)).convert("RGB")
        crop = flatten(im, capture["quad"]) if capture.get("quad") else crop_to_print(im, dpi)
    else:
        crop = crop_to_print(to_8bit(im).convert("RGB"), dpi)
    enhanced, ep = enhance(crop, scanner=not capture)
    settings: dict = {"v": VERSION, "base": base, "enhance": ep if base == "enhanced" else None}
    a = np.asarray(enhanced if base == "enhanced" else crop)
    skipped = {}
    sliders = adjust_.clean(adjust)
    for fix in FIXES:
        if fix == "upscale" and sliders:  # the sliders go on before upscaling: same look, fewer pixels
            a = adjust_.adjust(a, sliders)
            settings["adjust"] = {"v": adjust_.VERSION, **sliders}
        if fix not in fixes:
            continue
        if fix == "colorize" and not ep["bw"]:
            skipped[fix] = "not a black-and-white photo"
        elif fix == "colorize" and (colorizer is None or not getattr(colorizer, "available", True)):
            skipped[fix] = "not set up on the home computer"
        else:
            run = {"dust": remove_dust, "fade": fix_fade, "upscale": upscale,
                   "colorize": lambda x: colorize(x, colorizer)}[fix]
            a, settings[fix] = run(a)
    if skipped:
        settings["skipped"] = skipped
    return Image.fromarray(np.ascontiguousarray(a)), settings


def _fetch_original(up, photo_id: str, ext: str, d: Path) -> Path:
    src = d / f"original{SUFFIX[ext]}"
    up.download(f"/agent/backup/original/{photo_id}", src)
    return src


def _open(src: Path) -> Image.Image:
    try:
        im = Image.open(src)
        im.load()
        return im
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError) as e:
        raise Unreadable("the original is not a readable image") from e


def restore_job(up, p: dict, work: Path, colorizer=None) -> dict:
    """Makes the restored copies (full-size JPEG, web, thumb) and puts them to the Worker; the result is the settings."""
    rid = p["restoration_id"]
    d = work / "restore" / rid
    d.mkdir(parents=True, exist_ok=True)
    try:
        with _open(_fetch_original(up, p["photo_id"], p["ext"], d)) as im:
            out, settings = restore(im, _dpi(im), p.get("fixes") or [], p.get("base") or "enhanced", colorizer,
                                    p.get("adjust"), p.get("capture"))
        out.save(d / "full.jpg", "JPEG", quality=JPEG_Q)
        make_derivatives(out, d / "web.webp", d / "thumb.webp")
        for part, ctype in (("full", "image/jpeg"), ("web", "image/webp"), ("thumb", "image/webp")):
            f = d / ("full.jpg" if part == "full" else f"{part}.webp")
            try:
                up._req("PUT", f"/agent/restorations/{rid}/{part}", content=f.read_bytes(), headers={"Content-Type": ctype})
            except UploadError as e:
                if " -> 409 " in str(e):
                    raise Dropped("this restoration was dropped while it was being made") from e
                raise
        try:  # the web copy's main colours (#31): they become the photo's if someone keeps this restoration
            with Image.open(d / "web.webp") as web:
                colours = profile(web)
        except Exception as e:  # never blocks a restoration; the colour backfill names them later
            log.warning("%s: no colours (%s)", rid, e)
            colours = None
        return {"settings": settings, "width": out.width, "height": out.height, "colours": colours}
    finally:
        shutil.rmtree(d, ignore_errors=True)


def view_copy(src: Path, dest: Path) -> tuple[int, int]:
    """A copy of the original that browsers can show (for TIFF scans): every pixel, no crop, no fixes."""
    with _open(src) as im:
        out = to_8bit(im)
        extra = {k: v for k, v in (("icc_profile", im.info.get("icc_profile")), ("dpi", im.info.get("dpi"))) if v}
        out.save(dest, "JPEG", quality=JPEG_Q, subsampling=0, **extra)
        return out.size


def view_copy_job(up, p: dict, work: Path) -> dict:
    pid = p["view_of"]
    d = work / "view" / pid
    d.mkdir(parents=True, exist_ok=True)
    try:
        w, h = view_copy(_fetch_original(up, pid, p["ext"], d), d / "view.jpg")
        up._req("PUT", f"/agent/photos/{pid}/view", content=(d / "view.jpg").read_bytes(),
                headers={"Content-Type": "image/jpeg"})
        return {"width": w, "height": h}
    finally:
        shutil.rmtree(d, ignore_errors=True)


def recopy_job(up, p: dict, work: Path) -> dict:
    """The batch's kind changed: makes the web and thumb copies again from the original as that kind (crop, negative
    inversion, slide mount) and puts them to the Worker. The original is only read. The result says how they were made."""
    pid = p["recopy_of"]
    d = work / "recopy" / pid
    d.mkdir(parents=True, exist_ok=True)
    try:
        src = _fetch_original(up, pid, p["ext"], d)
        try:
            prep = prepare(src, d / "work", p["media"], scanner=p.get("scanner", True), quad=p.get("quad"))
        except (OSError, SyntaxError, ValueError, Image.DecompressionBombError) as e:
            raise Unreadable("the original is not a readable image") from e
        for part, f in (("web", prep.web), ("thumb", prep.thumb)):
            try:
                up._req("PUT", f"/agent/photos/{pid}/{part}", content=f.read_bytes(), headers={"Content-Type": "image/webp"})
            except UploadError as e:
                if " -> 409 " in str(e):
                    raise Dropped("this photo shows a restored copy someone kept; it was left as it is") from e
                raise
        return {"media": prep.media, "enhance": prep.enhance, "rotation": prep.rotation,
                "print_w_in": prep.print_w_in, "print_h_in": prep.print_h_in, "back_score": prep.back_score,
                "colours": prep.colours}
    finally:
        shutil.rmtree(d, ignore_errors=True)
