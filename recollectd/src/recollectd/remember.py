"""M5 "I remembered something": read a note on a batch, person, place or event into proposed record changes with
`claude -p` (text only, no tools, no images). Validated with the Worker's rules (worker/src/remember.ts), and more
strictly: every id must be one the context lists, or "new:N" for a record proposed earlier in the same answer.
Nothing here identifies anyone from a face; the note's words are the only evidence."""
import json
import logging
import re
from datetime import date
from pathlib import Path

from recollectd.priors import DATE_RE, _call

log = logging.getLogger("recollectd")

PROMPT_FILE = Path(__file__).resolve().parents[2] / "prompts" / "parse_note.md"
MAX_PROPOSALS = 30
ID_RE = re.compile(r"[0-9A-Z]{26}")
NEW_RE = re.compile(r"new:(\d{1,2})")


class InvalidNote(ValueError):
    pass


def _len(s: str) -> int:
    return len(s.encode("utf-16-le", "surrogatepass")) // 2  # as the Worker's JS .length counts


def _text(n, required=False):
    def rule(v, what):
        if v is None and not required:
            return
        if not isinstance(v, str) or _len(v) > n or (required and not v.strip()):
            raise InvalidNote(f"{what} must be a {'non-empty ' if required else ''}string of at most {n} chars")
    return rule


def _strs(n_items, n):
    def rule(v, what):
        if v is None:
            return
        if not isinstance(v, list) or len(v) > n_items or not all(isinstance(s, str) and _len(s) <= n for s in v):
            raise InvalidNote(f"{what} must be a list of at most {n_items} strings of at most {n} chars")
    return rule


def _date(v, what):
    if v is None:
        return
    if not isinstance(v, str) or not DATE_RE.fullmatch(v):
        raise InvalidNote(f"{what} must be YYYY-MM-DD")
    try:
        date.fromisoformat(v)
    except ValueError:
        raise InvalidNote(f"{what} is not a real date")


def _year(v, what):
    if v is not None and (isinstance(v, bool) or not isinstance(v, int) or not 1800 <= v <= 2100):
        raise InvalidNote(f"{what} must be a year from 1800 to 2100")


def _ref(kind):  # kind: "place" or "event"; checked against the context in validate()
    def rule(v, what):
        if v is not None and not (isinstance(v, str) and (ID_RE.fullmatch(v) or NEW_RE.fullmatch(v))):
            raise InvalidNote(f"{what} must be a {kind} id or new:N")
    rule.ref = kind
    return rule


PLACE = {"name": _text(200), "aliases": _strs(20, 200), "address": _text(300), "city": _text(200),
         "state": _text(200), "country": _text(200), "notes": _text(2000)}
EVENT = {"name": _text(200), "aliases": _strs(20, 200), "date_earliest": _date, "date_latest": _date,
         "place_id": _ref("place"), "notes": _text(2000)}
PERSON = {"full_name": _text(200), "relation_to_me": _text(100), "birth_year": _year, "death_year": _year,
          "nicknames": _strs(10, 100)}
BATCH = {"date_earliest": _date, "date_latest": _date, "place": _ref("place")}
UPDATE = {"place": PLACE, "event": EVENT, "person": PERSON, "batch": BATCH}
NEW = {
    "new_person": {"display_name": _text(100, required=True), **PERSON},
    "new_place": PLACE,
    "new_event": {"name": _text(200, required=True), "date_earliest": _date, "date_latest": _date,
                  "place_id": _ref("place"), "notes": _text(2000)},
}

_S = lambda n: {"type": ["string", "null"], "maxLength": n}  # noqa: E731
_EV = _S(300)
_VALUE = {"anyOf": [{"type": "string", "maxLength": 2000}, {"type": "integer"},
                    {"type": "array", "maxItems": 20, "items": {"type": "string", "maxLength": 200}}, {"type": "null"}]}


def _kind(name, props, required):
    return {"type": "object", "additionalProperties": False, "required": ["kind", *required, "evidence"],
            "properties": {"kind": {"enum": [name]}, **props, "evidence": _EV}}


_LIST = lambda n, m: {"type": ["array", "null"], "maxItems": n, "items": {"type": "string", "maxLength": m}}  # noqa: E731
_DATE = {"type": ["string", "null"], "pattern": r"^\d{4}-\d{2}-\d{2}$"}
_YEAR = {"type": ["integer", "null"], "minimum": 1800, "maximum": 2100}
SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["proposals"],
    "properties": {"proposals": {"type": "array", "maxItems": MAX_PROPOSALS, "items": {"anyOf": [
        _kind("update", {"target_type": {"enum": list(UPDATE)}, "target_id": {"type": "string"},
                         "field": {"type": "string"}, "value": _VALUE}, ["target_type", "target_id", "field", "value"]),
        _kind("new_person", {"display_name": {"type": "string", "maxLength": 100}, "full_name": _S(200),
                             "relation_to_me": _S(100), "birth_year": _YEAR, "death_year": _YEAR,
                             "nicknames": _LIST(10, 100)}, ["display_name"]),
        _kind("new_place", {"name": _S(200), "aliases": _LIST(20, 200), "address": _S(300), "city": _S(200),
                            "state": _S(200), "country": _S(200), "notes": _S(2000)}, ["name"]),
        _kind("new_event", {"name": {"type": "string", "maxLength": 200}, "date_earliest": _DATE,
                            "date_latest": _DATE, "place_id": {"type": ["string", "null"]}, "notes": _S(2000)}, ["name"]),
        _kind("link", {"event_id": {"type": "string"}, "place_id": {"type": "string"}}, ["event_id", "place_id"]),
    ]}}},
}


