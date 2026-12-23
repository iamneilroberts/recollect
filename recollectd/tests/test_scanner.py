"""Scanner control (#2), station status (#1), flatbed scans (#3), and the scan loop script (#1)."""
import json
import os
import subprocess
import time
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from recollectd.jobs import SCANNER_KINDS, JobRunner
from recollectd.scanner import Refused, ScanConfig, ScanControl

SCRIPT = Path(__file__).resolve().parents[2] / "scanstation" / "watch-scan.sh"
NOW = 1_800_000_000.0


class Run:
    """Records argv lists; answers like systemctl/scanimage would."""

    def __init__(self, active="active", code=0, on_scan=None):
        self.calls, self.active, self.code, self.on_scan = [], active, code, on_scan

    def __call__(self, argv, **kw):
        assert isinstance(argv, list) and "shell" not in kw
        self.calls.append(argv)
        if argv[0] == "scanimage" and self.on_scan:
            self.on_scan(Path(argv[-1]))
        out = self.active if argv[-2:-1] == ["is-active"] else ""
        return subprocess.CompletedProcess(argv, self.code, out + "\n", "boom" if self.code else "")


def control(tmp_path, run=None, **kw):
    sc = ScanConfig(inbox=tmp_path / "inbox", settings=tmp_path / "scan-settings", **kw)
    sc.inbox.mkdir(exist_ok=True)
    return ScanControl(sc, up=None, run=run or Run(), clock=lambda: NOW)


def cmd(command, **args):
    return {"command": command, "args": args, "by": "kat@example.com", "at": int(NOW * 1000) - 5000}


def test_scanner_runner_claims_only_scanner_jobs(cfg, fake):
    fake.jobs.append({"id": "S1", "kind": "scanner", "claim_token": "t", "payload": cmd("stop")})
    seen = []
    r = JobRunner(cfg, kinds=SCANNER_KINDS, scanner=lambda p: seen.append(p) or {"message": "ok"})
    assert r.poll_once() is True
    assert json.loads(fake.requests[0][3]) == {"kinds": ["scanner"]}
    assert seen[0]["command"] == "stop"
    fake.jobs.append({"id": "S2", "kind": "scanner", "claim_token": "t2", "payload": cmd("start")})

    def refuse(p):
        raise Refused("no")
    JobRunner(cfg, kinds=SCANNER_KINDS, scanner=refuse).poll_once()
    fail = [json.loads(q[3]) for q in fake.requests if q[1].endswith("/S2/fail")]
    assert fail == [{"claim_token": "t2", "error": "no", "retry": False}]


def test_start_and_stop_run_systemctl_with_an_argv_list(tmp_path):
    run = Run()
    c = control(tmp_path, run)
    assert c(cmd("start"))["message"] == "scan loop started"
    c(cmd("stop"))
    assert ["systemctl", "--user", "start", "recollect-scan.service"] in run.calls
    assert ["systemctl", "--user", "stop", "recollect-scan.service"] in run.calls
    with pytest.raises(Refused):
        control(tmp_path, Run(code=1))(cmd("start"))


def test_settings_file_only_takes_allowed_values(tmp_path):
    c = control(tmp_path)
    c(cmd("settings", resolution=600))
    assert (tmp_path / "scan-settings").read_text() == "resolution=600\n"
    assert c.resolution() == 600
    for bad in (1200, "600\nresolution=300", None):
        with pytest.raises(Refused):
            c(cmd("settings", resolution=bad))
    assert (tmp_path / "scan-settings").read_text() == "resolution=600\n"


def test_old_or_unknown_commands_are_refused(tmp_path):
    c = control(tmp_path)
    with pytest.raises(Refused, match="too long"):
        c(dict(cmd("start"), at=int((NOW - 3600) * 1000)))
    with pytest.raises(Refused, match="unknown"):
        c(cmd("reboot"))


