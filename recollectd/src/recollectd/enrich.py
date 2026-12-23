"""M3 enrichment: describe a chunk of photos with `claude -p` (Read tool on a temp folder of
1024 px JPEGs), validate with the Worker's contract rules, return the job result body.
Claude gets the names of confirmed faces with their positions; it never names a face itself."""
import io
import json
import logging
import shutil
import tempfile
from datetime import date
from pathlib import Path

from PIL import Image

from recollectd.priors import DATE_RE, _call

log = logging.getLogger("recollectd")

PROMPT_FILE = Path(__file__).resolve().parents[2] / "prompts" / "enrich.md"
TIMEOUT_S = 900
MODEL = "sonnet"
SIZE = 1024

CATEGORIES = ["candid people", "posed group", "portrait", "baby or child", "event", "scenery", "building",
              "vehicle", "pet or animal", "document or other"]
PRECISIONS = ["day", "month", "season", "year", "range", "decade"]
OCCASIONS = ["Christmas", "Easter", "Thanksgiving", "birthday", "wedding", "graduation", "vacation", "reunion",
             "funeral", "holiday other", "none"]
SETTINGS = ["indoor", "outdoor"]
COLOR_TYPES = ["black-and-white", "toned", "hand-tinted", "color"]


def _s(n):
    return {"type": "string", "maxLength": n}


def _list(item, n):
    return {"type": "array", "maxItems": n, "items": item}


