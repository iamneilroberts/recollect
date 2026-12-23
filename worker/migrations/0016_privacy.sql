-- Lane G: hide-in-vault (#17), sensitive flag (#20), email notifications (#18).

-- Hidden: invisible in every list, search, album, count and share for everyone; only the one who hid it and admins
-- can open it (from the Hidden photos page). Blocked from every egress path. NULL = not hidden.
ALTER TABLE photos ADD COLUMN hidden_by TEXT;
ALTER TABLE photos ADD COLUMN hidden_at INTEGER;
-- Sensitive: still listed (blurred until tapped), but blocked from every egress path until an admin clears it.
ALTER TABLE photos ADD COLUMN sensitive_by TEXT;
ALTER TABLE photos ADD COLUMN sensitive_at INTEGER;

-- Email choices per user and kind ('share_request', 'question', 'new_photo_of_me'); a missing row is the default.
CREATE TABLE notify_prefs (
  email   TEXT NOT NULL,
  kind    TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  PRIMARY KEY (email, kind)
);

-- The outbox: one row per email built for a user. sent_at NULL = waiting for the sender.
CREATE TABLE notify_outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  items      INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at    INTEGER,
  sent_via   TEXT,
  error      TEXT
);
CREATE INDEX notify_outbox_waiting ON notify_outbox (sent_at, id);