def test_status_reads_the_loop_and_its_status_file(tmp_path):
    c = control(tmp_path)
    (c.sc.inbox / ".scan-status").write_text("state=jam\nlast_scan=1700000000\nscans=7\nerror=A print is stuck.\nerror_at=1700000100\n")
    s = c.status()
    assert s == {"loop": "running", "state": "jam", "resolution": 300, "last_scan_at": 1_700_000_000_000, "scans": 7,
                 "error": "A print is stuck.", "error_at": 1_700_000_100_000, "flatbed": {"configured": False, "film": False},
                 "next_back": False}
    (c.sc.inbox / ".scan-123.png.part").write_bytes(b"x")
    assert c.status()["state"] == "scanning"
    (c.sc.inbox / ".scan-status").write_text("state=$(reboot)\n")
    (c.sc.inbox / ".scan-123.png.part").unlink()
    assert c.status()["state"] == "unknown"
    assert control(tmp_path, Run(active="inactive")).status()["loop"] == "stopped"


def lid_with_prints(path: Path, dpi: int):
    a = np.full((int(8.5 * dpi), int(11 * dpi), 3), 245, np.uint8)
    rng = np.random.default_rng(1)
    for y, x in ((dpi, dpi), (dpi, 6 * dpi)):
        a[y:y + 4 * dpi, x:x + 4 * dpi] = rng.integers(40, 160, (4 * dpi, 4 * dpi, 3), dtype=np.uint8)
    Image.fromarray(a).save(path, "TIFF")


def test_flatbed_scan_puts_each_print_in_the_inbox(tmp_path):
    run = Run(on_scan=lambda p: lid_with_prints(p, 100))
    c = control(tmp_path, run, flatbed_device="epson2:net:192.168.1.20", flatbed_source="Flatbed")
    r = c(cmd("flatbed", source="flatbed", resolution=300, mode="gray"))
    assert r["message"] == "2 prints found"
    argv = run.calls[0]
    assert argv[:8] == ["scanimage", "-d", "epson2:net:192.168.1.20", "--source", "Flatbed", "--resolution", "300", "--mode"]
    assert argv[8] == "Gray"
    files = sorted(p.name for p in c.sc.inbox.iterdir() if not p.name.startswith(".scan-status"))
    assert len(files) == 2 and all(f.startswith("flatbed-") and f.endswith(".png") for f in files)
    with Image.open(c.sc.inbox / files[0]) as im:
        assert round(im.info["dpi"][0]) == 300 and im.size[0] < 600
    with pytest.raises(Refused, match="no film unit"):
        c(cmd("flatbed", source="film", resolution=2400, mode="color"))
    with pytest.raises(Refused, match="no flatbed"):
        control(tmp_path)(cmd("flatbed", source="flatbed", resolution=600, mode="color"))


def test_config_is_opt_in_and_checks_names(tmp_path):
    assert ScanConfig.from_env(tmp_path, {}) is None
    sc = ScanConfig.from_env(tmp_path, {"RECOLLECT_SCAN_CONTROL": "1", "RECOLLECT_FLATBED_FILM_SOURCE": "Transparency Unit"})
    assert sc.unit == "recollect-scan.service" and sc.film_source == "Transparency Unit"
    for key, bad in (("RECOLLECT_FLATBED_DEVICE", "x; rm -rf ~"), ("RECOLLECT_SCAN_UNIT", "../evil.service")):
        with pytest.raises(SystemExit):
            ScanConfig.from_env(tmp_path, {"RECOLLECT_SCAN_CONTROL": "1", key: bad})


# ---- the scan loop script, with a fake scanimage (no scanner needed) ----

FAKE_SCANIMAGE = """#!/usr/bin/env bash
# answers in turn from $FAKE_DIR/plan: "nodocs", "jam", "nodevice", or a PNG file to deliver
n=$(cat "$FAKE_DIR/n" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$FAKE_DIR/n"
echo "$@" >> "$FAKE_DIR/args"
step=$(sed -n "${n}p" "$FAKE_DIR/plan")
out=; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done
case $step in
  nodocs) echo "scanimage: sane_start: Document feeder out of documents" >&2; exit 1 ;;
  jam) echo "scanimage: sane_start: Document feeder jammed" >&2; exit 1 ;;
  nodevice) echo "scanimage: open of device ephoto:ephoto:z300 failed: Invalid argument" >&2; exit 1 ;;
  *) cp "$step" "$out" ;;
esac
"""


