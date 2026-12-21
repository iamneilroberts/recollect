-- M2: people, faces, face rejections, per-photo face counts, and a faces job for every ready photo.
CREATE TABLE people (
  id TEXT PRIMARY KEY,               -- ULID
  display_name TEXT NOT NULL,        -- 1..100 chars
  full_name TEXT,                    -- <= 200
  nicknames TEXT,                    -- JSON array of strings, <= 10 x 100
  relation_to_me TEXT,               -- free text, <= 100: "wife", "son", "sister", "Kat's mother"
  birth_year INTEGER, death_year INTEGER,   -- 1800..2100 or NULL
  notes TEXT,                        -- <= 2000
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
ALTER TABLE users ADD COLUMN person_id TEXT REFERENCES people(id);

CREATE TABLE faces (
  id TEXT PRIMARY KEY,               -- ULID made by the homelab (it keys the embedding)
  photo_id TEXT NOT NULL REFERENCES photos(id),
  x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,  -- 0..1 of the STORED image (before CSS rotation)
  det_score REAL NOT NULL,
  age_estimate REAL,                 -- stored, not shown (unreliable for children)
  status TEXT NOT NULL CHECK (status IN ('unknown','suggested','confirmed','ignored')),
  person_id TEXT REFERENCES people(id),  -- suggested or confirmed person; NULL for unknown/ignored
  match_score REAL,
  match_basis TEXT,                  -- JSON {sample_face_id, sample_year, age_then, similarity} for suggestions
  confirmed_by TEXT, confirmed_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK ((status IN ('suggested','confirmed')) = (person_id IS NOT NULL))
);
CREATE INDEX faces_photo ON faces (photo_id);
CREATE INDEX faces_person ON faces (person_id, status);
CREATE INDEX faces_status ON faces (status);

CREATE TABLE face_rejections (face_id TEXT NOT NULL, person_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (face_id, person_id));   -- "not this person": never suggested again for this face

ALTER TABLE photos ADD COLUMN faces_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE photos ADD COLUMN identified_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE photos ADD COLUMN unidentified_count INTEGER NOT NULL DEFAULT 0;  -- unknown + suggested
ALTER TABLE photos ADD COLUMN ignored_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE photos ADD COLUMN faces_at INTEGER;   -- NULL = detection not run yet
CREATE INDEX photos_unidentified ON photos (unidentified_count);

-- queue detection for every photo already in the vault
INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
SELECT 'faces-' || id, 'faces', 'queued', json_object('photo_id', id), CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000
FROM photos WHERE status = 'ready';
