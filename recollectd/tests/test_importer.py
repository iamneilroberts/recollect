"""#32 folder and zip import into one batch (#6 bulk libraries)."""
import json
import os
import time
import zipfile
from dataclasses import replace

import pytest
from PIL import Image

from recollectd.importer import Importer, main


@pytest.fixture
def cfg(cfg, tmp_path):
    return replace(cfg, data=tmp_path / "data")  # imports.sqlite never lands in the real data folder


def img(path, color):
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (120, 80), color).save(path)
    return path


def photo_posts(fake):
    return [json.loads(r[3]) for r in fake.requests if r[0] == "POST" and r[1] == "/agent/photos"]


def test_imports_a_folder_with_subfolders_and_zips_once(cfg, fake, tmp_path):
    lib = tmp_path / "Pictures"
    a = img(lib / "a.jpg", (200, 0, 0))
    img(lib / "2009" / "b.png", (0, 200, 0))
    (lib / "2009" / "a copy.jpg").write_bytes(a.read_bytes())  # the same picture twice
    (lib / "bad.jpg").write_bytes(b"not an image")
    img(lib / ".thumbs" / "t.jpg", (1, 1, 1))  # hidden folders are skipped
    c = img(tmp_path / "c.jpg", (0, 0, 200))
    with zipfile.ZipFile(lib / "shared album.zip", "w") as z:
        z.write(c, "../../album/c.jpg")  # a member path never decides where it is written

    imp = Importer(cfg, "B1", sleep=lambda s: None)
    n = imp.run_once(lib)
    assert (n.added, n.already, n.unreadable, n.failed) == (3, 1, 1, 0)
    posts = photo_posts(fake)
    names = sorted(p["source_name"] for p in posts)
    assert names[0] in ("a.jpg", "a copy.jpg") and names[1:] == ["b.png", "c.jpg"]
    assert all(p["batch_id"] == "B1" and p["media"] == "digital" for p in posts)
    assert a.exists() and not (tmp_path / "album").exists()  # files stay where they are
    assert not [p for p in cfg.work.iterdir() if p.name.startswith("import-")]

    before = len(fake.requests)
    again = Importer(cfg, "B1").run_once(lib)  # a rerun skips what was done
    assert (again.added, again.unreadable) == (0, 0) and not photo_posts_after(fake, before)


def photo_posts_after(fake, i):
    return [r for r in fake.requests[i:] if r[0] == "POST"]


def test_already_in_the_vault_is_counted_not_resent(cfg, fake, tmp_path):
    img(tmp_path / "lib" / "x.jpg", (9, 9, 9))
    fake.photo_status = "ready"
    n = Importer(cfg, "B1").run_once(tmp_path / "lib")
    assert (n.added, n.already) == (0, 1)
    assert not [r for r in fake.requests if r[0] == "PUT"]


def test_watch_pass_leaves_files_still_being_written(cfg, fake, tmp_path):
    p = img(tmp_path / "scans" / "new.png", (5, 5, 5))
    now = time.time()
    os.utime(p, (now, now))
    assert Importer(cfg, "B1", clock=lambda: now + 2).run_once(tmp_path / "scans", quiet_s=10).added == 0
    assert Importer(cfg, "B1", clock=lambda: now + 20).run_once(tmp_path / "scans", quiet_s=10).added == 1


def test_unknown_batch_is_refused(cfg, fake, tmp_path, monkeypatch, capsys):
    img(tmp_path / "lib" / "x.jpg", (9, 9, 9))
    for k, v in {"RECOLLECT_URL": cfg.url, "CF_ACCESS_CLIENT_ID": "i", "CF_ACCESS_CLIENT_SECRET": "s", "AGENT_KEY": "k",
                 "RECOLLECT_INBOX": str(cfg.inbox), "RECOLLECT_WORK": str(cfg.work), "RECOLLECT_DATA": str(tmp_path / "d")}.items():
        monkeypatch.setenv(k, v)
    assert main([str(tmp_path / "lib"), "--batch", "NOPE"]) == 2
    assert "no batch NOPE" in capsys.readouterr().err
    assert not photo_posts(fake)


def test_bad_zips_are_skipped_and_big_members_refused(cfg, fake, tmp_path, monkeypatch):
    import recollectd.importer as importer
    lib = tmp_path / "lib"
    img(lib / "ok.jpg", (1, 2, 3))
    (lib / "broken.zip").write_bytes(b"PK not really a zip")
    big = tmp_path / "big.png"
    Image.frombytes("RGB", (200, 200), os.urandom(120000)).save(big)  # noise: about 120 kB
    with zipfile.ZipFile(lib / "album.zip", "w") as z:
        z.write(big, "big.png")
    monkeypatch.setattr(importer, "MAX_FILE", 50_000)  # bigger than ok.jpg, smaller than big.png
    n = Importer(cfg, "B1").run_once(lib)
    assert (n.added, n.unreadable, n.failed) == (1, 1, 0)


def test_a_zip_still_being_written_waits_for_the_quiet_time(cfg, fake, tmp_path):
    src = img(tmp_path / "c.jpg", (0, 0, 200))
    (tmp_path / "scans").mkdir()
    with zipfile.ZipFile(tmp_path / "scans" / "new.zip", "w") as z:
        z.writestr(zipfile.ZipInfo("c.jpg", date_time=(2001, 1, 1, 0, 0, 0)), src.read_bytes())  # an old member date
    now = time.time()
    os.utime(tmp_path / "scans" / "new.zip", (now, now))
    assert Importer(cfg, "B1", clock=lambda: now + 2).run_once(tmp_path / "scans", quiet_s=10).added == 0
    assert Importer(cfg, "B1", clock=lambda: now + 20).run_once(tmp_path / "scans", quiet_s=10).added == 1
