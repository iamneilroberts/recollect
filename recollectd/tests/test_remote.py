import io
import json
import shutil
import subprocess

import pytest

from PIL import Image

from recollectd.jobs import JobRunner

JOB = {"id": "J9", "kind": "ingest_upload", "claim_token": "tok9", "payload": {"upload_id": "U1"}}


def png() -> bytes:
    b = io.BytesIO()
    Image.new("RGB", (400, 300), (250, 250, 250)).save(b, "PNG", dpi=(300, 300))
    return b.getvalue()


def add_upload(fake, data: bytes, **meta):
    fake.uploads["U1"] = ({"id": "U1", "batch_id": "B1", "name": "Scan 7.png", "ext": "png", "bytes": len(data),
                           "modified_at": 1700000000000, **meta}, data)
    fake.jobs.append(JOB)


def posted(fake, suffix):
    return [json.loads(r[3]) for r in fake.requests if r[1].endswith(suffix)]


def test_pulls_the_upload_and_runs_the_local_pipeline(cfg, fake):
    data = png()
    add_upload(fake, data)
    assert JobRunner(cfg).poll_once() is True
    paths = [(m, u) for m, u, *_ in fake.requests]
    assert paths[1:] == [
        ("GET", "/agent/uploads/U1"), ("GET", "/agent/uploads/U1/file"),
        ("POST", "/agent/photos"), ("PUT", "/agent/photos/01TEST/original"),
        ("PUT", "/agent/photos/01TEST/web"), ("PUT", "/agent/photos/01TEST/thumb"),
        ("POST", "/agent/photos/01TEST/complete"), ("POST", "/agent/jobs/J9/result")]
    photo = posted(fake, "/agent/photos")[0]
    assert photo["upload_id"] == "U1" and photo["source_name"] == "Scan 7.png"
    assert photo["scanned_at"] == 1700000000000 and photo["ext"] == "png" and photo["bytes"] == len(data)
    original = next(r[3] for r in fake.requests if r[1].endswith("/original"))
    assert original == data  # the original is the uploaded file, byte for byte
    assert posted(fake, "/result") == [{"claim_token": "tok9", "result": {"photo_id": "01TEST"}}]
    assert not any(p.is_file() for p in cfg.work.rglob("*"))  # nothing left behind


def test_a_rerun_after_a_crash_reuses_the_photo(cfg, fake):
    fake.existing_ready = True  # the Worker already has this sha256 from the first run
    add_upload(fake, png())
    JobRunner(cfg).poll_once()
    assert not [r for r in fake.requests if r[0] == "PUT"]
    assert posted(fake, "/result") == [{"claim_token": "tok9", "result": {"photo_id": "01TEST"}}]


def test_unreadable_file_fails_for_good(cfg, fake):
    add_upload(fake, b"\x89PNG\r\n\x1a\nnot really")
    JobRunner(cfg).poll_once()
    assert posted(fake, "/fail") == [{"claim_token": "tok9", "error": "not a readable image", "retry": False}]
    assert not posted(fake, "/agent/photos")


def test_short_download_fails_with_retry(cfg, fake):
    add_upload(fake, png(), bytes=999999)
    JobRunner(cfg).poll_once()
    f = posted(fake, "/fail")
    assert len(f) == 1 and f[0]["retry"] is True
    assert not posted(fake, "/agent/photos")



def test_upload_is_processed_as_its_batch_media(cfg, fake):
    data = png()
    add_upload(fake, data, media="slide")
    JobRunner(cfg).poll_once()
    assert posted(fake, "/agent/photos")[0]["media"] == "slide"


def test_phone_capture_original_untouched_copies_straightened_from_the_corners(cfg, fake):
    """#22: the photo as taken is the original; the copies are the print made flat from the browser's corners."""
    import cv2
    import numpy as np
    W, H = 1200, 900
    flat = np.zeros((400, 600, 3), np.uint8)
    flat[:, :300] = (200, 30, 30)   # left half red
    flat[:, 300:] = (30, 30, 200)   # right half blue
    corners = np.float32([[300, 150], [1000, 200], [950, 780], [250, 700]])  # a print photographed at an angle
    m = cv2.getPerspectiveTransform(np.float32([[0, 0], [600, 0], [600, 400], [0, 400]]), corners)
    photo = cv2.warpPerspective(flat, m, (W, H), borderValue=(60, 50, 40))
    b = io.BytesIO()
    Image.fromarray(photo).save(b, "JPEG", quality=95)
    data = b.getvalue()
    quad = (corners / [W, H]).ravel().round(4).tolist()
    add_upload(fake, data, name="phone-1.jpg", ext="jpg", source="phone", quad=quad)
    JobRunner(cfg).poll_once()
    assert next(r[3] for r in fake.requests if r[1].endswith("/original")) == data
    sent = posted(fake, "/agent/photos")[0]
    assert sent["enhance"]["quad"] == quad and sent["enhance"]["scanner"] is False  # no Z300 colour fix
    with Image.open(io.BytesIO(next(r[3] for r in fake.requests if r[1].endswith("/web")))) as web:
        a = np.asarray(web.convert("RGB")).astype(int)
    h, w = a.shape[:2]
    side = lambda i, j: float(np.hypot(*(corners[i] - corners[j])))
    assert abs(w / h - max(side(0, 1), side(3, 2)) / max(side(0, 3), side(1, 2))) < 0.05  # the print's outline, not the photo's 4:3
    left, right = a[h // 2, int(w * .15)], a[h // 2, int(w * .85)]
    assert left[0] > left[2] + 60 and right[2] > right[0] + 60


@pytest.mark.skipif(not (shutil.which("heif-enc") and shutil.which("heif-convert")), reason="libheif tools missing")
def test_heic_from_the_scan_station_is_decoded_and_kept_as_the_original(cfg, fake, tmp_path):
    src = tmp_path / "src.png"
    src.write_bytes(png())
    heic = tmp_path / "IMG_0003.HEIC"
    subprocess.run(["heif-enc", "-A", "-q", "90", str(src), "-o", str(heic)], check=True, capture_output=True)
    data = heic.read_bytes()
    add_upload(fake, data, name="IMG_0003.HEIC", ext="heic", media="digital")
    assert JobRunner(cfg).poll_once() is True
    assert posted(fake, "/agent/photos")[0]["ext"] == "heic"
    assert next(r[3] for r in fake.requests if r[1].endswith("/original")) == data