def _known(ctx: dict) -> dict[str, set]:
    """The ids the context names, per record type."""
    ids = {"person": {p["id"] for p in ctx.get("people", [])}, "place": {p["id"] for p in ctx.get("places", [])},
           "event": {e["id"] for e in ctx.get("events", [])}, "batch": set()}
    note, target = ctx.get("note") or {}, ctx.get("target") or {}
    if note.get("target_type") in ids and target.get("id"):
        ids[note["target_type"]].add(target["id"])
    return ids


def _check_ref(v, kind, i, out, known, what):
    if v is None:
        return
    m = NEW_RE.fullmatch(v)
    if m:
        n = int(m[1])
        if n >= i or out[n]["kind"] != f"new_{kind}":
            raise InvalidNote(f"{what}: {v} must name an earlier new_{kind} proposal")
    elif v not in known[kind]:
        raise InvalidNote(f"{what}: {v} is not a known {kind} id")


def validate(out, ctx: dict) -> list[dict]:
    """Claude's answer -> the proposals list. Raises InvalidNote."""
    if not isinstance(out, dict) or set(out) != {"proposals"} or not isinstance(out["proposals"], list):
        raise InvalidNote("answer must be an object with only a proposals list")
    props = out["proposals"]
    if len(props) > MAX_PROPOSALS:
        raise InvalidNote(f"at most {MAX_PROPOSALS} proposals")
    known = _known(ctx)
    for i, p in enumerate(props):
        what = f"proposals[{i}]"
        if not isinstance(p, dict) or not isinstance(p.get("kind"), str):
            raise InvalidNote(f"{what} must be an object with a kind")
        kind = p["kind"]
        _text(300)(p.get("evidence"), f"{what}.evidence")
        rest = {k: v for k, v in p.items() if k not in ("kind", "evidence")}
        if kind == "update":
            if set(rest) != {"target_type", "target_id", "field", "value"}:
                raise InvalidNote(f"{what}: an update has exactly target_type, target_id, field, value")
            rules = UPDATE.get(rest["target_type"])
            if rules is None or rest["field"] not in rules:
                raise InvalidNote(f"{what}: cannot update {rest['target_type']}.{rest['field']}")
            if rest["target_id"] not in known[rest["target_type"]]:
                raise InvalidNote(f"{what}: {rest['target_id']} is not a known {rest['target_type']} id")
            rule = rules[rest["field"]]
            rule(rest["value"], f"{what}.value")
            if rest["field"] == "name" and not (isinstance(rest["value"], str) and rest["value"].strip()):
                raise InvalidNote(f"{what}: a name cannot be cleared")
            if getattr(rule, "ref", None):
                _check_ref(rest["value"], rule.ref, i, props, known, what)
        elif kind in NEW:
            rules = NEW[kind]
            extra = set(rest) - set(rules)
            if extra:
                raise InvalidNote(f"{what}: unknown keys {sorted(extra)}")
            for k, rule in rules.items():
                rule(rest.get(k), f"{what}.{k}")
            if kind == "new_place" and not (rest.get("name") or rest.get("city")):
                raise InvalidNote(f"{what}: a place needs a name or a city")
            if kind == "new_event":
                _check_ref(rest.get("place_id"), "place", i, props, known, what)
            lo, hi = (rest.get("date_earliest"), rest.get("date_latest")) if kind == "new_event" else (None, None)
            if lo and hi and lo > hi:
                raise InvalidNote(f"{what}: date_earliest is after date_latest")
            b, d = rest.get("birth_year"), rest.get("death_year")
            if isinstance(b, int) and isinstance(d, int) and d < b:
                raise InvalidNote(f"{what}: death_year is before birth_year")
        elif kind == "link":
            if set(rest) != {"event_id", "place_id"}:
                raise InvalidNote(f"{what}: a link has exactly event_id and place_id")
            for k, ref in (("event_id", "event"), ("place_id", "place")):
                _ref(ref)(rest[k], f"{what}.{k}")
                _check_ref(rest[k], ref, i, props, known, what)
        else:
            raise InvalidNote(f"{what}: unknown kind {kind!r}")
    return props


def parse_note(payload: dict, up) -> dict:
    """Runs one parse_note job. Raises InvalidNote (after one repair turn), UsageLimit or ClaudeError."""
    ctx = up.get_json(f"/agent/notes/{payload['note_id']}/context")
    system = PROMPT_FILE.read_text()
    stdin = "Read this note into proposed changes.\n\n" + json.dumps(ctx, ensure_ascii=False, indent=1) + "\n"
    first = _call(stdin, system, schema=SCHEMA)
    try:
        return {"proposals": validate(first, ctx)}
    except InvalidNote as e:
        log.warning("parse_note answer invalid (%s); one repair turn", e)
        repair = (stdin + "\nYour previous answer was:\n" + json.dumps(first, ensure_ascii=False) +
                  f"\n\nIt was rejected: {e}\nReply again with a corrected JSON object.\n")
        return {"proposals": validate(_call(repair, system, schema=SCHEMA), ctx)}
