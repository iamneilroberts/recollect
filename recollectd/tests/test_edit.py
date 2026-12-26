import io
import json

import numpy as np
from PIL import Image

from recollectd.edit import crop_box, edit
from recollectd.jobs import JobRunner


def magenta_photo():
    """A print with a strong magenta cast: a pink wall over a darker floor, 400 x 300."""
    a = np.zeros((300, 400, 3), np.uint8)
    a[:200] = (225, 150, 205)
    a[200:] = (120, 70, 100)
    return Image.fromarray(a)


def test_crop_box_is_in_pixels_and_never_empty():
    assert crop_box((400, 300), {"x": 0.25, "y": 0.5, "w": 0.5, "h": 0.25}) == (100, 150, 300, 225)
    assert crop_box((400, 300), {"x": 0.999, "y": 0, "w": 0.0001, "h": 1}) == (399, 0, 400, 300)
    assert crop_box((400, 300), None) is None


def test_edit_applies_the_sliders_then_the_crop_on_the_untouched_scan():
    im = magenta_photo()
    out, s = edit(im, None, {"base": "original", "adjust": {"tint": -100, "warmth": -20}, "crop": {"x": 0, "y": 0, "w": 0.5, "h": 0.5}})
    assert out.size == (200, 150) and s["crop"] == [0, 0, 200, 150] and s["adjust"] == {"v": 1, "warmth": -20, "tint": -100}
    before, after = np.asarray(im)[:150, :200].reshape(-1, 3).mean(0), np.asarray(out).reshape(-1, 3).mean(0)
    assert np.ptp(after) < np.ptp(before) / 2  # the cast is mostly gone


def test_edit_job_puts_the_copies_under_the_key_and_never_touches_the_original(cfg, fake):
    buf = io.BytesIO()
    magenta_photo().save(buf, "PNG")
    fake.originals["P1"] = original = buf.getvalue()
    fake.jobs.append({"id": "J1", "kind": "edit", "claim_token": "t", "payload": {
        "edit_id": "E1", "photo_id": "P1", "ext": "png", "key": "0123456789abcdef0123", "base": "original",
        "adjust": {"brightness": 20}, "crop": {"x": 0.5, "y": 0, "w": 0.5, "h": 1}}})
    assert JobRunner(cfg).poll_once()
    puts = {r[1]: r for r in fake.requests if r[0] == "PUT"}
    base = "/agent/edits/P1/0123456789abcdef0123"
    assert set(puts) == {f"{base}/full", f"{base}/web", f"{base}/thumb"}
    assert puts[f"{base}/full"][2]["Content-Type"] == "image/jpeg"
    assert Image.open(io.BytesIO(puts[f"{base}/full"][3])).size == (200, 300)
    res = [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/J1/result"][0]["result"]
    assert res["width"] == 200 and res["height"] == 300 and res["settings"]["adjust"] == {"v": 1, "brightness": 20}
    assert fake.originals["P1"] == original and not (cfg.work / "edit" / "P1").exists() or not any((cfg.work / "edit" / "P1").iterdir())


def test_a_digital_photo_is_the_base_upright_uncropped_and_unfixed():
    """The camera's turn flag applies and nothing is cut or fixed, as stage0 makes a digital photo's copies."""
    a = np.zeros((30, 40, 3), np.uint8)
    a[:, :10] = (200, 30, 30)  # a red band on the left of the stored pixels
    buf = io.BytesIO()
    exif = Image.Exif()
    exif[0x0112] = 6  # turned 90 degrees: shown upright, the band is at the top
    Image.fromarray(a).save(buf, "JPEG", quality=95, exif=exif)
    with Image.open(io.BytesIO(buf.getvalue())) as im:
        out, s = edit(im, None, {"media": "digital", "ext": "jpg", "scanner": False, "base": "enhanced"})
    assert out.size == (30, 40) and s["enhance"] is None and s["media"] == "digital"
    top, bottom = np.asarray(out)[:8].mean((0, 1)), np.asarray(out)[-8:].mean((0, 1))
    assert top[0] > 150 and top[1] < 80 and bottom.max() < 40


def test_a_negative_is_the_base_inverted():
    a = np.full((120, 160), 60, np.uint8)  # a dark negative: a bright picture
    a[40:80, 50:110] = 200                 # a bright patch on it: dark in the picture
    im = Image.fromarray(a).convert("RGB")
    out, s = edit(im, None, {"media": "negative_bw", "ext": "png", "base": "original"})
    o = np.asarray(out.convert("L")).astype(int)
    assert out.size == (160, 120) and o[10, 10] > o[60, 80] + 60  # light and dark swapped
