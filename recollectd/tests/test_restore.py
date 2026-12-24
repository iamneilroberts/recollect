import io
import json
from pathlib import Path

import numpy as np
from PIL import Image

from recollectd.colour import profile
from recollectd.jobs import JobRunner
from recollectd.restore import Colorizer, fix_fade, remove_dust, restore, upscale, view_copy
from recollectd.stage0 import crop_to_print, prepare


def gradient(h=300, w=400, seed=0):
    rng = np.random.default_rng(seed)
    g = np.linspace(90, 170, w)[None, :].repeat(h, 0) + rng.normal(0, 2, (h, w))
    return np.repeat(np.clip(g, 0, 255).astype(np.uint8)[..., None], 3, 2)


def test_dust_specks_and_a_scratch_are_filled_in_and_picture_content_kept():
    clean = gradient()
    a = clean.copy()
    specks = [(30, 40), (80, 200), (150, 120), (220, 330), (260, 60)]
    for y, x in specks:
        a[y:y + 2, x:x + 2] = 255
    a[40:200, 300] = 20                   # a thin dark scratch
    a[100:160, 20:80] = 240               # a bright patch: picture content, not dust
    out, p = remove_dust(a)
    assert p["specks"] >= len(specks) and p["scratches"] >= 1
    for y, x in specks:
        assert abs(int(out[y, x, 0]) - int(clean[y, x, 0])) < 15
    assert abs(int(out[120, 300, 0]) - int(clean[120, 300, 0])) < 15
    assert (out[110:150, 30:70] == 240).all()


def test_dust_leaves_a_clean_photo_alone():
    a = gradient(seed=1)
    out, p = remove_dust(a)
    assert p["pixels"] == 0 and (out == a).all()


def test_fade_restores_contrast_and_takes_out_a_color_cast():
    rng = np.random.default_rng(2)
    grey = rng.uniform(0, 1, (200, 200, 1))  # a neutral scene, faded: low contrast with a red cast
    faded = (120 + grey * 50 + np.array([25, 0, -10])).clip(0, 255).astype(np.uint8)
    out, p = fix_fade(faded)
    assert out.astype(float).std() > faded.astype(float).std() * 2
    red_minus_blue = lambda x: abs((x[..., 0].astype(float) - x[..., 2]).mean())  # noqa: E731
    assert red_minus_blue(faded) > 30 and red_minus_blue(out) < 5
    json.dumps(p)


def test_upscale_doubles_small_scans_and_leaves_large_ones():
    out, p = upscale(gradient(100, 80))
    assert out.shape[:2] == (200, 160) and p["factor"] == 2.0 and p["method"] == "lanczos+unsharp"
    big = np.zeros((10, 5800, 3), np.uint8)
    out, p = upscale(big)
    assert out is big and p["factor"] == 1.0


def bw_photo():
    a = gradient()
    a[50:150, 50:150] = 60
    return Image.fromarray(a)


class FakeModel:
    NAME = "fake"
    available = True

    def __init__(self):
        self.calls = 0

    def __call__(self, l):
        self.calls += 1
        assert l.shape == (1, 1, 256, 256) and -0.6 < l.min() and l.max() < 0.6
        ab = np.zeros((1, 2, 64, 64), np.float32)
        ab[0, 0], ab[0, 1] = 0.2, 0.3  # warm
        return ab


def test_colors_are_added_only_to_black_and_white_photos_and_only_with_the_model():
    m = FakeModel()
    out, s = restore(bw_photo(), None, ["colorize"], colorizer=m)
    a = np.asarray(out).astype(int)
    assert m.calls == 1 and s["colorize"] == {"model": "fake", "guess": True}
    assert (a[..., 0] - a[..., 2]).mean() > 20                         # now has color
    color = np.asarray(bw_photo()).copy()
    color[..., 0] = np.clip(color[..., 0].astype(int) + 60, 0, 255)
    _, s = restore(Image.fromarray(color), None, ["colorize"], colorizer=m)
    assert m.calls == 1 and s["skipped"] == {"colorize": "not a black-and-white photo"}
    _, s = restore(bw_photo(), None, ["colorize"], colorizer=Colorizer(Path("/nonexistent.onnx")))
    assert s["skipped"] == {"colorize": "not set up on the home computer"} and "colorize" not in s


