-- The scroll feed (#/feed): which photos each person has scrolled past, so the feed does not show one again for a few
-- days. The app reports a card once it is on screen. Rows older than 30 days are pruned when the person reports more.
CREATE TABLE feed_seen (
  email    TEXT NOT NULL,
  photo_id TEXT NOT NULL,
  seen_at  INTEGER NOT NULL,
  PRIMARY KEY (email, photo_id)
);
CREATE INDEX feed_seen_at ON feed_seen (email, seen_at);
-- the feed counts the last two weeks' comments and reactions as activity on every page: read them by time, not in full
CREATE INDEX comments_at ON comments (created_at);
CREATE INDEX reactions_at ON reactions (created_at);
