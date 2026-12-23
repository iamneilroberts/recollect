"""Batch priors: schema, validation (same rules as the Worker) and the `claude -p` call."""
import json
import logging
import os
import re
import subprocess
from datetime import date, datetime, timezone
from pathlib import Path

log = logging.getLogger("recollectd")

PROMPT_FILE = Path(__file__).resolve().parents[2] / "prompts" / "parse_priors.md"
TIMEOUT_S = 300
MAX_PEOPLE = 30
MAX_STR = 200
DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")

_STR = {"type": "string", "maxLength": MAX_STR}
_NSTR = {"type": ["string", "null"], "maxLength": MAX_STR}
SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["people", "place", "date_earliest", "date_latest", "event", "evidence"],
    "properties": {
        "people": {"type": "array", "maxItems": MAX_PEOPLE, "items": {
            "type": "object", "additionalProperties": False, "required": ["name", "relation"],
            "properties": {"name": _STR, "relation": _NSTR}}},
        "place": {"anyOf": [{"type": "null"}, {
            "type": "object", "additionalProperties": False, "required": ["name"],
            "properties": {"name": _STR, "city": _NSTR, "state": _NSTR, "country": _NSTR}}]},
        "date_earliest": {"type": ["string", "null"], "pattern": r"^\d{4}-\d{2}-\d{2}$"},
        "date_latest": {"type": ["string", "null"], "pattern": r"^\d{4}-\d{2}-\d{2}$"},
        "event": _NSTR,
        "evidence": {"type": "object", "additionalProperties": False,
                     "properties": {k: _NSTR for k in ("people", "place", "dates", "event")}},
    },
}


class InvalidPriors(ValueError):
    pass


class ClaudeError(Exception):
    pass


class UsageLimit(ClaudeError):
    def __init__(self, resets_at_ms: int | None = None):
        super().__init__("claude usage limit")
        self.resets_at_ms = resets_at_ms


def _str(v, what, nullable=False):
    if v is None and nullable:
        return
    if not isinstance(v, str) or len(v) > MAX_STR:
        raise InvalidPriors(f"{what} must be a string of at most {MAX_STR} chars")


def _date(v, what):
    if v is None:
        return None
    if not isinstance(v, str) or not DATE_RE.fullmatch(v):
        raise InvalidPriors(f"{what} must be YYYY-MM-DD")
    try:
        return date.fromisoformat(v)
    except ValueError:
        raise InvalidPriors(f"{what} is not a real date")


def _keys(o, allowed, what, required=()):
    if not isinstance(o, dict):
        raise InvalidPriors(f"{what} must be an object")
    extra = set(o) - set(allowed)
    if extra:
        raise InvalidPriors(f"{what}: unknown keys {sorted(extra)}")
    missing = [k for k in required if k not in o]
    if missing:
        raise InvalidPriors(f"{what}: missing keys {missing}")


def validate(p) -> dict:
    """Returns p if valid; raises InvalidPriors."""
    _keys(p, SCHEMA["properties"], "priors", SCHEMA["required"])
    if not isinstance(p["people"], list) or len(p["people"]) > MAX_PEOPLE:
        raise InvalidPriors(f"people must be a list of at most {MAX_PEOPLE}")
    for i, q in enumerate(p["people"]):
        _keys(q, ("name", "relation"), f"people[{i}]", ("name",))
        _str(q["name"], f"people[{i}].name")
        _str(q.get("relation"), f"people[{i}].relation", True)
    if p["place"] is not None:
        _keys(p["place"], ("name", "city", "state", "country"), "place", ("name",))
        _str(p["place"]["name"], "place.name")
        for k in ("city", "state", "country"):
            _str(p["place"].get(k), f"place.{k}", True)
    lo, hi = _date(p["date_earliest"], "date_earliest"), _date(p["date_latest"], "date_latest")
    if lo and hi and lo > hi:
        raise InvalidPriors("date_earliest is after date_latest")
    _str(p["event"], "event", True)
    _keys(p["evidence"], ("people", "place", "dates", "event"), "evidence")
    for k, v in p["evidence"].items():
        _str(v, f"evidence.{k}", True)
    return p


def _claude_cmd(system: str, schema: dict = SCHEMA, tools: str = "") -> list[str]:
    return [os.environ.get("RECOLLECT_CLAUDE_BIN", "claude"), "-p", "--model", "sonnet", "--tools", tools,
            "--output-format", "json", "--json-schema", json.dumps(schema), "--no-session-persistence",
            "--setting-sources", "", "--strict-mcp-config", "--permission-mode", "dontAsk",
            "--system-prompt", system]


def _parse_reset(text: str) -> int | None:
    m = re.search(r"\b(\d{10,13})\b", text) or None
    if m:
        n = int(m.group(1))
        return n if n > 10**11 else n * 1000
    m = re.search(r"\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d\d:?\d\d)", text)
    if m:
        try:
            return int(datetime.fromisoformat(m.group(0).replace("Z", "+00:00")).astimezone(timezone.utc).timestamp() * 1000)
        except ValueError:
            pass
    return None


LIMIT_RE = re.compile(r"usage limit|hit your limit|limit reached|rate.?limit|out of (extra )?usage", re.I)


def _call(stdin: str, system: str, schema: dict = SCHEMA, tools: str = "", cwd=None,
          timeout: int = TIMEOUT_S) -> object:
    """One claude -p call; returns the structured output (or parsed result text)."""
    try:
        cp = subprocess.run(_claude_cmd(system, schema, tools), input=stdin, capture_output=True, text=True,
                            timeout=timeout, env=_env(), cwd=cwd)
    except subprocess.TimeoutExpired:
        raise ClaudeError(f"claude timed out after {timeout}s")
    try:
        out = json.loads(cp.stdout)
    except ValueError:
        out = None
    blob = (cp.stdout or "") + (cp.stderr or "")
    if isinstance(out, dict) and (out.get("is_error") or cp.returncode):
        text = str(out.get("result", "")) + str(out.get("api_error_status", ""))
        if LIMIT_RE.search(text):
            raise UsageLimit(_parse_reset(text))
        raise ClaudeError(f"claude failed: {text[:300]}")
    if cp.returncode or not isinstance(out, dict):
        if LIMIT_RE.search(blob):
            raise UsageLimit(_parse_reset(blob))
        raise ClaudeError(f"claude exit {cp.returncode}: {blob[:300]}")
    if out.get("structured_output") is not None:
        return out["structured_output"]
    try:
        return json.loads(out.get("result", ""))
    except ValueError:
        return out.get("result")


def _env() -> dict:
    """The Claude process gets only what it needs to run; none of our credentials."""
    keep = ("PATH", "HOME", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
            "USER", "TMPDIR", "SHELL", "TERM")
    return {k: v for k, v in os.environ.items() if k in keep or k.startswith("CLAUDE_") or k.startswith("ANTHROPIC_")}


def parse_priors(context: str, creator: str) -> dict:
    """Validated priors for a batch context. One repair turn if the first output is invalid.
    Raises InvalidPriors (after the repair), UsageLimit or ClaudeError."""
    system = PROMPT_FILE.read_text()
    stdin = f"Creator: {creator}\n\nContext:\n{context}\n"
    first = _call(stdin, system)
    try:
        return validate(first)
    except InvalidPriors as e:
        log.warning("priors invalid (%s); one repair turn", e)
        err = str(e)
    repair = (stdin + "\nYour previous answer was:\n" + json.dumps(first) +
              f"\n\nIt was rejected: {err}\nReply again with a corrected JSON object.\n")
    return validate(_call(repair, system))
