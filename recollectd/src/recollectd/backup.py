"""Nightly backup of the Recollect vault to local disk (outbound calls only).

  python -m recollectd.backup [backup] [--root DIR] [--keep N] [--verify-all]
  python -m recollectd.backup restore-sql --snapshot DIR --out FILE.sql

Originals are only ever added, never overwritten or deleted.
"""
import argparse
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

from recollectd.config import Config

DEFAULT_ROOT = "/media/storage/recollect/backup"
ORDER = {"table": 0, "view": 1, "index": 2, "trigger": 3}


class BackupError(Exception):
    pass


def load_config(env=None) -> Config:
    """Same env vars as the daemon; a backup has no inbox/work, so fill those in."""
    env = dict(os.environ if env is None else env)
    env.setdefault("RECOLLECT_INBOX", "/nonexistent")
    env.setdefault("RECOLLECT_WORK", "/nonexistent")
    return Config.from_env(env)


class Client:
    def __init__(self, cfg: Config, http: httpx.Client | None = None):
        self.cfg = cfg
        self.http = http or httpx.Client(timeout=httpx.Timeout(30.0, read=300.0))
        self.headers = {
            "CF-Access-Client-Id": cfg.client_id,
            "CF-Access-Client-Secret": cfg.client_secret,
            "Authorization": f"Bearer {cfg.agent_key}",
        }

    def get_json(self, path: str, params: dict | None = None) -> dict:
        r = self.http.get(self.cfg.url + path, params=params, headers=self.headers)
        if r.status_code >= 400:
            raise BackupError(f"GET {path} -> {r.status_code} {r.text[:200]}")
        return r.json()

    def download(self, path: str, dest: Path) -> tuple[str, int]:
        """Stream to dest, returning (sha256, size)."""
        h, n = hashlib.sha256(), 0
        with self.http.stream("GET", self.cfg.url + path, headers=self.headers) as r:
            if r.status_code >= 400:
                r.read()
                raise BackupError(f"GET {path} -> {r.status_code} {r.text[:200]}")
            with open(dest, "wb") as f:
                for chunk in r.iter_bytes(1 << 16):
                    h.update(chunk)
                    n += len(chunk)
                    f.write(chunk)
        return h.hexdigest(), n


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def list_photos(c: Client):
    after = ""
    while True:
        d = c.get_json("/agent/backup/photos", {"after": after, "limit": 500})
        yield from d["photos"]
        after = d.get("next")
        if not after:
            return


def sync_originals(c: Client, root: Path, verify_all: bool, log=print) -> dict:
    out = root / "originals"
    out.mkdir(parents=True, exist_ok=True)
    stats = {"checked": 0, "downloaded": 0, "failed": 0}
    for p in list_photos(c):
        stats["checked"] += 1
        dest = out / f"{p['id']}.{p['ext']}"
        if dest.exists() and dest.stat().st_size == p["bytes"]:
            if not verify_all or sha256_file(dest) == p["sha256"]:
                continue
            log(f"FAILED {p['id']}: local file does not match manifest sha256 (left in place)")
            stats["failed"] += 1
            continue
        if dest.exists():
            log(f"FAILED {p['id']}: local file size differs from manifest (left in place)")
            stats["failed"] += 1
            continue
        fd, tmp = tempfile.mkstemp(dir=out, prefix=".part-")
        os.close(fd)
        tmp = Path(tmp)
        try:
            digest, _ = c.download(f"/agent/backup/original/{p['id']}", tmp)
            if digest != p["sha256"]:
                raise BackupError(f"sha256 mismatch (got {digest}, want {p['sha256']})")
            os.replace(tmp, dest)
            stats["downloaded"] += 1
        except (BackupError, httpx.HTTPError) as e:
            log(f"FAILED {p['id']}: {e}")
            stats["failed"] += 1
        finally:
            tmp.unlink(missing_ok=True)
    return stats


