-- Slice MR: scans uploaded from a member's own computer. The file waits in R2 at incoming/{id}.{ext}
-- until the homelab claims its 'ingest_upload' job and runs the normal pipeline on it.
-- status: received (stored, job queued or running), ingested (photo_id set, staging object deleted), failed.
-- Whether a received upload is waiting or being processed comes from its job (job_id).
CREATE TABLE uploads (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL,
  name        TEXT NOT NULL,
  ext         TEXT NOT NULL CHECK (ext IN ('jpg','png','tif')),
  bytes       INTEGER NOT NULL,
  modified_at INTEGER,
  status      TEXT NOT NULL CHECK (status IN ('received','ingested','failed')),
  job_id      TEXT,
  photo_id    TEXT,     -- set when this upload made the photo, then the photo it became
  duplicate   INTEGER NOT NULL DEFAULT 0,  -- the scan was already in the vault: no new photo was made
  key_id      TEXT,     -- the upload key used (via 'key'), for its daily cap
  created_by  TEXT NOT NULL,
  via         TEXT NOT NULL CHECK (via IN ('browser','key')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX uploads_batch ON uploads (batch_id, created_at);
CREATE INDEX uploads_status ON uploads (status);
CREATE INDEX uploads_key ON uploads (key_id, created_at) WHERE key_id IS NOT NULL;

-- Upload keys (issue 24) for the folder uploader. Each lets its holder upload into one batch, as the member
-- who made it, and nothing else. token_hash is the SHA-256 (hex) of the key; the key itself is never stored.
CREATE TABLE upload_keys (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  email        TEXT NOT NULL,
  batch_id     TEXT NOT NULL,
  label        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX upload_keys_email ON upload_keys (email);
