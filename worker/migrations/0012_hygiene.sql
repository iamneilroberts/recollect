-- #38 place and person hygiene: pairs a member marked "Not the same", so they are not suggested again.
-- a < b (record ids), so a pair has one row whichever way round it was shown.
CREATE TABLE hygiene_dismissed (
  kind       TEXT NOT NULL CHECK (kind IN ('place','person')),
  a          TEXT NOT NULL,
  b          TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, a, b)
);
