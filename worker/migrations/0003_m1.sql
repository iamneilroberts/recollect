-- M1: batches with context, assertions, jobs, per-photo batch/seq/rotation/back/discard/copies_v.
CREATE TABLE batches (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  context         TEXT NOT NULL DEFAULT '',
  physical_source TEXT,
  priors          TEXT,
  priors_status   TEXT NOT NULL DEFAULT 'none' CHECK (priors_status IN ('none','parsing','ready','edited','failed')),
  created_by      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

INSERT INTO batches (id, title, context, created_by, created_at, updated_at)
VALUES ('unsorted', 'Unsorted', '', 'system', 0, 0);

CREATE TABLE batch_activations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id   TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  stopped_at INTEGER
);
-- at most one open activation (the active batch)
CREATE UNIQUE INDEX batch_activations_one_open ON batch_activations ((1)) WHERE stopped_at IS NULL;
CREATE INDEX batch_activations_started ON batch_activations (started_at);

ALTER TABLE photos ADD COLUMN batch_id TEXT;
ALTER TABLE photos ADD COLUMN seq INTEGER;
ALTER TABLE photos ADD COLUMN scanned_at INTEGER;
ALTER TABLE photos ADD COLUMN back_of TEXT;
ALTER TABLE photos ADD COLUMN discarded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE photos ADD COLUMN rotation INTEGER NOT NULL DEFAULT 0 CHECK (rotation IN (0,90,180,270));
ALTER TABLE photos ADD COLUMN rotation_source TEXT;
ALTER TABLE photos ADD COLUMN copies_v INTEGER NOT NULL DEFAULT 1;

CREATE TABLE assertions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_type TEXT CHECK (subject_type IN ('photo','batch')),
  subject_id   TEXT,
  field        TEXT,
  value        TEXT,
  source       TEXT CHECK (source IN ('user','batch_context','rule','face_match','jev','claude')),
  confidence   REAL,
  evidence     TEXT,
  status       TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','rejected','superseded')),
  locked       INTEGER NOT NULL DEFAULT 0,
  inputs_hash  TEXT,
  created_by   TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX assertions_subject ON assertions (subject_type, subject_id, field, status);

CREATE TABLE jobs (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('queued','running','done','failed')),
  payload      TEXT NOT NULL,
  result       TEXT,
  error        TEXT,
  claim_token  TEXT,
  heartbeat_at INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX jobs_status ON jobs (status, created_at);

-- backfill: photos that existed before M1 go to 'unsorted', numbered by ready_at
UPDATE photos SET
  batch_id = 'unsorted',
  scanned_at = created_at,
  seq = (SELECT r.rn FROM (
           SELECT id, ROW_NUMBER() OVER (ORDER BY ready_at IS NULL, ready_at, created_at, id) AS rn FROM photos
         ) r WHERE r.id = photos.id);

CREATE UNIQUE INDEX photos_batch_seq ON photos (batch_id, seq);
CREATE INDEX photos_batch ON photos (batch_id, seq);
