import logging
import shutil
import sys
import time
from pathlib import Path

import httpx
from PIL import Image

from recollectd.config import Config
from recollectd.jobs import JobRunner
from recollectd.stage0 import prepare
from recollectd.uploader import UploadError, Uploader

log = logging.getLogger("recollectd")
EXTS = {".png", ".jpg", ".jpeg", ".tif", ".tiff"}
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

    def handle(self, p: Path) -> None:
        t0 = self.clock()
        try:
            prep = prepare(p, self.cfg.work)
        except (OSError, SyntaxError, ValueError, Image.DecompressionBombError, Image.UnidentifiedImageError) as e:
            self.reject(p, e)
            return
        try:
            pid = self.up.upload(prep, p.name, p.stat().st_mtime)
        except (httpx.HTTPError, UploadError, KeyError, ValueError) as e:
            n = self.retry.get(p, (0, 0.0))[0] + 1
            delay = min(BACKOFF_CAP_S, 2.0 ** n)
            self.retry[p] = (n, self.clock() + delay)
            log.error("%s: upload failed (%s); kept, retry in %.0fs", p.name, e, delay)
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
    Daemon(cfg).run()
