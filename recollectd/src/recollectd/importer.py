"""Import a folder, or a .zip, of existing scans or digital photos into one batch (#6, #32). Files are left where they
are. A local record of what was sent (imports.sqlite in the data folder) lets a rerun skip what is done, and the Worker
finds a photo already in the vault by its sha256, so nothing is added twice. With --watch the folder is checked again
every 30 seconds, for a scanner app that keeps saving into it. The batch's "what is in it" setting (prints, digital
photos, negatives, slides, documents) decides how each file is processed.

    set -a; . ~/.config/recollect/recollectd.env; set +a
    uv run python -m recollectd.importer --list
    uv run python -m recollectd.importer ~/Pictures/2009 --batch <batch id> [--watch]
"""
import argparse
import logging
import os
import shutil
import sqlite3
import sys
import threading
import time
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import httpx
from PIL import Image

from recollectd.config import Config
from recollectd.media import ToolMissing
from recollectd.stage0 import EXT, prepare, sha256_file
from recollectd.uploader import UploadError, Uploader

log = logging.getLogger("recollectd")
SKIP_DIRS = {"__MACOSX", "@eaDir", "rejected"}
QUIET_S = 10.0  # a file changed this recently may still be being written
MAX_FILE = 95_000_000  # the Worker takes an original in one request of at most 100 MB
RETRIES = 3
WATCH_S = 30.0
UNREADABLE = (OSError, SyntaxError, ValueError, Image.DecompressionBombError, Image.UnidentifiedImageError)


@dataclass
class Item:
    key: str     # the file's path, or "<zip path>!<member>"
    name: str    # the file name, kept as the photo's source name
    size: int
    mtime: float
    fetch: Callable[[Path], Path]  # gives a local path to read (extracts a zip member into the given folder)
    changed: float = 0.0  # when the file on disk last changed (a zip member: the zip's), for the quiet check


@dataclass
class Counts:
    added: int = 0
    already: int = 0     # already in the vault (sent before, or the same picture under another name)
    unreadable: int = 0
    failed: int = 0      # will be tried again next run
    errors: list[str] = field(default_factory=list)

    def line(self) -> str:
        return (f"{self.added} added, {self.already} already there, {self.unreadable} not readable, "
                f"{self.failed} failed (tried again next time)")


def _wanted(p: Path) -> bool:
    return p.suffix.lower() in EXT and not p.name.startswith(".")


class TooBig(ValueError):
    pass


def _zip_items(z: Path) -> list[Item]:
    out = []
    try:
        changed = z.stat().st_mtime
        with zipfile.ZipFile(z) as zf:
            for info in zf.infolist():
                name = Path(info.filename).name  # never the member's folders: a zip cannot write outside the work folder
                if info.is_dir() or not _wanted(Path(name)) or any(part in SKIP_DIRS for part in Path(info.filename).parts):
                    continue

                def fetch(dest_dir: Path, member=info.filename, name=name) -> Path:
                    dest = dest_dir / name
                    n = 0  # the cap holds while copying, whatever size the zip claims
                    with zipfile.ZipFile(z) as zf2, zf2.open(member) as fin, open(dest, "wb") as fout:
                        for chunk in iter(lambda: fin.read(1 << 20), b""):
                            n += len(chunk)
                            if n > MAX_FILE:
                                raise TooBig(f"bigger than {MAX_FILE // 1_000_000} MB")
                            fout.write(chunk)
                    return dest
                out.append(Item(f"{z.resolve()}!{info.filename}", name, info.file_size,
                                time.mktime(info.date_time + (0, 0, -1)), fetch, changed))
    except (zipfile.BadZipFile, OSError) as e:
        log.warning("%s: not a readable zip (%s); skipped", z.name, e)
        return []
    return out


def find_items(root: Path) -> list[Item]:
    """Every image under root (or in the zip), and in any zip inside it, sorted by path."""
    if root.is_file():
        return _zip_items(root) if root.suffix.lower() == ".zip" else (
            [Item(str(root.resolve()), root.name, root.stat().st_size, root.stat().st_mtime, lambda _d, p=root: p, root.stat().st_mtime)]
            if _wanted(root) else [])
    out = []
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).parts
        if any(part in SKIP_DIRS or part.startswith(".") for part in rel[:-1]) or not p.is_file():
            continue
        if p.suffix.lower() == ".zip":
            out.extend(_zip_items(p))
        elif _wanted(p):
            st = p.stat()
            out.append(Item(str(p.resolve()), p.name, st.st_size, st.st_mtime, lambda _d, p=p: p, st.st_mtime))
    return out


