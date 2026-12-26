import json
import time

from recollectd.jobs import JobRunner
from recollectd.priors import UsageLimit
from test_priors import GOOD, wrap

JOB = {"id": "J1", "kind": "parse_priors", "claim_token": "tok1",
       "payload": {"batch_id": "b", "context": "me and my siblings", "context_hash": "h", "creator": "neil"}}


def posted(fake, suffix):
    return [json.loads(r[3]) for r in fake.requests if r[1].endswith(suffix)]


def test_claims_runs_and_posts_result_with_token(cfg, fake, fake_claude):
    fake_claude.set(wrap(GOOD))
    fake.jobs.append(JOB)
    r = JobRunner(cfg)
    assert r.poll_once() is True
    assert json.loads(fake.requests[0][3]) == {"kinds": ["parse_priors", "enrich", "faces", "match", "parse_note", "group", "ingest_upload", "scenes", "memories", "restore", "view_copy", "recopy", "edit"]}
    assert posted(fake, "/agent/jobs/J1/result") == [{"claim_token": "tok1", "result": GOOD}]
    assert r.poll_once() is False  # queue empty


def test_invalid_twice_fails_with_retry(cfg, fake, fake_claude):
    bad = dict(GOOD, date_earliest="1976-01-01")
    fake_claude.set(wrap(bad), wrap(bad))
    fake.jobs.append(JOB)
    JobRunner(cfg).poll_once()
    f = posted(fake, "/agent/jobs/J1/fail")
    assert len(f) == 1 and f[0]["claim_token"] == "tok1" and f[0]["retry"] is True
    assert not posted(fake, "/result")


def test_heartbeat_sent_for_slow_job(cfg, fake, fake_claude):
    fake_claude.set(wrap(GOOD), sleep=1)
    fake.jobs.append(JOB)
    JobRunner(cfg, heartbeat_s=0.2).poll_once()
    hb = posted(fake, "/agent/jobs/J1/heartbeat")
    assert len(hb) >= 2 and hb[0] == {"claim_token": "tok1"}
    assert posted(fake, "/result")


def test_usage_limit_fails_with_retry_and_pauses(cfg, fake):
    reset = int((time.time() + 3600) * 1000)

    def limited(context, creator):
        raise UsageLimit(reset)

    fake.jobs.append(JOB)
    r = JobRunner(cfg, handler=limited)
    r.poll_once()
    assert posted(fake, "/agent/jobs/J1/fail")[0]["retry"] is True
    assert abs(r.paused_until - reset / 1000) < 1
    assert r.poll_once() is False  # paused: only faces/match are claimed, and there are none
    assert json.loads(fake.requests[-1][3]) == {"kinds": ["faces", "match", "group", "ingest_upload", "scenes", "restore", "view_copy", "recopy", "edit"]}


def test_real_usage_limit_text_detected(fake_claude):
    import pytest
    from recollectd.priors import parse_priors
    fake_claude.set(json.dumps({"type": "result", "is_error": True, "result": "You've hit your limit"}))
    with pytest.raises(UsageLimit):
        parse_priors("c", "neil")
