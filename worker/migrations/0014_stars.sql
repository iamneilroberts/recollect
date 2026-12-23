-- #37: a per-user favourite star on photos. One row per (user, photo); unstarring deletes the row.
CREATE TABLE IF NOT EXISTS stars (
  email      TEXT NOT NULL,
  photo_id   TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (email, photo_id)
);
CREATE INDEX IF NOT EXISTS stars_photo ON stars (photo_id);
