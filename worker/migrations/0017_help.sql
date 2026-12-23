-- Lane I: help queues. #10 ask-the-family questions, #33 the help feed (skips and a gentle tally), #28 uses existing data.

-- A question a family member asks about a photo, to one member (ask_to = their email) or to everyone (NULL).
-- An answer is added to the photo's note ("Q: … A: …"), which the note reader turns into facts like any note.
CREATE TABLE questions (
  id          TEXT PRIMARY KEY,
  photo_id    TEXT NOT NULL,
  text        TEXT NOT NULL,
  asked_by    TEXT NOT NULL,
  ask_to      TEXT,
  status      TEXT NOT NULL CHECK (status IN ('open','answered')),
  answer      TEXT,
  answered_by TEXT,
  answered_at INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX questions_open ON questions (status, ask_to);
CREATE INDEX questions_photo ON questions (photo_id, created_at);

-- "Skip" in the help feed: the card stays away from this person until `until`.
CREATE TABLE feed_skips (
  email TEXT NOT NULL,
  key   TEXT NOT NULL,
  until INTEGER NOT NULL,
  PRIMARY KEY (email, key)
);

-- One row per answer given in the help feed, for "you helped date 12 photos today", streaks and the family total.
CREATE TABLE help_log (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  kind  TEXT NOT NULL CHECK (kind IN ('face','change','question','date','place')),
  n     INTEGER NOT NULL,
  at    INTEGER NOT NULL
);
CREATE INDEX help_log_email ON help_log (email, at);
CREATE INDEX help_log_at ON help_log (at);