class Importer:
    def __init__(self, cfg: Config, batch_id: str, up: Uploader | None = None, clock=time.time, sleep=time.sleep):
        self.cfg, self.batch_id = cfg, batch_id
        self.up = up or Uploader(cfg)
        self.clock, self.sleep = clock, sleep
        cfg.data.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(cfg.data / "imports.sqlite", check_same_thread=False)
        self.db.execute("""CREATE TABLE IF NOT EXISTS sent (batch_id TEXT, key TEXT, size INTEGER, mtime REAL,
                           sha256 TEXT, photo_id TEXT, PRIMARY KEY (batch_id, key))""")
        self.stop = threading.Event()

    def batch(self) -> dict:
        found = [b for b in self.up.get_json("/agent/batches")["batches"] if b["id"] == self.batch_id]
        if not found:
            raise ValueError(f"no batch {self.batch_id}: see the list with --list")
        return found[0]

    def _done(self, it: Item) -> bool:
        r = self.db.execute("SELECT size, mtime FROM sent WHERE batch_id = ? AND key = ?", (self.batch_id, it.key)).fetchone()
        return r is not None and r[0] == it.size and abs(r[1] - it.mtime) < 1

    def _record(self, it: Item, sha: str, photo_id: str | None) -> None:
        self.db.execute("INSERT OR REPLACE INTO sent VALUES (?, ?, ?, ?, ?, ?)",
                        (self.batch_id, it.key, it.size, it.mtime, sha, photo_id))
        self.db.commit()

    def run_once(self, root: Path, quiet_s: float = 0.0) -> Counts:
        """One pass over root. quiet_s: leave files changed more recently than this for the next pass."""
        b = self.batch()
        media = b.get("media") or "print"
        now = self.clock()
        todo = [it for it in find_items(root) if now - it.changed >= quiet_s and not self._done(it)]
        n = Counts()
        if todo:
            log.info("importing %d files from %s into '%s' (%s)", len(todo), root, b["title"], media)
        tmp = self.cfg.work / f"import-{os.getpid()}-{threading.get_ident()}"
        for i, it in enumerate(todo, 1):
            if self.stop.is_set():
                break
            tmp.mkdir(parents=True, exist_ok=True)
            try:
                result = self._one(it, media, tmp)
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
            setattr(n, result, getattr(n, result) + 1)
            if result == "failed":
                n.errors.append(it.name)
            log.info("[%d/%d] %s: %s", i, len(todo), it.name, result)
        if todo:
            log.info("import of %s: %s", root, n.line())
        return n

    def _one(self, it: Item, media: str, tmp: Path) -> str:
        if it.size > MAX_FILE:
            log.warning("%s: bigger than %d MB, the most one photo can be", it.name, MAX_FILE // 1_000_000)
            self._record(it, "", None)  # not tried again unless the file changes
            return "unreadable"
        try:
            path = it.fetch(tmp)
            sha = sha256_file(path)
        except TooBig as e:
            log.warning("%s: %s", it.name, e)
            self._record(it, "", None)
            return "unreadable"
        except OSError as e:
            log.warning("%s: could not read (%s)", it.name, e)
            return "failed"
        same = self.db.execute("SELECT photo_id FROM sent WHERE batch_id = ? AND sha256 = ? AND photo_id IS NOT NULL",
                               (self.batch_id, sha)).fetchone()
        if same:  # the same picture under another name or folder
            self._record(it, sha, same[0])
            return "already"
        try:
            prep = prepare(path, tmp / "work", media)
        except ToolMissing as e:
            log.warning("%s: %s", it.name, e)
            return "failed"  # tried again next run, once the program is installed
        except UNREADABLE as e:
            log.warning("%s: not a readable image (%s)", it.name, e)
            self._record(it, sha, None)  # not tried again unless the file changes
            return "unreadable"
        for attempt in range(RETRIES):
            try:
                pid = self.up.upload(prep, it.name, it.mtime, batch_id=self.batch_id)
                self._record(it, sha, pid)
                return "already" if self.up.last_existed else "added"
            except (httpx.HTTPError, UploadError, KeyError, ValueError) as e:
                log.warning("%s: upload failed (%s)", it.name, e)
                if attempt < RETRIES - 1:
                    self.sleep(2.0 ** (attempt + 1))
        return "failed"

    def watch(self, root: Path, every_s: float = WATCH_S) -> None:
        log.info("watching %s for batch %s", root, self.batch_id)
        while not self.stop.is_set():
            try:
                self.run_once(root, QUIET_S)
            except Exception:
                log.exception("import of %s failed", root)
            self.stop.wait(every_s)

    def start(self, root: Path) -> threading.Thread:
        t = threading.Thread(target=self.watch, args=(root,), name="import", daemon=True)
        t.start()
        return t


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m recollectd.importer", description="Import a folder or .zip of photos into a batch.")
    ap.add_argument("source", nargs="?", type=Path, help="a folder (searched with its subfolders) or a .zip")
    ap.add_argument("--batch", help="the batch id (the end of the batch page's address)")
    ap.add_argument("--watch", action="store_true", help="keep checking the folder for new files")
    ap.add_argument("--list", action="store_true", help="list the batches and what each holds")
    a = ap.parse_args(argv)
    logging.basicConfig(stream=sys.stdout, level=logging.INFO, format="%(levelname)s %(message)s")
    cfg = Config.from_env()
    if a.list:
        for b in Uploader(cfg).get_json("/agent/batches")["batches"]:
            print(f"{b['id']}  {b.get('media') or 'print':<11}  {b['title']}")
        return 0
    if not a.source or not a.batch:
        ap.error("give a folder or .zip and --batch (see --list)")
    if not a.source.exists():
        ap.error(f"{a.source} does not exist")
    imp = Importer(cfg, a.batch)
    try:
        if a.watch:
            imp.watch(a.source)
            return 0
        n = imp.run_once(a.source)
    except (ValueError, httpx.HTTPError, UploadError) as e:
        print(e, file=sys.stderr)
        return 2
    print(n.line())
    return 1 if n.failed else 0


if __name__ == "__main__":
    sys.exit(main())
