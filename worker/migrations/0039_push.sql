-- Phone push (Web Push) and per-kind email (#18 follow-up).

-- One row per subscribed device. The endpoint is the push service's address for that device; a device belongs to
-- whoever subscribed on it last. tz: the browser's IANA time zone, for quiet hours. Deleted when the push service
-- answers 404 or 410.
CREATE TABLE push_subs (
  endpoint     TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  p256dh       TEXT NOT NULL,
  auth         TEXT NOT NULL,
  tz           TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_push_at INTEGER
);
CREATE INDEX push_subs_email ON push_subs (email);

-- Per user (push.ts): what has been pushed, and how often.
CREATE TABLE push_state (
  email           TEXT PRIMARY KEY,
  through         INTEGER NOT NULL,           -- activity (not reactions) up to this activity.at has been pushed
  reacted_through INTEGER NOT NULL,           -- reactions up to here were in an evening roundup
  last_at         INTEGER,                    -- the last push (at most one an hour)
  day             TEXT,                       -- local day of day_count, e.g. 2026-12-26
  day_count       INTEGER NOT NULL DEFAULT 0, -- pushes that day (at most 3)
  roundup_day     TEXT                        -- local day the evening roundup was last looked at
);

-- A join-request email to an admin must not count as their daily digest.
ALTER TABLE notify_outbox ADD COLUMN kind TEXT NOT NULL DEFAULT 'digest';
CREATE INDEX notify_outbox_email ON notify_outbox (email, kind, created_at);

-- First run: one already-sent 'baseline' digest per user, as if mailed when this migration ran. Without it the first
-- digest would carry the last week of activity; with it, it comes the next day with only what is new.
INSERT INTO notify_outbox (email, subject, body, items, created_at, sent_at, sent_via, kind)
SELECT email, '(baseline)', '', 0, unixepoch() * 1000, unixepoch() * 1000, 'baseline', 'digest' FROM users;
