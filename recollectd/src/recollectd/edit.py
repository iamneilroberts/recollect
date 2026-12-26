"""Photo edits (job kind 'edit', worker/src/adjust.ts): the edited copies of a photo, made from its original plus the
params a person saved in the photo view's "Adjust photo". The original is only read; no browser pixels are used and
no AI service sees the image.

The base is the gallery copy made again from the original: the enhanced copy (with the kept restoration's fixes when
there is one, restore.py) or the untouched crop ('original'). Then the sliders (adjust.py, the same math as the
browser preview), then the crop, a box in fractions of that copy, so face boxes stay in the plain copy's coordinates.
"""
import shutil
from pathlib import Path

import numpy as np
from PIL import Image

from recollectd import adjust as adjust_
from recollectd.restore import JPEG_Q, Dropped, _fetch_original, _open, restore
from recollectd.stage0 import _dpi, make_derivatives
from recollectd.uploader import UploadError

VERSION = 1


def crop_box(size: tuple[int, int], c: dict | None) -> tuple[int, int, int, int] | None:
    """Pixel box (left, top, right, bottom) of a crop {x, y, w, h} (fractions) on a picture of size (w, h); at least 1 px."""
    if not c:
        return None
    w, h = size
    x0, y0 = min(max(round(c["x"] * w), 0), w - 1), min(max(round(c["y"] * h), 0), h - 1)
    x1, y1 = min(max(round((c["x"] + c["w"]) * w), x0 + 1), w), min(max(round((c["y"] + c["h"]) * h), y0 + 1), h)
    return x0, y0, x1, y1


def edit(im: Image.Image, dpi: int | None, p: dict, colorizer=None) -> tuple[Image.Image, dict]:
    """The edited full-size picture for job payload p, and how it was made."""
    r = p.get("restore") if p.get("base") != "original" else None
    if r:
        out, rs = restore(im, dpi, r.get("fixes") or [], r.get("base") or "enhanced", colorizer, r.get("adjust"), p.get("capture"))
    else:
        out, rs = restore(im, dpi, [], "plain" if p.get("base") == "original" else "enhanced", capture=p.get("capture"))
    settings = {"v": VERSION, "base": p.get("base") or "enhanced", "restore": rs}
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
        with _open(_fetch_original(up, pid, p["ext"], d)) as im:
            out, settings = edit(im, _dpi(im), p, colorizer)
        out.save(d / "full.jpg", "JPEG", quality=JPEG_Q)
        make_derivatives(out, d / "web.webp", d / "thumb.webp")
        for part, ctype in (("full", "image/jpeg"), ("web", "image/webp"), ("thumb", "image/webp")):
            f = d / ("full.jpg" if part == "full" else f"{part}.webp")
            try:
                up._req("PUT", f"/agent/edits/{pid}/{key}/{part}", content=f.read_bytes(), headers={"Content-Type": ctype})
            except UploadError as e:
                if " -> 409 " in str(e):
                    raise Dropped("a newer edit of this photo replaced this one") from e
                raise
        return {"width": out.width, "height": out.height, "settings": settings}
    finally:
        shutil.rmtree(d, ignore_errors=True)
