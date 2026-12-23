"""Slice MR: a scan uploaded from a member's own computer. Pulled from the Worker (outbound only) and run through
the same pipeline as a local scan. Safe to run twice: the Worker finds the photo by sha256 and returns it."""
import shutil
from pathlib import Path

from PIL import Image

from recollectd.stage0 import prepare
from recollectd.uploader import UploadError, Uploader

SUFFIX = {"jpg": ".jpg", "png": ".png", "tif": ".tif", "heic": ".heic"}


class Unreadable(Exception):
    """The file is not an image we can read. Trying again will not help."""


def ingest_upload(up: Uploader, upload_id: str, work: Path) -> dict:
    meta = up.get_json(f"/agent/uploads/{upload_id}")
    d = work / "uploads" / upload_id
    d.mkdir(parents=True, exist_ok=True)
    try:
        src = d / f"scan{SUFFIX[meta['ext']]}"
        up.download(f"/agent/uploads/{upload_id}/file", src)
        if src.stat().st_size != meta["bytes"]:
            raise UploadError(f"downloaded {src.stat().st_size} bytes, expected {meta['bytes']}")
        try:
            # a phone capture (#22): not the Z300, so no scanner colour fix; its print corners straighten the copies
            phone = meta.get("source") == "phone"
            prep = prepare(src, work, meta.get("media") or "print", scanner=not phone, quad=meta.get("quad") if phone else None)
        except (OSError, SyntaxError, ValueError, Image.DecompressionBombError, Image.UnidentifiedImageError) as e:
            raise Unreadable("not a readable image") from e
        try:
            mtime = meta["modified_at"] / 1000 if meta.get("modified_at") else None
            pid = up.upload(prep, meta["name"], mtime, upload_id=upload_id)
        finally:
            shutil.rmtree(prep.dir, ignore_errors=True)
    finally:
        shutil.rmtree(d, ignore_errors=True)
    return {"photo_id": pid}
