"""Stage 0: decode, find the print by columns, write web + thumb. The original is the scan file as is.
A batch's media (#5, #6) picks how the copies are made: see media.py."""
import hashlib
import logging
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps

from recollectd.backs import back_score
from recollectd.colour import profile
from recollectd.dhash import fingerprint
from recollectd.enhance import enhance
from recollectd.exif import camera_facts
from recollectd.media import crop_slide, heic_to_jpeg, invert_negative
from recollectd.rotate import detect_rotation

log = logging.getLogger("recollectd")

MIN_BOX_FRACTION = 0.20
EXT = {".png": "png", ".jpg": "jpg", ".jpeg": "jpg", ".tif": "tif", ".tiff": "tif", ".heic": "heic", ".heif": "heic"}
CONTENT_TYPE = {"png": "image/png", "jpg": "image/jpeg", "tif": "image/tiff", "heic": "image/heic"}
MARGIN_IN = 0.05
DEFAULT_DPI = 300
QUAD_MARGIN = 0.02  # a phone capture's corners are pushed out this share of the print's size, so no border is lost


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
    media: str = "print"
    facts: dict | None = None  # camera details of a digital photo (exif.camera_facts)
    back_score: float | None = None  # how much a print scan looks like a print's back (backs.py)
    dhash: str | None = None  # the web copy's difference hash at 4 turns, for "same print scanned twice?" (dhash.py)
    sharpness: float | None = None
    colours: list | None = None  # the web copy's main colours, for searching by colour (colour.py)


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


def flatten(im: Image.Image, quad: list[float]) -> Image.Image:
    """A phone photo of a print (#22) made flat: the corners (top-left, top-right, bottom-right, bottom-left, as shares
    of the upright photo) mapped to a rectangle, with a small margin. Used for the copies only; the original stays."""
    w, h = im.size
    q = np.array(quad, dtype=np.float32).reshape(4, 2) * [w, h]
    c = q.mean(axis=0)
    q = c + (q - c) * (1 + 2 * QUAD_MARGIN)
    side = lambda a, b: float(np.hypot(*(q[a] - q[b])))
    ow, oh = round(max(side(0, 1), side(3, 2))), round(max(side(0, 3), side(1, 2)))
    if ow < 16 or oh < 16:
        return im
    m = cv2.getPerspectiveTransform(q.astype(np.float32), np.float32([[0, 0], [ow, 0], [ow, oh], [0, oh]]))
    a = np.asarray(im.convert("RGB"))
    return Image.fromarray(cv2.warpPerspective(a, m, (ow, oh), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE))


def make_derivatives(im: Image.Image, web: Path, thumb: Path) -> None:
    rgb = im.convert("RGB")
    for path, side in ((web, 2048), (thumb, 400)):
        c = rgb.copy()
        c.thumbnail((side, side), Image.LANCZOS)  # never upscales
        c.save(path, "WEBP", quality=85)


def sha256_file(path: Path) -> str:
    """Read in chunks: a file is never held in memory whole just to hash it."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


@dataclass
class GalleryCopy:
    width: int            # the original, upright and 8-bit
    height: int
    dpi: int | None
    plain: Image.Image    # cut out like the gallery copy (print, slide mount or phone corners), negatives inverted
    copy: Image.Image     # the gallery copy: plain plus the automatic fixes (digital: plain)
    enhance: dict | None  # how copy was made from plain
    rotation: int         # clockwise degrees that make it upright (auto; 0 for digital or when not asked)


def gallery_copy(im: Image.Image, ext: str, media: str = "print", scanner: bool = True, quad: list[float] | None = None,
                 name: str = "", detect: bool = True) -> GalleryCopy:
    """The gallery copy of an opened original, as each media kind makes it. Shared by prepare and the photo edits
    (edit.py), so an edit's base has exactly the gallery copy's pixels and frame. The original is only read."""
    digital = media == "digital"
    # a camera's turn flag: the copies are made upright (libheif already turned a HEIC)
    if (digital or not scanner) and ext != "heic":
        im = ImageOps.exif_transpose(im)
    im = to_8bit(im)  # 16-bit scans are scaled, not clipped (every media kind)
    dpi = None if digital else _dpi(im)
    w, h = im.size
    if quad:
        cropped = flatten(im, quad)
        if media == "slide":
            cropped = crop_slide(cropped)
    elif media in ("print", "document"):
        cropped = crop_to_print(im, dpi)
    elif media == "slide":
        cropped = crop_slide(im)
    else:
        cropped = im
    neg = None
    if media in ("negative", "negative_bw"):
        cropped, neg = invert_negative(cropped, color=media == "negative")
    rotation = 0 if digital or not detect else detect_rotation(cropped)  # before enhancement, on the plain crop
    params = None
    copy_src = cropped
    if not digital:  # a digital photo is shown as the camera made it
        try:
            copy_src, params = enhance(cropped, scanner=scanner and media in ("print", "document"))
        except Exception as e:  # enhancement must never block an upload
            log.warning("%s: enhancement failed (%s); plain copies", name, e)
    if neg:
        params = {**(params or {}), **neg}
    if quad:
        params = {**(params or {}), "quad": quad}
    return GalleryCopy(w, h, dpi, cropped, copy_src, params, rotation)


def prepare(src: Path, work_root: Path, media: str = "print", scanner: bool = True,
            quad: list[float] | None = None) -> Prepared:
    """Raises on undecodable input (caller moves it to rejected/), and media.ToolMissing when a needed program is
    not installed (caller keeps the file and tries again). scanner=False: not from the Z300 (a phone or a flatbed), so
    no Z300 colour fix, and a camera's turn flag is applied. quad: a phone capture's print corners (#22)."""
    size = src.stat().st_size
    sha = sha256_file(src)
    ext = EXT[src.suffix.lower()]
    d = work_root / sha
    d.mkdir(parents=True, exist_ok=True)
    decoded = heic_to_jpeg(src, d / "decoded.jpg") if ext == "heic" else src
    with Image.open(decoded) as im:
        im.load()
        digital = media == "digital"
        facts = camera_facts(im)
        if not digital:  # a scan's dates are the scanner's; a position is kept anyway, so it never leaves the vault
            facts = {k: v for k, v in facts.items() if k.startswith("gps_")} or None
        g = gallery_copy(im, ext, media, scanner, quad, src.name)
        w, h, dpi, cropped, copy_src, params, rotation = g.width, g.height, g.dpi, g.plain, g.copy, g.enhance, g.rotation
        cw, ch = cropped.size
        make_derivatives(copy_src, d / "web.webp", d / "thumb.webp")
        score = back_score(cropped) if media == "print" else None
    try:
        with Image.open(d / "web.webp") as web:  # the copy the backfill reads too, so both hash the same picture
            dh, sharp = fingerprint(web)
    except Exception as e:  # never blocks an upload
        log.warning("%s: no hash (%s)", src.name, e)
        dh, sharp = None, None
    try:
        with Image.open(d / "web.webp") as web:
            colours = profile(web)
    except Exception as e:
        log.warning("%s: no colours (%s)", src.name, e)
        colours = None
    if decoded != src:
        decoded.unlink(missing_ok=True)
    return Prepared(
        dir=d, original=src, web=d / "web.webp", thumb=d / "thumb.webp",
        ext=ext, sha256=sha, bytes=size, width=w, height=h, dpi=dpi,
        print_w_in=round(cw / dpi, 3) if dpi else None,
        print_h_in=round(ch / dpi, 3) if dpi else None,
        enhance=params, rotation=rotation, media=media, facts=facts, back_score=score, dhash=dh, sharpness=sharp, colours=colours,
    )