_PLACE_PART = {"type": ["string", "null"], "maxLength": 200}
# field -> JSON schema of a non-null value (the contract table)
VALUES = {
    "category": {"enum": CATEGORIES},
    "caption": _s(300),
    "description": _s(1200),
    "date_earliest": {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$"},
    "date_latest": {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$"},
    "date_precision": {"enum": PRECISIONS},
    "place": {"type": "object", "additionalProperties": False, "required": ["name", "city", "state", "country"],
              "properties": {k: _PLACE_PART for k in ("name", "city", "state", "country")}},
    "event": _s(200),
    "occasion": {"enum": OCCASIONS},
    "setting": {"enum": SETTINGS},
    "scene": _s(100),
    "tags": _list(_s(50), 20),
    "visible_text": _s(2000),
    "back_text": _s(2000),
    "color_type": {"enum": COLOR_TYPES},
    "has_date_stamp": {"type": "boolean"},
    "open_questions": _list(_s(300), 5),
}
# Required in the schema so Claude answers them (value may still be null); the rest are optional.
CORE = ["category", "caption", "description", "date_earliest", "date_latest", "date_precision", "place",
        "setting", "tags", "color_type"]


def _field_schema(v):
    return {"type": "object", "additionalProperties": False, "required": ["value", "confidence", "evidence"],
            "properties": {"value": {"anyOf": [{"type": "null"}, v]},
                           "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                           "evidence": _list(_s(300), 5)}}


SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["photos"],
    "properties": {"photos": {"type": "array", "items": {
        "type": "object", "additionalProperties": False, "required": ["ref", "fields"],
        "properties": {"ref": {"type": "string"},
                       "fields": {"type": "object", "additionalProperties": False, "required": CORE,
                                  "properties": {f: _field_schema(v) for f, v in VALUES.items()}}}}}},
}


class InvalidEnrich(ValueError):
    pass


def _str(v, n, what):
    # length in UTF-16 units, as the Worker's JS .length counts (an emoji is 2)
    if not isinstance(v, str) or len(v.encode("utf-16-le", "surrogatepass")) // 2 > n:
        raise InvalidEnrich(f"{what} must be a string of at most {n} chars")


def _strs(v, n_items, n, what):
    if not isinstance(v, list) or len(v) > n_items:
        raise InvalidEnrich(f"{what} must be a list of at most {n_items}")
    for i, s in enumerate(v):
        _str(s, n, f"{what}[{i}]")


def _value(field, v, what):
    spec = VALUES[field]
    if "enum" in spec:
        if v not in spec["enum"]:
            raise InvalidEnrich(f"{what} must be one of {spec['enum']}")
    elif field == "has_date_stamp":
        if not isinstance(v, bool):
            raise InvalidEnrich(f"{what} must be true or false")
    elif field in ("tags", "open_questions"):
        _strs(v, spec["maxItems"], spec["items"]["maxLength"], what)
    elif field == "place":
        if not isinstance(v, dict) or set(v) - {"name", "city", "state", "country"}:
            raise InvalidEnrich(f"{what} must be an object with only name, city, state, country")
        for k, part in v.items():
            if part is not None:
                _str(part, 200, f"{what}.{k}")
        if not any(isinstance(p, str) and p for p in v.values()):
            raise InvalidEnrich(f"{what} needs at least one non-null part")
    elif field in ("date_earliest", "date_latest"):
        if not isinstance(v, str) or not DATE_RE.fullmatch(v):
            raise InvalidEnrich(f"{what} must be YYYY-MM-DD")
        try:
            date.fromisoformat(v)
        except ValueError:
            raise InvalidEnrich(f"{what} is not a real date")
    else:
        _str(v, spec["maxLength"], what)


def validate_fields(fields: dict, what: str) -> dict:
    """The contract's per-photo rules (same as the Worker). Returns fields without null values."""
    if not isinstance(fields, dict):
        raise InvalidEnrich(f"{what} must be an object")
    unknown = set(fields) - set(VALUES)
    if unknown:
        raise InvalidEnrich(f"{what}: unknown fields {sorted(unknown)}")
    out = {}
    for f, e in fields.items():
        w = f"{what}.{f}"
        if not isinstance(e, dict) or set(e) != {"value", "confidence", "evidence"}:
            raise InvalidEnrich(f"{w} must be an object with exactly value, confidence, evidence")
        c = e["confidence"]
        if isinstance(c, bool) or not isinstance(c, (int, float)) or not 0 <= c <= 1:
            raise InvalidEnrich(f"{w}.confidence must be a number from 0 to 1")
        _strs(e["evidence"], 5, 300, f"{w}.evidence")
        if e["value"] is None:
            continue
        _value(f, e["value"], f"{w}.value")
        out[f] = e
    lo, hi = out.get("date_earliest"), out.get("date_latest")
    if (lo is None) != (hi is None):
        raise InvalidEnrich(f"{what}: give both date_earliest and date_latest, or neither")
    if lo and lo["value"] > hi["value"]:
        raise InvalidEnrich(f"{what}: date_earliest is after date_latest")
    return out


def validate(out, refs: list[str]) -> dict[str, dict]:
    """Claude's answer -> {ref: fields without nulls}. Every ref exactly once."""
    if not isinstance(out, dict) or set(out) != {"photos"} or not isinstance(out["photos"], list):
        raise InvalidEnrich("answer must be an object with only a photos list")
    got = {}
    for i, p in enumerate(out["photos"]):
        if not isinstance(p, dict) or set(p) != {"ref", "fields"}:
            raise InvalidEnrich(f"photos[{i}] must have exactly ref and fields")
        ref = p["ref"]
        if not isinstance(ref, str) or ref not in refs:
            raise InvalidEnrich(f"photos[{i}].ref {ref!r} is not one of {refs}")
        if ref in got:
            raise InvalidEnrich(f"ref {ref} appears twice")
        got[ref] = validate_fields(p["fields"], ref)
    missing = [r for r in refs if r not in got]
    if missing:
        raise InvalidEnrich(f"missing photos {missing}")
    return got


def displayed_position(x: float, y: float, w: float, h: float, rotation: int) -> dict:
    """A face box in 0..1 of the stored image -> where its centre is in the photo as displayed
    (stored image turned `rotation` degrees clockwise), as thirds."""
    cx, cy = x + w / 2, y + h / 2
    dx, dy = {0: (cx, cy), 90: (1 - cy, cx), 180: (1 - cx, 1 - cy), 270: (cy, 1 - cx)}[rotation % 360]

    def third(v, names):
        return names[0] if v < 1 / 3 else names[1] if v < 2 / 3 else names[2]

    return {"across": third(dx, ("left", "middle", "right")), "down": third(dy, ("top", "middle", "bottom"))}


def _save(up, photo_id: str, rotation: int, path: Path) -> None:
    raw = up.get_bytes(f"/agent/photos/{photo_id}/web")
    with Image.open(io.BytesIO(raw)) as im:
        im = im.convert("RGB")
        if rotation:
            im = im.rotate(-rotation, expand=True)  # PIL turns counterclockwise; rotation is clockwise
        im.thumbnail((SIZE, SIZE))
        im.save(path, "JPEG", quality=85)


def build_input(ctx: dict, ids: list[str]) -> tuple[dict, dict[str, dict]]:
    """Context -> (stdin object for Claude, {ref: context photo}). Refs follow the payload order."""
    by_id = {p["id"]: p for p in ctx.get("photos", [])}
    missing = [i for i in ids if i not in by_id]
    if missing:
        raise ValueError(f"enrich context has no photos {missing}")
    refs, photos = {}, []
    for n, pid in enumerate(ids, 1):
        p, ref = by_id[pid], f"p{n}"
        refs[ref] = p
        rot = p.get("rotation") or 0
        photos.append({
            "ref": ref, "batch_id": p.get("batch_id"), "seq": p.get("seq"),
            "image": f"{ref}.jpg", "back_image": f"{ref}-back.jpg" if p.get("back") else None,
            "note": p.get("note"),
            **({"media": p["media"]} if p.get("media") not in (None, "print") else {}),
            "known": {f: {"value": k.get("value"), "source": k.get("source"), "locked": bool(k.get("locked"))}
                      for f, k in (p.get("known") or {}).items()},
            "named_faces": [{"name": f["name"], **displayed_position(f["x"], f["y"], f["w"], f["h"], rot)}
                            for f in p.get("named_faces") or []],
        })
    neighbours = [{k: v for k, v in nb.items() if k != "id"} for nb in ctx.get("neighbours", [])]
    return {"batches": ctx.get("batches", {}), "people": ctx.get("people", []),
            "records": ctx.get("records", {"places": [], "events": []}), "photos": photos,
            "neighbours": neighbours}, refs


def _drop_locked(fields: dict, known: dict) -> dict:
    """Defensive: never send a field the photo has locked. The two dates go together (the Worker
    requires both or neither), so a lock on either drops both."""
    locked = {f for f, k in (known or {}).items() if k.get("locked")}
    if locked & {"date_earliest", "date_latest"}:
        locked |= {"date_earliest", "date_latest"}
    return {f: e for f, e in fields.items() if f not in locked}


def enrich(payload: dict, up, data_dir: Path) -> dict:
    """Runs one enrich job. Raises InvalidEnrich (after one repair turn), UsageLimit or ClaudeError."""
    ids = list(payload["photo_ids"])
    ctx = up.get_json("/agent/enrich/context?ids=" + ",".join(ids))
    # the Worker leaves out photos the AI may not read (hidden or sensitive since the job was made): skip them
    given = {p["id"] for p in ctx.get("photos", [])}
    ids = [i for i in ids if i in given]
    if not ids:
        return {"model": MODEL, "photos": []}
    stdin_obj, refs = build_input(ctx, ids)
    root = Path(data_dir) / "enrich-tmp"
    root.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="enrich-", dir=root))
    try:
        for ref, p in refs.items():
            _save(up, p["id"], p.get("rotation") or 0, work / f"{ref}.jpg")
            if p.get("back"):
                _save(up, p["back"]["id"], p["back"].get("rotation") or 0, work / f"{ref}-back.jpg")
        system = PROMPT_FILE.read_text()
        stdin = ("Describe these photos. The image files are in the current folder.\n\n"
                 + json.dumps(stdin_obj, ensure_ascii=False, indent=1) + "\n")
        kw = dict(schema=SCHEMA, tools="Read", cwd=work, timeout=TIMEOUT_S)
        first = _call(stdin, system, **kw)
        try:
            got = validate(first, list(refs))
        except InvalidEnrich as e:
            log.warning("enrich answer invalid (%s); one repair turn", e)
            repair = (stdin + "\nYour previous answer was:\n" + json.dumps(first, ensure_ascii=False) +
                      f"\n\nIt was rejected: {e}\nReply again with a corrected JSON object.\n")
            got = validate(_call(repair, system, **kw), list(refs))
    finally:
        shutil.rmtree(work, ignore_errors=True)
    photos = []
    for ref, p in refs.items():
        fields = _drop_locked(got[ref], p.get("known"))
        if not p.get("back"):
            fields.pop("back_text", None)  # the contract allows it only when a back was given
        photos.append({"id": p["id"], "fields": fields})
    return {"model": MODEL, "photos": photos}
