-- @mentions (comments.ts): who a comment mentions, one row per member, written with the comment. The comment's text
-- keeps a token, @[Kat](u:12), for where the name goes; this table is what activity reads to decide who is told, so only
-- members the server checked (at most 10 per comment) are ever reached. Deleting the comment deletes these rows.
CREATE TABLE comment_mentions (
  comment_id TEXT NOT NULL,
  user_id    INTEGER NOT NULL,
  PRIMARY KEY (comment_id, user_id)
);
CREATE INDEX comment_mentions_user ON comment_mentions (user_id);
