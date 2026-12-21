"""Job runner: polls the Worker for parse_priors jobs, runs them with claude -p, posts the result."""
import logging
import threading
import time

import httpx

from recollectd.config import Config
from recollectd.priors import UsageLimit, parse_priors
from recollectd.uploader import UploadError, Uploader

log = logging.getLogger("recollectd")
KINDS = ["parse_priors"]
DEFAULT_USAGE_PAUSE_S = 900.0


class JobRunner:
    def __init__(self, cfg: Config, up: Uploader | None = None, poll_s: float = 10.0,
                 heartbeat_s: float = 60.0, handler=parse_priors, clock=time.time):
        self.cfg, self.poll_s, self.heartbeat_s = cfg, poll_s, heartbeat_s
        self.up = up or Uploader(cfg)
        self.handler = handler
        self.clock = clock
        self.paused_until = 0.0
        self.stop = threading.Event()

    def _post(self, path: str, body: dict) -> dict:
        return self.up._req("POST", path, json=body).json()

    def start(self) -> threading.Thread:
        t = threading.Thread(target=self.run, name="jobs", daemon=True)
        t.start()
        return t

    def run(self) -> None:
        while not self.stop.is_set():
            try:
                worked = self.poll_once()
            except Exception:
                log.exception("job poll failed")
                worked = False
            if not worked:
                self.stop.wait(self.poll_s)

    def poll_once(self) -> bool:
        """Claim and run at most one job. True if a job was run."""
        if self.clock() < self.paused_until:
            return False
        try:
            job = self._post("/agent/jobs/next", {"kinds": KINDS}).get("job")
        except (httpx.HTTPError, UploadError) as e:
            log.warning("jobs/next failed: %s", e)
            return False
        if not job:
            return False
        self.run_job(job)
        return True

    def run_job(self, job: dict) -> None:
        jid, tok = job["id"], job["claim_token"]
        done = threading.Event()

        def beat():
            while not done.wait(self.heartbeat_s):
                try:
                    self._post(f"/agent/jobs/{jid}/heartbeat", {"claim_token": tok})
                except Exception as e:
                    log.warning("heartbeat %s failed: %s", jid, e)

        hb = threading.Thread(target=beat, daemon=True)
        hb.start()
        try:
            p = job.get("payload") or {}
            result = self.handler(p.get("context", ""), p.get("creator", ""))
            outcome = ("result", {"claim_token": tok, "result": result})
        except UsageLimit as e:
            pause = e.resets_at_ms / 1000 if e.resets_at_ms and e.resets_at_ms / 1000 > self.clock() \
                else self.clock() + DEFAULT_USAGE_PAUSE_S
            self.paused_until = pause
            log.warning("claude usage limit; no claims until %s", time.strftime("%H:%M:%S", time.localtime(pause)))
            outcome = ("fail", {"claim_token": tok, "error": "usage limit", "retry": True})
        except Exception as e:
            log.error("job %s failed: %s", jid, e)
            outcome = ("fail", {"claim_token": tok, "error": str(e)[:500], "retry": True})
        finally:
            done.set()
        try:
            self._post(f"/agent/jobs/{jid}/{outcome[0]}", outcome[1])
        except Exception as e:
            log.error("posting %s for job %s failed: %s", outcome[0], jid, e)
