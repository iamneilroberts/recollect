-- In-app bug reports and ideas. The GitHub repo is public, so a report never goes there by itself: an admin reads it,
-- edits out names and private details, and files it as an issue (issue_url) or dismisses it. page: the app's hash
-- when the form was opened, for the admin only.
CREATE TABLE feedback (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('bug','idea')),
  body         TEXT NOT NULL,
  page         TEXT,
  author_email TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','filed','dismissed')),
  issue_url    TEXT,
  handled_by   TEXT,
  handled_at   INTEGER
);
CREATE INDEX feedback_status ON feedback (status, created_at);
