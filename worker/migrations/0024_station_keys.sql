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

-- HEIC from the scan station: uploads.ext gains 'heic'. SQLite cannot change a CHECK in place, so the table is
-- rebuilt with every column (0013, plus source and quad from 0023), its rows and ids kept, and its indexes remade.
-- No other table, trigger or view refers to uploads.
CREATE TABLE uploads_new (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL,
  name        TEXT NOT NULL,
  ext         TEXT NOT NULL CHECK (ext IN ('jpg','png','tif','heic')),
  bytes       INTEGER NOT NULL,
  modified_at INTEGER,
  status      TEXT NOT NULL CHECK (status IN ('received','ingested','failed')),
  job_id      TEXT,
  photo_id    TEXT,
  duplicate   INTEGER NOT NULL DEFAULT 0,
  key_id      TEXT,
  created_by  TEXT NOT NULL,
  via         TEXT NOT NULL CHECK (via IN ('browser','key')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  source      TEXT,
  quad        TEXT
);
INSERT INTO uploads_new (id, batch_id, name, ext, bytes, modified_at, status, job_id, photo_id, duplicate, key_id, created_by, via, created_at, updated_at, source, quad)
  SELECT id, batch_id, name, ext, bytes, modified_at, status, job_id, photo_id, duplicate, key_id, created_by, via, created_at, updated_at, source, quad FROM uploads;
DROP TABLE uploads;
ALTER TABLE uploads_new RENAME TO uploads;
CREATE INDEX uploads_batch ON uploads (batch_id, created_at);
CREATE INDEX uploads_status ON uploads (status);
CREATE INDEX uploads_key ON uploads (key_id, created_at) WHERE key_id IS NOT NULL;
