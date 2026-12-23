-- Scan station keys (lane P): one key per member's scanning computer, for the Windows scan station app.
-- Unlike an upload key (0013), a station key is not tied to a batch: it uploads into the batch its member
-- has chosen to "scan into" (scan_targets), which they can change at any time from the batch page.
-- token_hash is the SHA-256 (hex) of the key; the key itself is never stored.
CREATE TABLE station_keys (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  email        TEXT NOT NULL,
  label        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX station_keys_email ON station_keys (email);

-- The one batch each member is scanning into right now. No row (or a batch that is gone) means none chosen.
CREATE TABLE scan_targets (
  email      TEXT PRIMARY KEY,
  batch_id   TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
