-- Family goals (gamification, cooperative): a member sets a goal on a batch, e.g. "Name everyone in Grandma's album".
-- Progress is counted from live data each time it is shown (faces, dates, places); nothing is cached here. done_at is
-- set the first time a goal is seen complete, and stays set. The title is made from the kind and the batch's title.
CREATE TABLE goals (
  id         TEXT PRIMARY KEY,
  batch_id   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('faces','dates','places')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  done_at    INTEGER
);
-- one open goal of each kind per batch
CREATE UNIQUE INDEX goals_open ON goals (batch_id, kind) WHERE done_at IS NULL;
CREATE INDEX goals_done ON goals (done_at);