def test_restore_keeps_the_gallery_framing_and_records_its_settings():
    im = bw_photo()
    out, s = restore(im, None, ["dust", "fade"])
    assert out.size == crop_to_print(im, None).size
    assert s["v"] == 1 and s["base"] == "enhanced" and s["enhance"]["bw"] is True and {"dust", "fade"} <= s.keys()
    _, plain = restore(im, None, [], base="plain")
    assert plain["enhance"] is None and len(json.dumps(plain)) < 4096


def test_view_copy_of_a_16_bit_tiff_has_every_pixel(tmp_path):
    a = np.full((30, 50), 32768, np.uint16)
    a[:, :10] = 0
    src = tmp_path / "scan.tif"
    Image.fromarray(a).save(src)
    assert Image.open(src).mode.startswith("I")
    assert view_copy(src, tmp_path / "v.jpg") == (50, 30)
    with Image.open(tmp_path / "v.jpg") as v:
        px = np.asarray(v.convert("L")).astype(int)
    assert v.format == "JPEG" and abs(px[15, 30] - 128) <= 2 and px[15, 2] <= 3


def test_restore_applies_the_sliders_with_the_fixes_and_records_them():
    im = bw_photo()
    base, _ = restore(im, None, ["fade"])
    out, s = restore(im, None, ["fade"], adjust={"brightness": 60, "warmth": 0})
    assert s["adjust"] == {"v": 1, "brightness": 60} and "fade" in s and out.size == base.size
    assert np.asarray(out).mean() > np.asarray(base).mean() + 10
    _, none = restore(im, None, [], adjust={"brightness": 0})
    assert "adjust" not in none


