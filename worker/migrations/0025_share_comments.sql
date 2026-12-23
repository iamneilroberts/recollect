-- Lane Q: comments by visitors on shared albums. Additive only.

-- A share's maker chooses whether visitors may comment. Off for links made before this; new links start on.
ALTER TABLE shares ADD COLUMN allow_comments INTEGER NOT NULL DEFAULT 0;

-- A comment a visitor left on a share page, on one photo (photo_id) or on the whole album (photo_id NULL).
-- name is what the visitor typed; it is not checked against anyone. status: 'stored' (not read by the AI: an album
-- comment, or a photo the AI may not read), 'parsing', 'parsed', 'failed'. parsed: the facts read, as JSON.
-- A removal is soft: removed_at/removed_by plus removal_id, which groups one removal so it can be undone together.
-- queued_at: when a parse was queued (for the daily caps). purged_at: the visitor's words were cleared, 30 days after removal.
CREATE TABLE share_comments (
  id         TEXT PRIMARY KEY,
  share_id   TEXT NOT NULL,
  photo_id   TEXT,
  name       TEXT NOT NULL,
  text       TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('stored','parsing','parsed','failed')),
  parsed     TEXT,
  created_at INTEGER NOT NULL,
  removed_at INTEGER,
  removed_by TEXT,
  removal_id TEXT,
  queued_at  INTEGER,
  purged_at  INTEGER
);
CREATE INDEX share_comments_share ON share_comments (share_id, created_at);
CREATE INDEX share_comments_photo ON share_comments (photo_id, created_at);
CREATE INDEX share_comments_removal ON share_comments (removal_id);
CREATE INDEX share_comments_queued ON share_comments (queued_at) WHERE queued_at IS NOT NULL;
CREATE INDEX share_comments_removed ON share_comments (removed_at) WHERE removed_at IS NOT NULL AND purged_at IS NULL;

-- Provenance: each proposed fact (assertion) read from a visitor's comment. withdrawn_from holds the assertion's
-- status, pending and locked before a removal withdrew it, and withdrawn_by that removal, so Undo can put it back.
CREATE TABLE share_comment_facts (
  assertion_id INTEGER PRIMARY KEY,
  comment_id   TEXT NOT NULL,
  withdrawn_by TEXT,
  withdrawn_from TEXT
);
CREATE INDEX share_comment_facts_comment ON share_comment_facts (comment_id);
