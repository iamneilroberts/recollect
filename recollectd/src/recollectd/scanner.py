"""Scanner control from the app (#2), station status (#1) and flatbed scans (#3).

The browser never talks to the homelab. A member's command is a 'scanner' job on the Worker; a second job runner
(kinds = SCANNER_KINDS, so a long enrich job never holds up a stop) claims it and ScanControl applies it:
  start / stop  -> systemctl --user start|stop <scan-loop unit>
  settings      -> the scan loop's settings file (watch-scan.sh reads it before every scan)
  back          -> the "next-is-back" file beside it: the loop names its next scan scan-<time>-back.png and removes
                   the file, and the daemon tells the Worker that scan is the back of the one before it (#4)
  flatbed       -> scanimage on the configured flatbed, split into prints, each written into the inbox
Every program is run with an argv list (never a shell), and every value comes from an allowlist.
Status (loop running?, the loop's .scan-status file, settings, flatbed set up?) is posted every minute and on change.

Env (opt-in): RECOLLECT_SCAN_CONTROL=1. Optional: RECOLLECT_SCAN_UNIT (default recollect-scan.service),
RECOLLECT_SCAN_SETTINGS (default ~/.config/recollect/scan-settings), RECOLLECT_FLATBED_DEVICE (a SANE device name,
see `scanimage -L`), RECOLLECT_FLATBED_SOURCE (e.g. Flatbed), RECOLLECT_FLATBED_FILM_SOURCE (e.g. Transparency Unit).
"""
import logging
import os
import re
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from PIL import Image

from recollectd import flatbed

log = logging.getLogger("recollectd")

UNIT_RE = re.compile(r"^[A-Za-z0-9@_.-]{1,80}\.service$")
DEVICE_RE = re.compile(r"^[A-Za-z0-9_:./@+=-]{1,120}$")  # SANE names such as epson2:net:192.168.1.20
SOURCE_RE = re.compile(r"^[A-Za-z0-9 ()_-]{1,40}$")        # SANE source names such as "Transparency Unit"
SHEETFED_DPI = (300, 600)
FLATBED_DPI = (300, 600, 1200, 2400)
STALE_S = 15 * 60        # a command older than this is not applied (the homelab was off when it was sent)
REPORT_S = 60            # status is posted at least this often
CHECK_S = 5              # and checked for changes this often
FLATBED_TIMEOUT_S = 900
STATES = {"waiting", "misfeed", "jam", "no_scanner", "error"}


class Refused(Exception):
    """A command that cannot be applied. Trying again will not help; the message is shown in the app."""


@dataclass(frozen=True)
class ScanConfig:
    inbox: Path
    unit: str = "recollect-scan.service"
    settings: Path = Path("~/.config/recollect/scan-settings").expanduser()
    flatbed_device: str | None = None
    flatbed_source: str | None = None
    film_source: str | None = None

    @property
    def status_file(self) -> Path:
        return self.inbox / ".scan-status"

    @property
    def back_flag(self) -> Path:
        return self.settings.with_name("next-is-back")  # watch-scan.sh looks for it beside its settings file

    @classmethod
    def from_env(cls, inbox: Path, env=None) -> "ScanConfig | None":
        """None unless RECOLLECT_SCAN_CONTROL=1. Raises SystemExit on a value that is not allowed."""
        env = os.environ if env is None else env
        if env.get("RECOLLECT_SCAN_CONTROL") != "1":
            return None

        def pick(key: str, rx: re.Pattern, default: str | None = None) -> str | None:
            v = env.get(key) or default
            if v is not None and not rx.match(v):
                raise SystemExit(f"recollectd: {key} has characters that are not allowed: {v!r}")
            return v

        film = pick("RECOLLECT_FLATBED_FILM_SOURCE", SOURCE_RE)
        return cls(
            inbox=inbox,
            unit=pick("RECOLLECT_SCAN_UNIT", UNIT_RE, "recollect-scan.service"),
            settings=Path(env.get("RECOLLECT_SCAN_SETTINGS") or "~/.config/recollect/scan-settings").expanduser(),
            flatbed_device=pick("RECOLLECT_FLATBED_DEVICE", DEVICE_RE),
            flatbed_source=pick("RECOLLECT_FLATBED_SOURCE", SOURCE_RE),
            film_source=film,
        )


def read_kv(path: Path) -> dict[str, str]:
    try:
        lines = path.read_text(errors="replace").splitlines()
    except OSError:
        return {}
    return dict(line.split("=", 1) for line in lines if "=" in line)


def _int(v: str | None) -> int | None:
    return int(v) if v and v.isdigit() else None


