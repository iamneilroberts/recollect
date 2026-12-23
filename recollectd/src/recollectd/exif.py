"""Camera details of a photo that is already digital (#6): when the camera's clock says it was taken, which camera,
and where (GPS). Read only for batches of digital photos: scanner software writes its own dates, which are not the
photo's."""
import datetime as dt

from PIL import Image

MAKE, MODEL, EXIF_IFD, GPS_IFD = 0x010F, 0x0110, 0x8769, 0x8825
DATE_ORIGINAL, DATE_DIGITIZED = 0x9003, 0x9004
FIRST_YEAR = 1980  # no consumer digital camera before this; an earlier date is a reset clock


def _text(v) -> str | None:
    if isinstance(v, bytes):
        v = v.decode("utf-8", "replace")
    if not isinstance(v, str):
        return None
    v = v.replace("\x00", "").strip()
    return v or None


def _date(v) -> str | None:
    s = _text(v)
    try:
        t = dt.datetime.strptime(s[:19], "%Y:%m:%d %H:%M:%S") if s else None
    except ValueError:
        return None
    if not t or not FIRST_YEAR <= t.year <= dt.date.today().year + 1:
        return None
    return t.strftime("%Y-%m-%dT%H:%M:%S")


def _deg(v, ref) -> float | None:
    try:
        d, m, s = (float(x) for x in v)
    except (TypeError, ValueError, ZeroDivisionError):
        return None
    x = d + m / 60 + s / 3600
    return -x if _text(ref) in ("S", "W") else x


def camera_facts(im: Image.Image) -> dict:
    """{taken_at, camera, gps_lat, gps_lon}, each only when present and sane. taken_at is the camera's local time."""
    ex = im.getexif()
    sub = ex.get_ifd(EXIF_IFD)
    out: dict = {}
    taken = _date(sub.get(DATE_ORIGINAL)) or _date(sub.get(DATE_DIGITIZED))
    if taken:
        out["taken_at"] = taken
    make, model = _text(ex.get(MAKE)), _text(ex.get(MODEL))
    cam = model if make and model and model.lower().startswith(make.split()[0].lower()) else " ".join(filter(None, (make, model)))
    if cam:
        out["camera"] = cam[:100]
    gps = ex.get_ifd(GPS_IFD)
    lat, lon = _deg(gps.get(2), gps.get(1)), _deg(gps.get(4), gps.get(3))
    if lat is not None and lon is not None and -90 <= lat <= 90 and -180 <= lon <= 180 and (lat, lon) != (0, 0):
        out["gps_lat"], out["gps_lon"] = round(lat, 6), round(lon, 6)
    return out