def test_restore_job_puts_new_copies_and_never_touches_the_original(cfg, fake):
    buf = io.BytesIO()
    bw_photo().save(buf, "PNG")
    fake.originals["P1"] = buf.getvalue()
    fake.jobs.append({"id": "J9", "kind": "restore", "claim_token": "t",
                      "payload": {"restoration_id": "R1", "photo_id": "P1", "ext": "png", "fixes": ["fade", "upscale"],
                                  "adjust": {"warmth": 30}}})
    assert JobRunner(cfg).poll_once()
    puts = {r[1]: r for r in fake.requests if r[0] == "PUT"}
    assert set(puts) == {"/agent/restorations/R1/full", "/agent/restorations/R1/web", "/agent/restorations/R1/thumb"}
    assert puts["/agent/restorations/R1/full"][2]["Content-Type"] == "image/jpeg"
    full = Image.open(io.BytesIO(puts["/agent/restorations/R1/full"][3]))
    assert full.size == (800, 600)
    res = [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/J9/result"][0]["result"]
    assert res["width"] == 800 and res["settings"]["upscale"]["factor"] == 2.0
    assert res["settings"]["adjust"] == {"v": 1, "warmth": 30}
    assert res["colours"] == profile(Image.open(io.BytesIO(puts["/agent/restorations/R1/web"][3])))  # #31
    assert not (cfg.work / "restore" / "R1").exists()


def test_view_copy_job_puts_a_jpeg(cfg, fake):
    buf = io.BytesIO()
    bw_photo().save(buf, "TIFF")
    fake.originals["P2"] = buf.getvalue()
    fake.jobs.append({"id": "J8", "kind": "view_copy", "claim_token": "t", "payload": {"view_of": "P2", "ext": "tif"}})
    assert JobRunner(cfg).poll_once()
    put = [r for r in fake.requests if r[0] == "PUT"]
    assert [r[1] for r in put] == ["/agent/photos/P2/view"] and put[0][3][:2] == b"\xff\xd8"
    assert [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/J8/result"][0]["result"] == {"width": 400, "height": 300}


def test_an_unreadable_original_fails_for_good(cfg, fake):
    fake.originals["P3"] = b"not an image"
    fake.jobs.append({"id": "J7", "kind": "restore", "claim_token": "t",
                      "payload": {"restoration_id": "R3", "photo_id": "P3", "ext": "png", "fixes": ["dust"]}})
    JobRunner(cfg).poll_once()
    f = [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/J7/fail"]
    assert f and f[0]["retry"] is False


def test_a_dropped_restoration_is_not_retried(cfg, fake):
    buf = io.BytesIO()
    bw_photo().save(buf, "PNG")
    fake.originals["P4"] = buf.getvalue()
    fake.restore_put_status = 409
    fake.jobs.append({"id": "J6", "kind": "restore", "claim_token": "t",
                      "payload": {"restoration_id": "R4", "photo_id": "P4", "ext": "png", "fixes": []}})
    JobRunner(cfg).poll_once()
    f = [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/J6/fail"]
    assert f and f[0]["retry"] is False and "dropped" in f[0]["error"]


def test_16_bit_grey_scans_are_scaled_not_clipped_and_crop_the_same_in_ingest_and_restore(tmp_path):
    a = np.full((400, 600), 3000, np.uint16)  # dark scanner background
    a[:, 150:450] = np.linspace(12000, 52000, 300, dtype=np.uint16)[None, :]  # the print: mid greys, all > 255
    src = tmp_path / "scan.tif"
    Image.fromarray(a).save(src, dpi=(300, 300))
    with Image.open(src) as im:
        assert im.mode.startswith("I")
        restored, _ = restore(im, 300, [])  # same as the gallery copy, before WebP
    prep = prepare(src, tmp_path / "work")
    with Image.open(prep.web) as web:
        assert web.size == restored.size and prep.dpi == 300
        px = np.asarray(web.convert("L")).astype(int)
    assert px[200, 300] - px[200, 30] > 100  # the print's grey ramp survives (clipped, it was all 255)
    assert abs(px[200, web.width // 2] - np.asarray(restored.convert("L")).astype(int)[200, web.width // 2]) <= 3


def test_a_phone_capture_is_restored_from_its_corners():
    """#22: restoration cuts the print out like its gallery copies (corners, no Z300 colour fix)."""
    import numpy as np
    from recollectd.restore import restore
    im = Image.new("RGB", (1000, 800), (60, 50, 40))
    im.paste((200, 200, 200), (200, 200, 800, 600))
    out, settings = restore(im, None, [], "plain", capture={"source": "phone", "quad": [0.2, 0.25, 0.8, 0.25, 0.8, 0.75, 0.2, 0.75]})
    a = np.asarray(out)
    assert abs(out.size[0] / out.size[1] - 1.5) < 0.05 and a[a.shape[0] // 2, a.shape[1] // 2].mean() > 150
    assert a.mean() > 150  # the table is cut away


def test_recopy_job_remakes_the_copies_as_the_new_kind_from_the_original(cfg, fake):
    buf = io.BytesIO()
    bw_photo().save(buf, "PNG")
    fake.originals["P5"] = buf.getvalue()
    fake.jobs.append({"id": "J5", "kind": "recopy", "claim_token": "t",
                      "payload": {"recopy_of": "P5", "batch_id": "B1", "ext": "png", "media": "negative_bw", "scanner": True}})
    assert JobRunner(cfg).poll_once()
    assert [r[1] for r in fake.requests if r[0] == "PUT"] == ["/agent/photos/P5/web", "/agent/photos/P5/thumb"]
    res = [json.loads(r[3]) for r in fake.requests if r[1] == "/agent/jobs/J5/result"][0]["result"]
    assert res["media"] == "negative_bw" and res["enhance"]["negative"] == "bw" and res["back_score"] is None
    web = [r[3] for r in fake.requests if r[1] == "/agent/photos/P5/web"][0]
    assert res["colours"] == profile(Image.open(io.BytesIO(web)))  # of the new copy (#31)
    assert not (cfg.work / "recopy" / "P5").exists()
