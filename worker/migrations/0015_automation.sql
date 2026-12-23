-- Automation lane: overnight backfill (#39), look-alike scenes (#12), memories (#31). Additive only.

-- #39 one row per night (id = the UTC date the night's window started)
CREATE TABLE backfill_runs (
  id         TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL
);
-- the photos a night queued for a re-check; checked_at is set when their result is applied
CREATE TABLE backfill_photos (
  run_id     TEXT NOT NULL,
  photo_id   TEXT NOT NULL,
  queued_at  INTEGER NOT NULL,
  checked_at INTEGER,
  PRIMARY KEY (run_id, photo_id)
);
CREATE INDEX backfill_photos_photo ON backfill_photos (photo_id, checked_at);
-- a value the night applied on its own: what showed before (old_value, JSON), the new value and its assertion,
-- and the AI assertions it replaced (old_ids, JSON list), so an undo can put them back
CREATE TABLE auto_fixes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL,
  photo_id    TEXT NOT NULL,
  field       TEXT NOT NULL,
  old_value   TEXT,
  new_value   TEXT NOT NULL,
  old_ids     TEXT NOT NULL DEFAULT '[]',
  new_id      INTEGER,
  confidence  REAL,
  evidence    TEXT,
  created_at  INTEGER NOT NULL,
  reverted_at INTEGER,
  reverted_by TEXT
);
CREATE INDEX auto_fixes_run ON auto_fixes (run_id);
CREATE INDEX auto_fixes_photo ON auto_fixes (photo_id);

-- #12 photo pairs from different batches the homelab found to show the same spot (a < b); replaced by each scenes job
CREATE TABLE scene_pairs (
  a     TEXT NOT NULL,
  b     TEXT NOT NULL,
  score REAL NOT NULL,
  PRIMARY KEY (a, b)
);
-- "No" on a suggestion: this photo should not take this field from that photo
CREATE TABLE scene_dismissed (
  photo_id   TEXT NOT NULL,
  from_id    TEXT NOT NULL,
  field      TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (photo_id, from_id, field)
);

-- #31 a memory is an album the homelab built (kind 'memory'): read-only, in the vault only
ALTER TABLE albums ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual' CHECK (kind IN ('manual','memory'));
ALTER TABLE albums ADD COLUMN intro TEXT;
-- titles of removed memories (lowercased), so they are not made again
CREATE TABLE memory_dismissed (
  title_key    TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  dismissed_by TEXT NOT NULL,
  dismissed_at INTEGER NOT NULL
);
