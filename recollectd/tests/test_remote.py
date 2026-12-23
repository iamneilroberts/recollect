import io
import json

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
