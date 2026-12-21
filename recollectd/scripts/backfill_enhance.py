"""One-off (slice ME): enhanced web and thumb copies for photos uploaded before enhancement existed.

Usage: cd recollectd && uv run python scripts/backfill_enhance.py [--dry-run]
Reads originals from R2 and writes web/, thumb/ and photos.enhance with wrangler (remote).
Originals are only read. Photos whose enhance column is already set are skipped, so it can be re-run.
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

from recollectd.enhance import enhance
from recollectd.stage0 import crop_to_print, make_derivatives

WORKER = Path(__file__).resolve().parents[2] / "worker"
BUCKET, DB = "recollect-vault", "recollect"


def wrangler(*args: str) -> str:
    r = subprocess.run(["npx", "wrangler", *args], cwd=WORKER, capture_output=True, text=True,
                       env={**__import__("os").environ, "WRANGLER_HIDE_BANNER": "true"})
    if r.returncode:
        raise SystemExit(f"wrangler {' '.join(args[:3])} failed:\n{r.stderr[-800:]}")
    return r.stdout


def main(dry: bool) -> None:
    out = wrangler("d1", "execute", DB, "--remote", "--json", "--command",
                   "SELECT id, ext FROM photos WHERE status = 'ready' AND enhance IS NULL ORDER BY id")
    rows = json.loads(out)[0]["results"]
    print(f"{len(rows)} photos to enhance{' (dry run)' if dry else ''}")
    with tempfile.TemporaryDirectory() as tmp:
        t = Path(tmp)
        for r in rows:
            pid, ext = r["id"], r["ext"]
            orig = t / f"{pid}.{ext}"
            wrangler("r2", "object", "get", f"{BUCKET}/originals/{pid}.{ext}", "--remote", "--file", str(orig))
            with Image.open(orig) as im:
                im.load()
                dpi = round(float(im.info["dpi"][0])) if im.info.get("dpi") else None
                copy, params = enhance(crop_to_print(im.convert("RGB"), dpi))
            web, thumb = t / f"{pid}.web.webp", t / f"{pid}.thumb.webp"
            make_derivatives(copy, web, thumb)
            print(pid, params)
            if dry:
                continue
            for kind, f in (("web", web), ("thumb", thumb)):
                wrangler("r2", "object", "put", f"{BUCKET}/{kind}/{pid}.webp", "--remote",
                         "--file", str(f), "--content-type", "image/webp")
            sql = "UPDATE photos SET enhance = '{}' WHERE id = '{}' AND enhance IS NULL".format(
                json.dumps(params).replace("'", "''"), pid)
            wrangler("d1", "execute", DB, "--remote", "--command", sql)


if __name__ == "__main__":
    main("--dry-run" in sys.argv)
