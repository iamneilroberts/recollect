"""Stage 0: decode, find the print by columns, write web + thumb. The original is the scan file as is."""
import hashlib
import logging
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image

from recollectd.enhance import enhance
from recollectd.rotate import detect_rotation

log = logging.getLogger("recollectd")

MIN_BOX_FRACTION = 0.20
EXT = {".png": "png", ".jpg": "jpg", ".jpeg": "jpg", ".tif": "tif", ".tiff": "tif"}
CONTENT_TYPE = {"png": "image/png", "jpg": "image/jpeg", "tif": "image/tiff"}
MARGIN_IN = 0.05
DEFAULT_DPI = 300


@dataclass
class Prepared:
    dir: Path
    original: Path
    web: Path
    thumb: Path
    ext: str
    sha256: str
    bytes: int
    width: int
    height: int
    dpi: int | None
    print_w_in: float | None
    print_h_in: float | None
    enhance: dict | None = None  # settings used for the copies; None = copies not enhanced
    rotation: int = 0  # clockwise degrees that make the print upright (auto)


def _dpi(im: Image.Image) -> int | None:
    d = im.info.get("dpi")
    if not d or not d[0] or d[0] <= 0:
        return None
    return round(float(d[0]))


def to_8bit(im: Image.Image) -> Image.Image:
    """8-bit L or RGB with the same pixels. 16-bit greyscale (I;16, I) is scaled down, not clipped at 255. Keeps
    im.info (dpi, icc_profile). Shared by ingest (prepare) and restoration, so both crop the same picture."""
    if im.mode in ("I;16", "I;16B", "I;16L", "I"):
        a = np.asarray(im, dtype=np.float64)
        top = 65535.0 if a.max() > 255 else 255.0
        out = Image.fromarray((a * 255 / top + .5).astype(np.uint8), "L")
        out.info.update(im.info)
        return out
    return im if im.mode in ("L", "RGB") else im.convert("RGB")


def find_box(im: Image.Image) -> tuple[int, int, int, int] | None:
    """Print bounding box via the calibration prep.py method, or None."""
    a = np.asarray(im.convert("RGB")).astype(float).mean(axis=2)
    bg = np.median(np.concatenate([a[:, :20].ravel(), a[:, -20:].ravel()]))
    cols = np.where((np.abs(a - bg) > 20).mean(axis=0) > 0.02)[0]
    if not len(cols):
        return None
    return int(cols.min()), 0, int(cols.max()) + 1, im.size[1]


def crop_to_print(im: Image.Image, dpi: int | None) -> Image.Image:
    box = find_box(im)
    if box is None:
        return im
    x0, y0, x1, y1 = box
    w, h = im.size
    if (x1 - x0) < MIN_BOX_FRACTION * w:
        return im
    mg = round(MARGIN_IN * (dpi or DEFAULT_DPI))
    return im.crop((max(0, x0 - mg), max(0, y0 - mg), min(w, x1 + mg), min(h, y1 + mg)))


def make_derivatives(im: Image.Image, web: Path, thumb: Path) -> None:
    rgb = im.convert("RGB")
    for path, side in ((web, 2048), (thumb, 400)):
        c = rgb.copy()
        c.thumbnail((side, side), Image.LANCZOS)  # never upscales
        c.save(path, "WEBP", quality=85)


def prepare(src: Path, work_root: Path) -> Prepared:
    """Raises on undecodable input (caller moves it to rejected/)."""
    data = src.read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    with Image.open(src) as im:
        im.load()
        im = to_8bit(im)
        dpi = _dpi(im)
        w, h = im.size
        cropped = crop_to_print(im, dpi)
        d = work_root / sha
        d.mkdir(parents=True, exist_ok=True)
        cw, ch = cropped.size
        rotation = detect_rotation(cropped)  # before enhancement, on the plain crop
        try:
            copy_src, params = enhance(cropped)
        except Exception as e:  # enhancement must never block an upload
            log.warning("%s: enhancement failed (%s); plain copies", src.name, e)
            copy_src, params = cropped, None
        make_derivatives(copy_src, d / "web.webp", d / "thumb.webp")
    return Prepared(
        dir=d, original=src, web=d / "web.webp", thumb=d / "thumb.webp",
        ext=EXT[src.suffix.lower()], sha256=sha, bytes=len(data), width=w, height=h, dpi=dpi,
        print_w_in=round(cw / dpi, 3) if dpi else None,
        print_h_in=round(ch / dpi, 3) if dpi else None,
        enhance=params, rotation=rotation,
    )
