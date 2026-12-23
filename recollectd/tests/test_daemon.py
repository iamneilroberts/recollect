from PIL import Image

from recollectd.daemon import Daemon


def make_scan(cfg, name="a.png"):
    cfg.inbox.mkdir(parents=True, exist_ok=True)
    p = cfg.inbox / name
    Image.new("RGB", (400, 300), (250, 250, 250)).save(p, dpi=(300, 300))
    return p


def run(cfg, sweeps=2):
    d = Daemon(cfg, clock=lambda: 0.0)
    for _ in range(sweeps):
        d.sweep()
    return d


def test_happy_path_deletes_inbox_file_and_sends_headers(cfg, fake):
    p = make_scan(cfg)
    run(cfg)
    assert not p.exists()
    reqs = [(m, u) for m, u, *_ in fake.requests]
    assert reqs[0][1].startswith("/agent/batches/active?at=")  # what the scanning batch holds
    assert reqs[1:] == [
        ("POST", "/agent/photos"), ("PUT", "/agent/photos/01TEST/original"),
        ("PUT", "/agent/photos/01TEST/web"), ("PUT", "/agent/photos/01TEST/thumb"),
        ("POST", "/agent/photos/01TEST/complete")]
    h = fake.requests[1][2]
    assert h["CF-Access-Client-Id"] == "cid.access"
    assert h["CF-Access-Client-Secret"] == "csecret"
    assert h["Authorization"] == "Bearer akey"
    assert not any(cfg.work.iterdir())  # work files cleaned up


def test_complete_failure_keeps_file(cfg, fake):
    fake.complete_status = 409
    p = make_scan(cfg)
    run(cfg)
    assert p.exists()


def test_sha_mismatch_keeps_file(cfg, fake):
    fake.complete_sha = "0" * 64
    p = make_scan(cfg)
    run(cfg)
    assert p.exists()


def test_existing_ready_deletes_without_reupload(cfg, fake):
    fake.existing_ready = True
    p = make_scan(cfg)
    run(cfg)
    assert not p.exists()
    assert [m for m, *_ in fake.requests] == ["GET", "POST"]


def test_undecodable_file_moves_to_rejected(cfg, fake):
    cfg.inbox.mkdir(parents=True)
    (cfg.inbox / "bad.png").write_bytes(b"not an image")
    run(cfg)
    assert (cfg.inbox / "rejected" / "bad.png").exists() and not [r for r in fake.requests if r[0] != "GET"]


def test_size_change_between_sweeps_is_not_processed(cfg, fake):
    p = make_scan(cfg)
    d = Daemon(cfg, clock=lambda: 0.0)
    d.sweep()
    with open(p, "ab") as f:
        f.write(b"\0")  # still being written
    d.sweep()
    assert p.exists() and not fake.requests
    d.sweep()  # stable now
    assert not p.exists()


def test_dotfiles_and_part_ignored(cfg, fake):
    cfg.inbox.mkdir(parents=True)
    (cfg.inbox / ".scan-1.png.part").write_bytes(b"x")
    (cfg.inbox / "x.png.part").write_bytes(b"x")
    (cfg.inbox / ".hidden.png").write_bytes(b"x")
    run(cfg, 3)
    assert not fake.requests and not (cfg.inbox / "rejected").exists()


def test_uploaded_original_bytes_equal_inbox_file(cfg, fake):
    p = make_scan(cfg)
    raw = p.read_bytes()
    run(cfg)
    put = [r for r in fake.requests if r[0] == "PUT" and r[1].endswith("/original")][0]
    assert put[3] == raw and put[2]["Content-Type"] == "image/png"


def test_upload_sends_scanned_at_and_rotation(cfg, fake):
    import json
    import os
    p = make_scan(cfg)
    os.utime(p, (1_700_000_000, 1_700_000_000))
    run(cfg)
    body = json.loads(next(r[3] for r in fake.requests if r[1] == "/agent/photos"))
    assert body["scanned_at"] == 1_700_000_000_000
    assert body["rotation"] in (0, 90, 180, 270)


def test_scan_is_processed_as_the_scanning_batch_media(cfg, fake):
    import json
    fake.media = "negative"
    make_scan(cfg)
    run(cfg)
    body = json.loads(next(r[3] for r in fake.requests if r[1] == "/agent/photos"))
    assert body["media"] == "negative" and body["enhance"]["negative"] == "color" and body["back_score"] is None


def test_only_the_z300_loops_scans_get_its_colour_fix(cfg, fake):
    import json
    make_scan(cfg, "scan-20261223-101500.png")
    make_scan(cfg, "flatbed-20261223-101600-1.png")
    run(cfg)
    sent = {b["source_name"]: b["enhance"] for b in (json.loads(r[3]) for r in fake.requests if r[1] == "/agent/photos")}
    assert sent["scan-20261223-101500.png"].get("scanner") is not False
    assert sent["flatbed-20261223-101600-1.png"]["scanner"] is False


def test_a_told_back_waits_for_the_scan_before_it_and_says_so_on_complete(cfg, fake):
    import json
    back = make_scan(cfg, "scan-20261223-101510-back-of-20261223-101500.png")
    front = make_scan(cfg, "scan-20261223-101500.png")
    d = Daemon(cfg, clock=lambda: 0.0)
    d.handle(back)  # the scan before it is still in the inbox: the back waits
    assert back.exists() and not fake.requests
    front.unlink()
    d.handle(back)
    done = [r for r in fake.requests if r[1].endswith("/complete")]
    assert not back.exists() and [json.loads(r[3]) for r in done] == [{"back": True, "front": "scan-20261223-101500.png"}]
