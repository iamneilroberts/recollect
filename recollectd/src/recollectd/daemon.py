import logging
import re
import shutil
import sys
import time
from pathlib import Path

import httpx
from PIL import Image

from recollectd.config import Config
from recollectd.importer import Importer
from recollectd.media import ToolMissing
from recollectd.jobs import SCANNER_KINDS, JobRunner
from recollectd.scanner import ScanConfig, ScanControl
from recollectd.stage0 import prepare
from recollectd.uploader import UploadError, Uploader

log = logging.getLogger("recollectd")
BACK_RE = re.compile(r"^scan-\d{8}-\d{6}-back(?:-of-(\d{8}-\d{6}))?\.png$")
EXTS = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".heic", ".heif"}
SWEEP_S = 2.0
BACKOFF_CAP_S = 300.0


class Daemon:
    def __init__(self, cfg: Config, uploader: Uploader | None = None, clock=time.monotonic):
        self.cfg = cfg
        self.up = uploader or Uploader(cfg)
        self.clock = clock
        self.sizes: dict[Path, int] = {}
        self.retry: dict[Path, tuple[int, float]] = {}  # path -> (failures, next_try)
        cfg.inbox.mkdir(parents=True, exist_ok=True)
        cfg.work.mkdir(parents=True, exist_ok=True)

    def candidates(self) -> list[Path]:
        return sorted(p for p in self.cfg.inbox.iterdir()
                      if p.is_file() and not p.name.startswith(".")
                      and p.suffix.lower() in EXTS)

    def sweep(self) -> None:
        seen: dict[Path, int] = {}
        for p in self.candidates():
            try:
                seen[p] = p.stat().st_size
            except FileNotFoundError:
                continue
        stable = [p for p, s in seen.items() if self.sizes.get(p) == s]
        self.sizes = seen
        for p in stable:
            if self.retry.get(p, (0, 0.0))[1] > self.clock():
                continue
            self.handle(p)

    def backoff(self, p: Path, err: Exception) -> None:
        n = self.retry.get(p, (0, 0.0))[0] + 1
        delay = min(BACKOFF_CAP_S, 2.0 ** n)
        self.retry[p] = (n, self.clock() + delay)
        log.error("%s: upload failed (%s); kept, retry in %.0fs", p.name, err, delay)

    def handle(self, p: Path) -> None:
        t0 = self.clock()
        # a back the scanner was told about (scan-<time>-back[-of-<front time>].png) pairs with its front, so it waits
        # until every earlier scan has gone up
        told = BACK_RE.match(p.name)
        if told and any(q.name.startswith("scan-") and q < p for q in self.candidates()):
            return
        try:
            # the batch scanning at the file's time says what it holds (prints, negatives, slides...)
            media = self.up.get_json(f"/agent/batches/active?at={int(p.stat().st_mtime * 1000)}").get("media") or "print"
        except (httpx.HTTPError, UploadError, ValueError) as e:
            self.backoff(p, e)
            return
        try:
            # only the Z300 loop's scan-*.png get its colour fix; flatbed-*.png and other producers do not
            prep = prepare(p, self.cfg.work, media, scanner=p.name.startswith("scan-"))
        except ToolMissing as e:
            self.backoff(p, e)
            return
        except (OSError, SyntaxError, ValueError, Image.DecompressionBombError, Image.UnidentifiedImageError) as e:
            self.reject(p, e)
            return
        try:
            pid = self.up.upload(prep, p.name, p.stat().st_mtime, back=bool(told),
                                 front=f"scan-{told[1]}.png" if told and told[1] else None)
        except (httpx.HTTPError, UploadError, KeyError, ValueError) as e:
            self.backoff(p, e)
            return
        web_b, thumb_b = prep.web.stat().st_size, prep.thumb.stat().st_size
        p.unlink()
        self.retry.pop(p, None)
        self.sizes.pop(p, None)
        shutil.rmtree(prep.dir, ignore_errors=True)
        log.info("%s -> %s original=%dB web=%dB thumb=%dB %dx%d dpi=%s %.1fs", p.name, pid,
                 prep.bytes, web_b, thumb_b, prep.width, prep.height, prep.dpi, self.clock() - t0)

    def reject(self, p: Path, err: Exception) -> None:
        dest = self.cfg.inbox / "rejected"
        dest.mkdir(exist_ok=True)
        shutil.move(str(p), dest / p.name)
        self.sizes.pop(p, None)
        log.error("%s: undecodable (%s); moved to rejected/", p.name, err)

    def run(self) -> None:
        log.info("watching %s -> %s", self.cfg.inbox, self.cfg.url)
        while True:
            try:
                self.sweep()
            except Exception:
                log.exception("sweep failed")
            time.sleep(SWEEP_S)


def main() -> None:
    logging.basicConfig(stream=sys.stdout, level=logging.INFO, format="%(levelname)s %(message)s")
    cfg = Config.from_env()
    JobRunner(cfg).start()
    sc = ScanConfig.from_env(cfg.inbox)
    if sc:  # scanner control from the app (#2): its own runner, polled more often
        ctl = ScanControl(sc, Uploader(cfg))
        ctl.start()
        JobRunner(cfg, poll_s=5.0, kinds=SCANNER_KINDS, scanner=ctl).start()
    if cfg.import_dir and cfg.import_batch:  # a folder of existing scans or photos, kept importing (#32)
        Importer(cfg, cfg.import_batch).start(cfg.import_dir)
    Daemon(cfg).run()
