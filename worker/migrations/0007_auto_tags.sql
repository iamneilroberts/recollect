-- Auto-tags (override 2026-12-22, issue #27): a suggestion strong enough for the user's chosen level becomes
-- status 'auto'. It is shown as a tag to review, never counted as named, never a matching sample.
-- SQLite cannot change a CHECK in place, so faces is rebuilt (nothing references faces by foreign key).
PRAGMA defer_foreign_keys = true;

CREATE TABLE faces_new (
  id TEXT PRIMARY KEY,
  photo_id TEXT NOT NULL REFERENCES photos(id),
  x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
  det_score REAL NOT NULL,
  age_estimate REAL,
  status TEXT NOT NULL CHECK (status IN ('unknown','suggested','auto','confirmed','ignored')),
  person_id TEXT REFERENCES people(id),
  match_score REAL,
  match_basis TEXT,
  confirmed_by TEXT, confirmed_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  manual INTEGER NOT NULL DEFAULT 0,
  CHECK ((status IN ('suggested','auto','confirmed')) = (person_id IS NOT NULL))
);
INSERT INTO faces_new (id, photo_id, x, y, w, h, det_score, age_estimate, status, person_id, match_score, match_basis,
                       confirmed_by, confirmed_at, created_at, updated_at, manual)
  SELECT id, photo_id, x, y, w, h, det_score, age_estimate, status, person_id, match_score, match_basis,
         confirmed_by, confirmed_at, created_at, updated_at, manual FROM faces;
DROP TABLE faces;
ALTER TABLE faces_new RENAME TO faces;
CREATE INDEX faces_photo ON faces (photo_id);
CREATE INDEX faces_person ON faces (person_id, status);
CREATE INDEX faces_status ON faces (status);

ALTER TABLE photos ADD COLUMN auto_count INTEGER NOT NULL DEFAULT 0;

-- app-wide settings; 'auto_tag_threshold' absent = auto-tagging off
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at INTEGER NOT NULL);
