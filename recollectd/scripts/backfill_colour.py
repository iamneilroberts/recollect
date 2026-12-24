"""One-off (issue #1, search by main colour): the main colours of photos made before stage 0 had them.

Usage: cd recollectd && set -a; . ~/.config/recollect/recollectd.env; set +a; uv run python scripts/backfill_colour.py [--all] [--dry-run]
Outbound only, through the agent API like the daemon: lists photos with no colours, reads each one's web copy, posts
its colours. Nothing else is written. One pass in id order; safe to run again (it picks up what is still missing, and
redoes the photos with no colour at all, such as a blank sheet). --all redoes every photo, coloured or not, after
colour.py changes (each photo's colours are replaced). --dry-run prints the colours and posts nothing.
It reads the copy the family sees (?shown=1: a kept restoration's, #31), and also names a photo whose restoration was
kept before its job could name the restored copy's colours.
"""
import io
import sys

from PIL import Image

from recollectd.colour import profile
from recollectd.config import Config
from recollectd.uploader import Uploader


def main(dry: bool, every: bool) -> None:
    up = Uploader(Config.from_env())
    after, done, failed = "", 0, 0
    while True:
        photos = up.get_json(f"/agent/colours/missing?after={after}{'&all=1' if every else ''}")["photos"]
        if not photos:
            break
        for p in photos:
            after = p["id"]
            try:
                with Image.open(io.BytesIO(up.get_bytes(f"/agent/photos/{p['id']}/web?shown=1"))) as im:
                    colours = profile(im)
                if dry:
                    print(p["id"], colours)
                else:
                    up._req("POST", f"/agent/photos/{p['id']}/colours", json={"colours": colours})
                done += 1
            except Exception as e:  # one bad copy never stops the rest
                failed += 1
                print(p["id"], "skipped:", e)
    print(f"{done} photos done, {failed} skipped{' (dry run)' if dry else ''}")


if __name__ == "__main__":
    main("--dry-run" in sys.argv, "--all" in sys.argv)
