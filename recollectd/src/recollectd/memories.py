"""Themed galleries from metadata only (issue #31): text in, text out; Claude sees no images and no ids
(photos get short refs). One repair turn when the answer is invalid."""
import json
import logging
from pathlib import Path

from recollectd.enrich import _str
from recollectd.priors import _call

log = logging.getLogger("recollectd")

PROMPT_FILE = Path(__file__).resolve().parents[2] / "prompts" / "memories.md"
TIMEOUT_S = 600
MODEL = "sonnet"
MIN_PHOTOS = 8  # fewer photos in the context: no themes, no Claude call
MAX_THEMES = 8
SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["themes"],
    "properties": {"themes": {"type": "array", "maxItems": MAX_THEMES, "items": {
        "type": "object", "additionalProperties": False, "required": ["title", "intro", "photos"],
        "properties": {"title": {"type": "string", "maxLength": 80}, "intro": {"type": "string", "maxLength": 400},
                       "photos": {"type": "array", "minItems": 4, "maxItems": 60, "items": {"type": "string"}}}}}},
}


class InvalidMemories(ValueError):
    pass


def build_input(ctx: dict) -> tuple[dict, dict[str, str]]:
    """Context -> (stdin object, {ref: photo id}). Null and empty fields are dropped."""
    refs, photos = {}, []
    for n, p in enumerate(ctx.get("photos", []), 1):
        ref = f"m{n}"
        refs[ref] = p["id"]
        photos.append({"ref": ref, **{k: v for k, v in p.items() if k != "id" and v not in (None, "", [])}})
    return {"photos": photos, "people": ctx.get("people", []), "existing": ctx.get("existing", []),
            "dismissed": ctx.get("dismissed", [])}, refs


def validate(out, refs: dict[str, str]) -> list[dict]:
    """Claude's answer -> themes with photo ids. Duplicate titles are dropped."""
    if not isinstance(out, dict) or set(out) != {"themes"} or not isinstance(out["themes"], list):
        raise InvalidMemories("answer must be an object with only a themes list")
    if len(out["themes"]) > MAX_THEMES:
        raise InvalidMemories(f"at most {MAX_THEMES} themes")
    themes, seen = [], set()
    for i, t in enumerate(out["themes"]):
        if not isinstance(t, dict) or set(t) != {"title", "intro", "photos"}:
            raise InvalidMemories(f"themes[{i}] must have exactly title, intro, photos")
        try:
            _str(t["title"], 80, f"themes[{i}].title")
            _str(t["intro"], 400, f"themes[{i}].intro")
        except ValueError as e:
            raise InvalidMemories(str(e))
        if not t["title"].strip():
            raise InvalidMemories(f"themes[{i}].title is empty")
        ph = t["photos"]
        if not isinstance(ph, list) or not 4 <= len(ph) <= 60 or len(set(map(str, ph))) != len(ph):
            raise InvalidMemories(f"themes[{i}].photos must be 4 to 60 unique refs")
        bad = [r for r in ph if r not in refs]
        if bad:
            raise InvalidMemories(f"themes[{i}].photos has unknown refs {bad[:5]}")
        key = t["title"].strip().lower()
        if key in seen:
            continue
        seen.add(key)
        themes.append({"title": t["title"], "intro": t["intro"], "photo_ids": [refs[r] for r in ph]})
    return themes


def memories(up) -> dict:
    """Runs one memories job. Raises InvalidMemories (after one repair turn), UsageLimit or ClaudeError."""
    ctx = up.get_json("/agent/memories/context")
    if len(ctx.get("photos", [])) < MIN_PHOTOS:
        return {"themes": []}
    stdin_obj, refs = build_input(ctx)
    system = PROMPT_FILE.read_text()
    stdin = "Build the themed galleries.\n\n" + json.dumps(stdin_obj, ensure_ascii=False, separators=(",", ":")) + "\n"
    kw = dict(schema=SCHEMA, tools="", timeout=TIMEOUT_S)
    first = _call(stdin, system, **kw)
    try:
        themes = validate(first, refs)
    except InvalidMemories as e:
        log.warning("memories answer invalid (%s); one repair turn", e)
        repair = (stdin + "\nYour previous answer was:\n" + json.dumps(first, ensure_ascii=False) +
                  f"\n\nIt was rejected: {e}\nReply again with a corrected JSON object.\n")
        themes = validate(_call(repair, system, **kw), refs)
    return {"themes": themes}