class ScanControl:
    def __init__(self, sc: ScanConfig, up, run=subprocess.run, clock=time.time):
        self.sc, self.up, self.run_cmd, self.clock = sc, up, run, clock
        self.stop = threading.Event()

    def _run(self, argv: list[str], timeout: float = 30) -> subprocess.CompletedProcess:
        return self.run_cmd(argv, capture_output=True, text=True, timeout=timeout, check=False)

    # ---- status ----

    def loop_state(self) -> str:
        try:
            out = self._run(["systemctl", "--user", "is-active", self.sc.unit], timeout=10).stdout.strip()
        except (OSError, subprocess.TimeoutExpired):
            return "unknown"
        return {"active": "running", "activating": "running", "inactive": "stopped", "deactivating": "stopped",
                "failed": "failed"}.get(out, "unknown")

    def resolution(self) -> int:
        r = 300
        for line in (self.sc.settings.read_text().splitlines() if self.sc.settings.exists() else []):
            if line in ("resolution=300", "resolution=600"):
                r = int(line.split("=")[1])
        return r

    def status(self) -> dict:
        loop = self.loop_state()
        kv = read_kv(self.sc.status_file)
        state = kv.get("state") if kv.get("state") in STATES else "unknown"
        if loop != "running":
            state = "unknown"  # the file is what the loop last wrote before it stopped
        elif any(p.stat().st_size > 0 for p in self.sc.inbox.glob(".scan-*.part")):
            state = "scanning"  # scanimage is writing a print now
        last, err_at = _int(kv.get("last_scan")), _int(kv.get("error_at"))
        return {
            "loop": loop, "state": state, "resolution": self.resolution(),
            "last_scan_at": last * 1000 if last else None, "scans": _int(kv.get("scans")),
            "error": (kv.get("error") or "")[:200] or None, "error_at": err_at * 1000 if err_at else None,
            "flatbed": {"configured": bool(self.sc.flatbed_device), "film": bool(self.sc.flatbed_device and self.sc.film_source)},
            "next_back": self.sc.back_flag.exists(),
        }

    # ---- commands ----

    def __call__(self, payload: dict) -> dict:
        """Runs one 'scanner' job. Returns {message, status}; raises Refused."""
        at = payload.get("at")
        if not isinstance(at, (int, float)) or self.clock() - at / 1000 > STALE_S:
            raise Refused("not applied: it waited too long (the homelab was off when it was sent)")
        cmd, args = payload.get("command"), payload.get("args") or {}
        if cmd in ("start", "stop"):
            msg = self._unit(cmd)
        elif cmd == "settings":
            msg = self._settings(args.get("resolution"))
        elif cmd == "back":
            msg = self._back(args.get("on"))
        elif cmd == "flatbed":
            msg = self.flatbed_scan(args.get("source", "flatbed"), args.get("resolution", 600), args.get("mode", "color"))
        else:
            raise Refused(f"unknown command {cmd!r}")
        return {"message": msg, "status": self.status()}

    def _unit(self, verb: str) -> str:
        try:
            r = self._run(["systemctl", "--user", verb, self.sc.unit])
        except (OSError, subprocess.TimeoutExpired) as e:
            raise Refused(f"could not {verb} the scan loop: {e}") from e
        if r.returncode:
            raise Refused(f"could not {verb} the scan loop: {(r.stderr or '').strip()[:200]}")
        return "scan loop started" if verb == "start" else "scan loop stopped"

    def _settings(self, resolution) -> str:
        if resolution not in SHEETFED_DPI:
            raise Refused("resolution must be 300 or 600")
        p = self.sc.settings
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + ".tmp")
        tmp.write_text(f"resolution={resolution}\n")
        tmp.replace(p)  # the loop never reads a half-written file
        return f"next scans at {resolution} dpi"

    def _back(self, on) -> str:
        if on is not True and on is not False:
            raise Refused("on must be true or false")
        f = self.sc.back_flag
        if on:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text("1\n")
            return "the next scan is the back of the last one"
        f.unlink(missing_ok=True)
        return "the next scan is a new photo"

    def flatbed_scan(self, source: str, resolution: int, mode: str) -> str:
        """Scans the whole flatbed, splits it into prints and puts each one in the inbox (lossless PNG, the scan's dpi)."""
        sc = self.sc
        if not sc.flatbed_device:
            raise Refused("no flatbed scanner is set up on the homelab")
        if source not in ("flatbed", "film") or resolution not in FLATBED_DPI or mode not in ("color", "gray"):
            raise Refused("that flatbed setting is not allowed")
        film = source == "film"
        if film and not sc.film_source:
            raise Refused("the flatbed has no film unit set up")
        src = sc.film_source if film else sc.flatbed_source
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(self.clock()))
        tmp = sc.inbox / f".flatbed-{stamp}.tif.part"
        argv = ["scanimage", "-d", sc.flatbed_device, *(["--source", src] if src else []), "--resolution", str(resolution),
                "--mode", "Color" if mode == "color" else "Gray", "--format=tiff", "-o", str(tmp)]
        try:
            r = self._run(argv, timeout=FLATBED_TIMEOUT_S)
            if r.returncode or not tmp.exists():
                raise Refused("the flatbed scan failed: " + ((r.stderr or "").strip().splitlines() or ["no picture"])[-1][:200])
            try:
                with Image.open(tmp) as im:
                    im.load()
                    boxes = flatbed.split_prints(im, dpi=resolution, film=film)
                    pieces = flatbed.crop_all(im, boxes) if boxes else [im.copy()]
            except Image.DecompressionBombError as e:
                raise Refused("that scan is too big to open; choose a lower resolution") from e
        except subprocess.TimeoutExpired as e:
            raise Refused("the flatbed scan took too long and was stopped") from e
        finally:
            tmp.unlink(missing_ok=True)
        for i, piece in enumerate(pieces, 1):
            part = sc.inbox / f".flatbed-{stamp}-{i}.png.part"
            piece.save(part, "PNG", dpi=(resolution, resolution))
            part.rename(sc.inbox / f"flatbed-{stamp}-{i}.png")  # the daemon only picks up the finished name
        what = "frames" if film else "prints"
        return f"{len(boxes)} {what} found" if boxes else f"no separate {what} found; the whole scan was kept"

    # ---- status reports ----

    def report_loop(self) -> None:
        last, sent_at = None, 0.0
        while not self.stop.is_set():
            try:
                s = self.status()
                if s != last or self.clock() - sent_at >= REPORT_S:
                    self.up._req("POST", "/agent/scanner/status", json=s)
                    last, sent_at = s, self.clock()
            except Exception as e:
                log.warning("scanner status report failed: %s", e)
            self.stop.wait(CHECK_S)

    def start(self) -> threading.Thread:
        t = threading.Thread(target=self.report_loop, name="scanner-status", daemon=True)
        t.start()
        return t
