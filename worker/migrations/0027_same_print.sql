-- Same print scanned twice? (issue #1 step 5). Pairs are worked out on each request (/api/duplicates); only the hash,
-- the sharpness, the resolved link and the dismissed pairs are stored.

-- The web copy's difference hash turned 0, 90, 180 and 270 degrees (4 x 16 hex digits, recollectd/dhash.py); NULL = not
-- hashed yet (scripts/backfill_dhash.py) or a blank picture. Sharpness: variance of the Laplacian, higher is sharper.
ALTER TABLE photos ADD COLUMN dhash TEXT;
ALTER TABLE photos ADD COLUMN sharpness REAL;
-- Set on the scan a person hid with "Keep the sharper one": the scan kept. It is never paired again, even if unhidden.
ALTER TABLE photos ADD COLUMN duplicate_of TEXT;

-- Pairs a member answered "Keep both" or "Not the same photo", so they are not asked again. a < b (photo ids).
CREATE TABLE duplicate_dismissed (
  a          TEXT NOT NULL,
  b          TEXT NOT NULL,
  answer     TEXT NOT NULL CHECK (answer IN ('both','different')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (a, b)
);