def run_loop(tmp_path, plan, settings=None, after_scan="exit 0"):
    bin_, fake = tmp_path / "bin", tmp_path / "fake"
    bin_.mkdir(); fake.mkdir()
    (bin_ / "scanimage").write_text(FAKE_SCANIMAGE)
    (bin_ / "sleep").write_text(f"#!/bin/sh\n{after_scan}\n")  # no waiting in tests (the loop sleeps after a scan)
    for f in bin_.iterdir():
        f.chmod(0o755)
    (fake / "plan").write_text("\n".join(plan) + "\n")
    if settings is not None:
        (tmp_path / "scan-settings").write_text(settings)
    inbox = tmp_path / "inbox"
    env = dict(os.environ, PATH=f"{bin_}:{os.environ['PATH']}", FAKE_DIR=str(fake), RECOLLECT_INBOX=str(inbox),
               RECOLLECT_SCAN_SETTINGS=str(tmp_path / "scan-settings"), RECOLLECT_SCAN_LOOPS=str(len(plan)))
    subprocess.run(["bash", str(SCRIPT)], env=env, check=True, capture_output=True, timeout=60)
    status = dict(line.split("=", 1) for line in (inbox / ".scan-status").read_text().splitlines())
    return inbox, status, (fake / "args").read_text().splitlines()


def png(tmp_path, name, h, w=50):
    p = tmp_path / name
    Image.new("RGB", (w, h), "gray").save(p)
    return str(p)


def test_loop_saves_scans_and_quarantines_misfeeds(tmp_path):
    good, short = png(tmp_path, "good.png", 900), png(tmp_path, "short.png", 40)
    inbox, status, args = run_loop(tmp_path, ["nodocs", good, short], settings="resolution=600\nresolution=9999; reboot\n")
    assert len(list(inbox.glob("scan-*.png"))) == 1
    assert len(list((inbox / "misfeeds").glob("misfeed-*.png"))) == 1
    assert status["state"] == "misfeed" and status["scans"] == "1" and status["last_scan"]
    assert all("--resolution 600" in a for a in args)  # the bad line was ignored


def test_next_scan_is_a_back_for_one_scan_only(tmp_path):
    c = control(tmp_path)
    with pytest.raises(Refused):
        c(cmd("back", on="yes"))
    assert c(cmd("back", on=True))["status"]["next_back"] is True
    good = png(tmp_path, "good.png", 900)
    inbox, _, _ = run_loop(tmp_path, ["nodocs", good, good])
    names = sorted(p.name for p in inbox.glob("scan-*.png"))
    assert len(names) == 2 and names[0].endswith("-back.png") != names[1].endswith("-back.png")  # no front yet
    # flagged after a print: the back names that print's scan
    (tmp_path / "b").mkdir()
    flag = tmp_path / "b" / "next-is-back"
    inbox, _, _ = run_loop(tmp_path / "b", [good, good], after_scan=f'[ -e "$FAKE_DIR/once" ] || {{ touch "$FAKE_DIR/once" "{flag}"; }}')
    front, back = sorted([p.name for p in inbox.glob("scan-*.png")], key=len)
    assert back == f"scan-{back[5:20]}-back-of-{front[5:20]}.png" and not flag.exists()
    assert c.status()["next_back"] is False  # the loop took the flag off with that one scan


def test_loop_reports_jams_and_a_missing_scanner(tmp_path):
    _, status, _ = run_loop(tmp_path, ["jam"])
    assert status["state"] == "jam" and "stuck" in status["error"]
    (tmp_path / "c").mkdir()
    assert run_loop(tmp_path / "c", ["nodevice"])[1]["state"] == "no_scanner"
    (tmp_path / "b").mkdir()
    _, status, args = run_loop(tmp_path / "b", ["nodevice", "nodocs"])
    # it came back: waiting again, and the last problem stays on show until the next good scan
    assert status["state"] == "waiting" and "not connected" in status["error"] and status["error_at"]
    assert "--resolution 300" in args[0]  # no settings file: 300 dpi


def test_a_failed_scanner_command_is_not_tried_again(cfg, fake):
    fake.jobs.append({"id": "S3", "kind": "scanner", "claim_token": "t3", "payload": cmd("flatbed")})

    def broken(p):
        raise OSError("disk full")
    JobRunner(cfg, kinds=SCANNER_KINDS, scanner=broken).poll_once()
    fail = [json.loads(q[3]) for q in fake.requests if q[1].endswith("/S3/fail")]
    assert fail[0]["retry"] is False
