"""#4 backs, #5 negatives/slides/documents, #6 digital photos and HEIC."""
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from recollectd.backs import back_score
from recollectd.media import invert_negative, slide_box
from recollectd.stage0 import crop_to_print, prepare

SCANS = Path.home() / "recollect-jev-20"


def camera_jpeg(path: Path, date="2009:07:04 14:03:11", orientation=None, size=(300, 200)):
    a = np.zeros((size[1], size[0], 3), np.uint8)
    a[:, : size[0] // 2] = (200, 40, 40)  # left half red, so a turn is visible
    im = Image.fromarray(a)
    ex = Image.Exif()
    ex[0x010F], ex[0x0110] = "Canon", "Canon PowerShot A80"
    ex.get_ifd(0x8769)[0x9003] = date
    gps = ex.get_ifd(0x8825)
    gps[1], gps[2], gps[3], gps[4] = "N", (41.0, 30.0, 0.0), "W", (73.0, 15.0, 36.0)
    if orientation:
        ex[0x0112] = orientation
    im.save(path, "JPEG", exif=ex, dpi=(72, 72))
    return path


def test_digital_photo_reads_camera_details_and_skips_print_fixes(tmp_path):
    p = prepare(camera_jpeg(tmp_path / "IMG_0001.jpg", orientation=6), tmp_path / "w", "digital")
    assert p.facts == {"taken_at": "2009-07-04T14:03:11", "camera": "Canon PowerShot A80", "gps_lat": 41.5, "gps_lon": -73.26}
    assert p.enhance is None and p.rotation == 0 and p.back_score is None
    assert p.dpi is None and p.print_w_in is None  # 72 dpi on a camera file is not a print size
    with Image.open(p.web) as w:
        assert w.size == (200, 300)  # the camera's turn flag is applied to the copies
    assert (p.width, p.height) == (200, 300)


def test_scans_ignore_exif_and_reset_clocks_are_dropped(tmp_path):
    # print: scanner dates are not the photo's; a position is kept so the Worker can keep it in the vault
    assert prepare(camera_jpeg(tmp_path / "a.jpg"), tmp_path / "w").facts == {"gps_lat": 41.5, "gps_lon": -73.26}
    p = prepare(camera_jpeg(tmp_path / "b.jpg", date="1970:01:01 00:00:00"), tmp_path / "w", "digital")
    assert "taken_at" not in p.facts and p.facts["camera"]


def test_colour_negative_turns_positive_without_the_orange_mask():
    pos = np.zeros((100, 100, 3), np.float32)
    pos[:, :50] = 0.2  # dark grey
    pos[:, 50:] = 0.8  # light grey
    base = np.array([0.9, 0.6, 0.4], np.float32)  # orange film base
    neg = Image.fromarray(((base * (1 - pos)) * 255).astype(np.uint8))
    out, params = invert_negative(neg)
    a = np.asarray(out).astype(float)
    assert params["negative"] == "color"
    assert a[:, 60:].mean() > a[:, :40].mean() + 100  # light stays light
    for half in (a[:, :40], a[:, 60:]):  # greys stay grey: no orange or blue cast
        m = half.reshape(-1, 3).mean(0)
        assert m.max() - m.min() < 12


def test_slide_crop_finds_the_window_inside_the_mount():
    a = np.full((400, 600, 3), 230, np.uint8)  # light mount
    rng = np.random.default_rng(1)
    a[80:320, 100:500] = rng.integers(0, 140, (240, 400, 3))  # the picture
    x0, y0, x1, y1 = slide_box(Image.fromarray(a))
    assert 100 <= x0 <= 112 and 488 <= x1 <= 500 and 80 <= y0 <= 88 and 312 <= y1 <= 320


def test_back_score_plain_paper_with_writing_vs_a_photo():
    paper = np.full((600, 400, 3), 238, np.uint8)
    paper[100:110, 50:300] = 40  # a line of handwriting
    paper[300:305, 80:250] = 60
    assert back_score(Image.fromarray(paper)) > 0.9
    rng = np.random.default_rng(2)
    assert back_score(Image.fromarray(rng.integers(0, 255, (600, 400, 3), dtype=np.uint8))) == 0


@pytest.mark.skipif(not (SCANS / "scan-20261218-141049.png").exists(), reason="acceptance scans not on this machine")
def test_back_score_on_the_acceptance_scans():
    scores = {}
    for i, s in enumerate(sorted(SCANS.glob("scan-*.png")), 1):
        with Image.open(s) as im:
            im.load()
            scores[i] = back_score(crop_to_print(im.convert("RGB"), round(im.info["dpi"][0])))
    backs = {9, 18}
    assert all(scores[i] >= 0.9 for i in backs)
    assert all(scores[i] < 0.1 for i in scores if i not in backs)


@pytest.mark.skipif(not (shutil.which("heif-enc") and shutil.which("heif-convert")), reason="libheif tools missing")
def test_heic_is_decoded_with_libheif_and_kept_as_the_original(tmp_path):
    jpg = camera_jpeg(tmp_path / "src.jpg")
    heic = tmp_path / "IMG_0002.HEIC"
    # no HEVC encoder here, so the test file is AV1 in the same HEIF container; heif-convert reads both
    subprocess.run(["heif-enc", "-A", "-q", "90", str(jpg), "-o", str(heic)], check=True, capture_output=True)
    p = prepare(heic, tmp_path / "w", "digital")
    assert p.ext == "heic" and p.original == heic and p.bytes == heic.stat().st_size
    assert p.facts["taken_at"] == "2009-07-04T14:03:11"
    assert not (p.dir / "decoded.jpg").exists()


def test_missing_heif_convert_is_retryable_not_unreadable(tmp_path, monkeypatch, cfg, fake):
    import recollectd.media as media
    from recollectd.daemon import Daemon

    def gone(*a, **k):
        raise FileNotFoundError("heif-convert")
    monkeypatch.setattr(media.subprocess, "run", gone)
    with pytest.raises(media.ToolMissing):
        prepare(camera_jpeg(tmp_path / "IMG_1.HEIC"), tmp_path / "w", "digital")
    cfg.inbox.mkdir(parents=True)
    p = camera_jpeg(cfg.inbox / "IMG_2.heic")
    d = Daemon(cfg, clock=lambda: 0.0)
    d.sweep(); d.sweep()
    assert p.exists() and not (cfg.inbox / "rejected").exists()  # kept for a retry once it is installed
