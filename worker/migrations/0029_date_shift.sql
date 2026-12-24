-- #1 item 4 batch date shift: "all of these are N years later / earlier", applied at once and undoable once. items:
-- JSON [{photo_id, new: [assertion ids it wrote], old: [[assertion id, status, pending], ...] it replaced}], so undo
-- withdraws exactly its own rows and puts back the ones they replaced.
CREATE TABLE date_shifts (
  id         TEXT PRIMARY KEY,
  by_email   TEXT NOT NULL,
  years      INTEGER NOT NULL,
  items      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  undone_at  INTEGER,
  undone_by  TEXT
);
