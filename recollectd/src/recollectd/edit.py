"""Photo edits (job kind 'edit', worker/src/adjust.ts): the edited copies of a photo, made from its original plus the
params a person saved in the photo view's "Adjust photo". The original is only read; no browser pixels are used and
no AI service sees the image.

The base is the gallery copy made again from the original, exactly as stage0 makes it for the photo's media kind
(stage0.gallery_copy: upright digital photos, inverted negatives, slide mounts, phone corners, the Z300 fix only for
its scans): the enhanced copy, or with 'original' the plain cut-out. When a restoration is kept, the gallery shows its
copy, so the base is that restoration made again (restore.py). Then the sliders (adjust.py, the same math as the
browser preview), then the crop, a box in fractions of that copy: the frame the face boxes are in.
"""
import shutil
from pathlib import Path

import numpy as np
from PIL import Image

from recollectd import adjust as adjust_
from recollectd.media import heic_to_jpeg
from recollectd.restore import JPEG_Q, Dropped, _fetch_original, _open, restore
from recollectd.stage0 import _dpi, gallery_copy, make_derivatives
from recollectd.uploader import UploadError

VERSION = 1
REPLACED = "a newer edit replaced it"  # the same words as REPLACED in worker/src/adjust.ts, which looks for them


def crop_box(size: tuple[int, int], c: dict | None) -> tuple[int, int, int, int] | None:
    """Pixel box (left, top, right, bottom) of a crop {x, y, w, h} (fractions) on a picture of size (w, h); at least 1 px."""
    if not c:
        return None
    w, h = size
    x0, y0 = min(max(round(c["x"] * w), 0), w - 1), min(max(round(c["y"] * h), 0), h - 1)
    x1, y1 = min(max(round((c["x"] + c["w"]) * w), x0 + 1), w), min(max(round((c["y"] + c["h"]) * h), y0 + 1), h)
    return x0, y0, x1, y1


def base(im: Image.Image, dpi: int | None, p: dict, colorizer=None) -> tuple[Image.Image, dict]:
    """The picture an edit applies to (see the module docstring) and how it was made."""
    r = p.get("restore") if p.get("base") != "original" else None
    if r:
        out, rs = restore(im, dpi, r.get("fixes") or [], r.get("base") or "enhanced", colorizer, r.get("adjust"), p.get("capture"))
        return out, {"restore": rs}
    g = gallery_copy(im, p.get("ext") or "", p.get("media") or "print", p.get("scanner", True), p.get("quad"), p.get("photo_id", ""), detect=False)
    return (g.plain if p.get("base") == "original" else g.copy), {"media": p.get("media") or "print", "enhance": g.enhance}


def edit(im: Image.Image, dpi: int | None, p: dict, colorizer=None) -> tuple[Image.Image, dict]:
    """The edited full-size picture for job payload p, and how it was made."""
    out, made = base(im, dpi, p, colorizer)
    settings = {"v": VERSION, "base": p.get("base") or "enhanced", **made}
    sliders = adjust_.clean(p.get("adjust"))
    if sliders:
        out = Image.fromarray(adjust_.adjust(np.asarray(out.convert("RGB")), sliders))
        settings["adjust"] = {"v": adjust_.VERSION, **sliders}
    box = crop_box(out.size, p.get("crop"))
    if box:
        out = out.crop(box)
        settings["crop"] = list(box)
    return out, settings


def edit_job(up, p: dict, work: Path, colorizer=None) -> dict:
    """Makes the edited copies (full-size JPEG, web, thumb) and puts them to the Worker under the edit's key."""
    pid, key = p["photo_id"], p["key"]
    d = work / "edit" / pid / key
    d.mkdir(parents=True, exist_ok=True)
    try:
        src = _fetch_original(up, pid, p["ext"], d)
        if p["ext"] == "heic":  # as stage0 opens it (libheif turns it upright)
            src = heic_to_jpeg(src, d / "decoded.jpg")
        with _open(src) as im:
            out, settings = edit(im, _dpi(im), p, colorizer)
        out.save(d / "full.jpg", "JPEG", quality=JPEG_Q)
        make_derivatives(out, d / "web.webp", d / "thumb.webp")
        for part, ctype in (("full", "image/jpeg"), ("web", "image/webp"), ("thumb", "image/webp")):
            f = d / ("full.jpg" if part == "full" else f"{part}.webp")
            try:
                up._req("PUT", f"/agent/edits/{pid}/{key}/{part}", content=f.read_bytes(), headers={"Content-Type": ctype})
            except UploadError as e:
                if " -> 409 " in str(e):
                    raise Dropped(REPLACED) from e
                raise
        return {"width": out.width, "height": out.height, "settings": settings}
    finally:
        shutil.rmtree(d, ignore_errors=True)
