import os
from dataclasses import dataclass
from pathlib import Path

REQUIRED = (
    "RECOLLECT_URL",
    "CF_ACCESS_CLIENT_ID",
    "CF_ACCESS_CLIENT_SECRET",
    "AGENT_KEY",
    "RECOLLECT_INBOX",
    "RECOLLECT_WORK",
)


@dataclass(frozen=True)
class Config:
    url: str
    client_id: str
    client_secret: str
    agent_key: str
    inbox: Path
    work: Path
    data: Path = Path("/media/storage/recollect")
    suggest_t: float = 0.40
    group_t: float = 0.40  # unknown-face groups: least mean similarity to join two groups; defaults to SUGGEST_T
    import_dir: Path | None = None  # a folder the daemon keeps importing into import_batch (#32); files stay put
    import_batch: str | None = None

    @classmethod
    def from_env(cls, env=None) -> "Config":
        env = os.environ if env is None else env
        missing = [k for k in REQUIRED if not env.get(k)]
        if missing:
            raise SystemExit("recollectd: missing required env vars: " + ", ".join(missing))
        return cls(
            url=env["RECOLLECT_URL"].rstrip("/"),
            client_id=env["CF_ACCESS_CLIENT_ID"],
            client_secret=env["CF_ACCESS_CLIENT_SECRET"],
            agent_key=env["AGENT_KEY"],
            inbox=Path(env["RECOLLECT_INBOX"]).expanduser(),
            work=Path(env["RECOLLECT_WORK"]).expanduser(),
            data=Path(env.get("RECOLLECT_DATA") or "/media/storage/recollect").expanduser(),
            suggest_t=float(env.get("SUGGEST_T") or 0.40),
            group_t=float(env.get("GROUP_T") or env.get("SUGGEST_T") or 0.40),
            import_dir=Path(env["RECOLLECT_IMPORT_DIR"]).expanduser() if env.get("RECOLLECT_IMPORT_DIR") else None,
            import_batch=env.get("RECOLLECT_IMPORT_BATCH") or None,
        )
