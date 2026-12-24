"""One-off (issue #1 step 5): the "same print scanned twice?" hash and sharpness for photos made before stage 0 had them.

Usage: cd recollectd && set -a; . ~/.config/recollect/recollectd.env; set +a; uv run python scripts/backfill_dhash.py [--dry-run]
Outbound only, through the agent API like the daemon: lists photos with no hash, reads each one's web copy, posts the
hash. Nothing else is written. One pass in id order; safe to run again (it picks up what is still missing).
"""
import io
import sys

from PIL import Image

from recollectd.config import Config
from recollectd.dhash import fingerprint
from recollectd.uploader import Uploader


def main(dry: bool) -> None:
    up = Uploader(Config.from_env())
    after, done, failed = "", 0, 0
    while True:
        photos = up.get_json(f"/agent/duplicates/unhashed?after={after}")["photos"]
        if not photos:
            break
        for p in photos:
            after = p["id"]
            try:
                with Image.open(io.BytesIO(up.get_bytes(f"/agent/photos/{p['id']}/web"))) as im:
                    dh, sharp = fingerprint(im)
                if not dry:
                    up._req("POST", f"/agent/photos/{p['id']}/dhash", json={"dhash": dh, "sharpness": sharp})
                done += 1
            except Exception as e:  # one bad copy never stops the rest
                failed += 1
                print(p["id"], "skipped:", e)
    print(f"{done} photos hashed, {failed} skipped{' (dry run)' if dry else ''}")


if __name__ == "__main__":
    main("--dry-run" in sys.argv)
