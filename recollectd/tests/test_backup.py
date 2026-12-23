import hashlib
import json
import sqlite3
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from recollectd import backup
from recollectd.config import Config

ULIDS = [f"01HZZZZZZZZZZZZZZZZZZZZZ{i:02d}" for i in range(5)]


def sha(b):
    return hashlib.sha256(b).hexdigest()


class Fake:
    def __init__(self, files, schema=None, rows=None, bad=()):
        self.files, self.bad = files, set(bad)
        self.schema = schema or []
        self.rows = rows or {}
        self.downloads = []
        self.photo_pages = 0

    def handler(self, req: httpx.Request) -> httpx.Response:
        path, q = req.url.path, req.url.params
        assert req.headers["authorization"].startswith("Bearer ")
        if path == "/agent/backup/photos":
            self.photo_pages += 1
            ids = sorted(self.files)
            after = q.get("after") or ""
            ids = [i for i in ids if i > after][:2]
            allids = [i for i in sorted(self.files) if i > after]
            nxt = ids[-1] if len(allids) > 2 else None
            ph = [{"id": i, "ext": "jpg", "sha256": sha(self.files[i]), "bytes": len(self.files[i])} for i in ids]
            return httpx.Response(200, json={"photos": ph, "next": nxt})
        if path.startswith("/agent/backup/original/"):
            i = path.rsplit("/", 1)[1]
            self.downloads.append(i)
            data = b"corrupt" if i in self.bad else self.files[i]
            return httpx.Response(200, content=data)
        if path == "/agent/backup/schema":
            return httpx.Response(200, json={"schema": self.schema})
        if path == "/agent/backup/rows":
            t, after = q["table"], int(q["after"])
            rs = [r for r in self.rows[t] if r[0] > after][:2]
            allrs = [r for r in self.rows[t] if r[0] > after]
            nxt = rs[-1][0] if len(allrs) > 2 else None
            return httpx.Response(200, json={"columns": ["rowid_"] + self.cols[t], "rows": rs, "next": nxt})
        return httpx.Response(404, text="nope")


def client(fake):
    cfg = Config("https://x.test", "id", "secret", "key", None, None)
    return backup.Client(cfg, httpx.Client(transport=httpx.MockTransport(fake.handler)))


def files(n=3):
    return {ULIDS[i]: f"photo-{i}".encode() for i in range(n)}


def test_incremental_sync_downloads_only_missing(tmp_path):
    f = Fake(files(3))
    assert backup.sync_originals(client(f), tmp_path, False)["downloaded"] == 3
    assert f.photo_pages == 2  # paged
    f.downloads.clear()
    (tmp_path / "originals" / f"{ULIDS[1]}.jpg").unlink()
    s = backup.sync_originals(client(f), tmp_path, False)
    assert f.downloads == [ULIDS[1]] and s["downloaded"] == 1 and s["checked"] == 3


def test_mismatch_rejected_others_succeed(tmp_path):
    f = Fake(files(3), bad=[ULIDS[1]])
    s = backup.sync_originals(client(f), tmp_path, False, log=lambda *_: None)
    assert s["failed"] == 1 and s["downloaded"] == 2
    assert not (tmp_path / "originals" / f"{ULIDS[1]}.jpg").exists()
    assert not list((tmp_path / "originals").glob(".part-*"))
    assert backup.run_backup(client(f), tmp_path, log=lambda *_: None) == 1  # non-zero overall


def test_verified_files_not_redownloaded_and_verify_all_flags_rot(tmp_path):
    f = Fake(files(2))
    backup.sync_originals(client(f), tmp_path, False)
    f.downloads.clear()
    assert backup.sync_originals(client(f), tmp_path, False)["downloaded"] == 0 and not f.downloads
    p = tmp_path / "originals" / f"{ULIDS[0]}.jpg"
    p.write_bytes(b"photo-X")  # same size, different bytes
    s = backup.sync_originals(client(f), tmp_path, True, log=lambda *_: None)
    assert s["failed"] == 1 and not f.downloads and p.read_bytes() == b"photo-X"  # never overwritten


SCHEMA = [
    {"type": "index", "name": "ix_t_n", "tbl_name": "t", "sql": "CREATE INDEX ix_t_n ON t(n)"},
    {"type": "table", "name": "t", "tbl_name": "t",
     "sql": "CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, x REAL, note TEXT)"},
]
ROWS = {"t": [[1, "a", 1, 1.5, "it's \"quoted\""], [2, "b", None, None, None],
              [3, "c", -7, 0.25, "multi\nline"], [4, "d", 0, 2.0, ""], [5, "e", 9, 3.5, "x"]]}


def make_snapshot(tmp_path, keep=14, now=None):
    f = Fake({}, SCHEMA, ROWS)
    f.cols = {"t": ["id", "n", "x", "note"]}
    return backup.snapshot_db(client(f), tmp_path, keep, now), f


def test_rows_paged_and_restore_sql_roundtrips(tmp_path):
    info, _ = make_snapshot(tmp_path)
    assert info == {"tables": 1, "rows": 5}
    snap = tmp_path / "db" / "latest"
    assert "rowid_" not in (snap / "t.jsonl").read_text()
    out = tmp_path / "r.sql"
    assert backup.restore_sql(snap, out) == 5
    db = sqlite3.connect(":memory:")
    db.executescript(out.read_text())
    got = db.execute("SELECT id, n, x, note FROM t ORDER BY id").fetchall()
    assert got == [(r[1], r[2], r[3], r[4]) for r in ROWS["t"]]
    assert isinstance(got[0][1], int) and isinstance(got[0][2], float)


def test_prune_keeps_n_snapshots_not_originals(tmp_path):
    f = Fake(files(1))
    backup.sync_originals(client(f), tmp_path, False)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    for d in range(5):
        make_snapshot(tmp_path, keep=2, now=t0 + timedelta(days=d))
    snaps = sorted(p.name for p in (tmp_path / "db").iterdir() if p.is_dir() and not p.is_symlink())
    assert snaps == ["20260104T000000Z", "20260105T000000Z"]
    assert (tmp_path / "db" / "latest").resolve().name == "20260105T000000Z"
    assert (tmp_path / "originals" / f"{ULIDS[0]}.jpg").exists()


def test_http_error_is_clear(tmp_path):
    f = Fake({})
    with pytest.raises(backup.BackupError, match="404"):
        client(f).get_json("/agent/backup/missing")
