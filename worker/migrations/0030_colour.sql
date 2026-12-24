-- Search by main colour (issue #1). Stage 0 names up to 3 main colours of each photo's web copy, or says it is black and
-- white or sepia (recollectd/colour.py, after the scanner bed and borders are trimmed); /api/search filters by them.
-- One row per colour, share = its part of the coloured pixels (1 for bw and sepia). A photo with no rows has not been
-- looked at yet (scripts/backfill_colour.py) or had no colour to name (a blank sheet).
CREATE TABLE photo_colours (
  photo_id TEXT NOT NULL,
  name     TEXT NOT NULL CHECK (name IN ('red','orange','yellow','green','blue','purple','pink','brown','sepia','bw')),
  share    REAL NOT NULL,
  PRIMARY KEY (photo_id, name)
);
CREATE INDEX photo_colours_name ON photo_colours (name, photo_id);
