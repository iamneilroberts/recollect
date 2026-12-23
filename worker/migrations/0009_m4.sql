-- M4 albums and sharing with egress control (docs/summaries/m4-plan.md "Build contract").
-- people: NULL egress_pref is the default ('ask' when a users row links to the person, else 'allow');
-- NULL steward_email means any admin decides for them.
ALTER TABLE people ADD COLUMN egress_pref TEXT CHECK (egress_pref IN ('allow','ask','never'));
ALTER TABLE people ADD COLUMN steward_email TEXT;
-- one account per person: the linked account decides for that person
CREATE UNIQUE INDEX users_one_per_person ON users (person_id) WHERE person_id IS NOT NULL;

-- manual albums only; a batch album is virtual (id 'batch:<batch_id>') and follows its batch's photos
CREATE TABLE albums (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE album_photos (
  album_id TEXT NOT NULL REFERENCES albums(id),
  photo_id TEXT NOT NULL REFERENCES photos(id),
  position INTEGER NOT NULL,
  added_by TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (album_id, photo_id)
);
CREATE INDEX album_photos_order ON album_photos (album_id, position);

-- token_hash is the SHA-256 (hex) of the link token; the token itself is never stored
CREATE TABLE shares (
  id             TEXT PRIMARY KEY,
  token_hash     TEXT NOT NULL UNIQUE,
  target_type    TEXT NOT NULL CHECK (target_type IN ('album','photo')),
  target_id      TEXT NOT NULL,
  allow_download INTEGER NOT NULL DEFAULT 0,
  expires_at     INTEGER NOT NULL,
  revoked_at     INTEGER,
  created_by     TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  last_viewed_at INTEGER,
  view_count     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX shares_target ON shares (target_type, target_id);
CREATE INDEX shares_creator ON shares (created_by, created_at);

CREATE TABLE egress_overrides (
  photo_id   TEXT NOT NULL,
  person_id  TEXT NOT NULL,
  decision   TEXT NOT NULL CHECK (decision IN ('allow','deny')),
  decided_by TEXT NOT NULL,
  decided_at INTEGER NOT NULL,
  PRIMARY KEY (photo_id, person_id)
);

CREATE TABLE egress_requests (
  id           TEXT PRIMARY KEY,
  photo_id     TEXT NOT NULL,
  person_id    TEXT NOT NULL,
  share_id     TEXT,
  purpose      TEXT NOT NULL CHECK (purpose IN ('share','download')),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied')),
  requested_by TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  decided_by   TEXT,
  decided_at   INTEGER
);
-- at most one pending request per photo and person
CREATE UNIQUE INDEX egress_requests_one_pending ON egress_requests (photo_id, person_id) WHERE status = 'pending';
CREATE INDEX egress_requests_status ON egress_requests (status, person_id);

CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  detail      TEXT
);
CREATE INDEX audit_log_target ON audit_log (target_type, target_id);

-- public share rate limit: requests per (hash of token hash + client IP) per minute; old minutes are pruned
CREATE TABLE share_hits (
  key    TEXT NOT NULL,
  minute INTEGER NOT NULL,
  count  INTEGER NOT NULL,
  PRIMARY KEY (key, minute)
);
CREATE INDEX share_hits_minute ON share_hits (minute);
