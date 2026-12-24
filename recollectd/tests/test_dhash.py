import io

import cv2
import numpy as np
from PIL import Image, ImageFilter

from recollectd.dhash import _gray, distance, fingerprint, trim_box


def photo(seed: int, w: int = 800, h: int = 1000) -> Image.Image:
    """A made-up picture: soft colour clouds and a few discs."""
    r = np.random.default_rng(seed)
    a = cv2.GaussianBlur(r.random((h, w, 3)).astype(np.float32), (0, 0), 40)
    a = ((a - a.min()) / (a.max() - a.min()) * 200 + 25).astype(np.uint8)
    for _ in range(6):
        cv2.circle(a, (int(r.integers(0, w)), int(r.integers(0, h))), int(r.integers(30, 150)),
                   tuple(int(x) for x in r.integers(0, 255, 3)), -1)
    return Image.fromarray(cv2.GaussianBlur(a, (0, 0), 1.5))


def on_bed(im: Image.Image, border: float = 0.0, bed: int = 40) -> Image.Image:
    """The print with a white border (share of its width) on the scanner's dark bed."""
    bw = round(border * im.width)
    out = Image.new("RGB", (im.width + 2 * bw, im.height + 2 * bw), (245, 240, 230))
    out.paste(im, (bw, bw))
    full = Image.new("RGB", (out.width + 2 * bed, out.height + 2 * bed), (12, 12, 12))
    full.paste(out, (bed, bed))
    return full


def webp(im: Image.Image) -> Image.Image:
    b = io.BytesIO()
    im.save(b, "WEBP", quality=85)
    b.seek(0)
    return Image.open(b).convert("RGB")


def d(a: Image.Image, b: Image.Image) -> int:
    """What the Worker does: a's upright hash against each turn of b's, the smallest."""
    ha, hb = fingerprint(a)[0], fingerprint(b)[0]
    return min(distance(ha[:16], hb[16 * k:16 * k + 16]) for k in range(4))


def test_same_image_same_hash():
    p = photo(1)
    h, sharp = fingerprint(p)
    assert len(h) == 64 and h == fingerprint(p.copy())[0] and sharp > 0


def test_copies_of_one_print_are_close():
    p = photo(1)
    assert d(p, webp(p.resize((480, 600)))) <= 3  # smaller and re-encoded
    assert d(p, p.rotate(-90, expand=True)) <= 3  # fed in sideways
    assert d(p, Image.eval(p, lambda x: min(255, int(x * 1.1)))) <= 3  # a little brighter


def test_different_photos_are_far():
    p = photo(1)
    assert min(d(p, photo(s)) for s in range(2, 12)) > 12


def test_white_border_cropped_off_still_matches():
    p = photo(1)
    assert d(on_bed(p, border=0.06), on_bed(p)) <= 3
    assert d(on_bed(p, border=0.06), p) <= 3


def test_trim_cuts_bed_and_border_only():
    g = _gray(on_bed(photo(1), border=0.06), 512)  # 1048 x 1276 -> 420 x 512
    t, b, l, r = trim_box(g)
    s = 512 / 1276
    edge = (40 + 48) * s  # bed + border, in the small copy
    assert abs(t - edge) <= 3 and abs(l - edge) <= 3 and abs((g.shape[0] - b) - edge) <= 3 and abs((g.shape[1] - r) - edge) <= 3


def test_blank_sheet_has_no_hash_and_blur_is_less_sharp():
    assert fingerprint(Image.new("RGB", (600, 800), (240, 240, 235)))[0] is None
    p = photo(1)
    assert fingerprint(p.filter(ImageFilter.GaussianBlur(2)))[1] < fingerprint(p)[1]