def snapshot_db(c: Client, root: Path, keep: int, now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    dbdir = root / "db"
    dbdir.mkdir(parents=True, exist_ok=True)
    name = now.strftime("%Y%m%dT%H%M%SZ")
    tmp = dbdir / f".tmp-{name}"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir()
    try:
        schema = c.get_json("/agent/backup/schema")["schema"]
        (tmp / "schema.json").write_text(json.dumps(schema, indent=1))
        rows_total, tables = 0, [s["name"] for s in schema if s["type"] == "table"]
        for t in tables:
            after = 0
            with open(tmp / f"{t}.jsonl", "w") as f:
                while after is not None:
                    d = c.get_json("/agent/backup/rows", {"table": t, "after": after, "limit": 1000})
                    cols = d["columns"]
                    for row in d["rows"]:
                        f.write(json.dumps(dict(zip(cols[1:], row[1:])), ensure_ascii=False) + "\n")
                    rows_total += len(d["rows"])
                    after = d.get("next")
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    final = dbdir / name
    shutil.rmtree(final, ignore_errors=True)
    tmp.rename(final)
    link = dbdir / "latest"
    link.unlink(missing_ok=True)
    link.symlink_to(name)
    snaps = sorted(p for p in dbdir.iterdir() if p.is_dir() and not p.is_symlink() and not p.name.startswith("."))
    for old in snaps[:-keep] if keep > 0 else []:
        shutil.rmtree(old)
    return {"tables": len(tables), "rows": rows_total}


def run_backup(c: Client, root: Path, keep: int = 14, verify_all: bool = False, log=print) -> int:
    root.mkdir(parents=True, exist_ok=True)
    stats = sync_originals(c, root, verify_all, log)
    try:
        stats.update(snapshot_db(c, root, keep))
    except (BackupError, httpx.HTTPError) as e:
        log(f"FAILED db snapshot: {e}")
        stats.update(tables=0, rows=0, db_failed=True)
        stats["failed"] += 1
    stats["finished_at"] = datetime.now(timezone.utc).isoformat()
    (root / "last-run.json").write_text(json.dumps(stats, indent=1))
    log(json.dumps(stats))
    return 1 if stats["failed"] else 0


def sql_value(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, dict) and "blob" in v:  # {"blob": "<hex>"}
        return f"X'{v['blob']}'"
    if isinstance(v, list):  # list of byte values
        return "X'" + bytes(v).hex() + "'"
    return "'" + str(v).replace("'", "''") + "'"


def restore_sql(snapshot: Path, out: Path) -> int:
    schema = json.loads((snapshot / "schema.json").read_text())
    schema = [s for s in schema if s.get("sql") and not s["name"].startswith(("sqlite_", "_cf_"))]
    schema.sort(key=lambda s: ORDER.get(s["type"], 9))
    n = 0
    with open(out, "w") as f:
        # rows go in table by table, so foreign keys are checked at the end, not per row
        f.write("PRAGMA defer_foreign_keys = true;\n")
        for s in schema:
            f.write(s["sql"].rstrip().rstrip(";") + ";\n")
        for s in schema:
            jl = snapshot / f"{s['name']}.jsonl"
            if s["type"] != "table" or not jl.exists():
                continue
            for line in jl.read_text().splitlines():
                if not line.strip():
                    continue
                row = json.loads(line)
                cols = ", ".join('"' + k.replace('"', '""') + '"' for k in row)
                vals = ", ".join(sql_value(v) for v in row.values())
                f.write(f'INSERT INTO "{s["name"]}" ({cols}) VALUES ({vals});\n')
                n += 1
    return n


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="recollectd.backup")
    sub = ap.add_subparsers(dest="cmd")
    for p in (ap, sub.add_parser("backup")):
        p.add_argument("--root", default=os.environ.get("RECOLLECT_BACKUP_ROOT") or DEFAULT_ROOT)
        p.add_argument("--keep", type=int, default=14, help="db snapshots to keep")
        p.add_argument("--verify-all", action="store_true", help="re-hash every local original")
    r = sub.add_parser("restore-sql")
    r.add_argument("--snapshot", required=True)
    r.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    if a.cmd == "restore-sql":
        n = restore_sql(Path(a.snapshot), Path(a.out))
        print(f"wrote {a.out} ({n} rows)")
        return 0
    return run_backup(Client(load_config()), Path(a.root).expanduser(), a.keep, a.verify_all)


if __name__ == "__main__":
    sys.exit(main())
