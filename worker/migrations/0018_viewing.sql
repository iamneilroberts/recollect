-- Lane J: viewing and sharing (#14 map, #30 smart galleries). Additive only.

-- #14: a place's position on the map, typed by a person (no geocoding service sees family addresses).
ALTER TABLE places ADD COLUMN lat REAL;
ALTER TABLE places ADD COLUMN lon REAL;

-- #30: a saved search. filters is the JSON the search takes: {"q","person","decade","starred","unnamed"}.
-- It is published through an ordinary share row (target_type 'album', target_id 'gallery:<id>').
CREATE TABLE galleries (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  filters    TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Someone viewing a published gallery asked for a photo to come out of it. 'pending' and 'kept' keep it out;
-- 'restored' (a member put it back) lets it show again.
CREATE TABLE gallery_takedowns (
  id           TEXT PRIMARY KEY,
  gallery_id   TEXT NOT NULL,
  photo_id     TEXT NOT NULL,
  share_id     TEXT,
  reason       TEXT,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','kept','restored')),
  requested_at INTEGER NOT NULL,
  decided_by   TEXT,
  decided_at   INTEGER
);
CREATE UNIQUE INDEX gallery_takedowns_open ON gallery_takedowns (gallery_id, photo_id) WHERE status != 'restored';

-- A correction suggested by someone viewing a published gallery, for members to review.
CREATE TABLE viewer_suggestions (
  id         TEXT PRIMARY KEY,
  gallery_id TEXT NOT NULL,
  photo_id   TEXT NOT NULL,
  share_id   TEXT,
  text       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  created_at INTEGER NOT NULL,
  done_by    TEXT,
  done_at    INTEGER
);
CREATE INDEX viewer_suggestions_gallery ON viewer_suggestions (gallery_id, status);
