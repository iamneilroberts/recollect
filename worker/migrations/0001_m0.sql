-- M0: users and photos only. Later slices add columns by migration.
CREATE TABLE users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT NOT NULL UNIQUE,
  role       TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  created_at INTEGER NOT NULL
);

CREATE TABLE photos (
  id          TEXT PRIMARY KEY,
  sha256      TEXT NOT NULL UNIQUE,
  status      TEXT NOT NULL CHECK (status IN ('uploading', 'ready')),
  ext         TEXT NOT NULL,
  bytes       INTEGER NOT NULL,
  width       INTEGER NOT NULL,
  height      INTEGER NOT NULL,
  dpi         INTEGER,
  print_w_in  REAL,
  print_h_in  REAL,
  source_name TEXT,
  created_at  INTEGER NOT NULL,
  ready_at    INTEGER
);

CREATE INDEX photos_status_ready_at ON photos (status, ready_at);
