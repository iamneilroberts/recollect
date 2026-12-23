-- Lane K ingest: digital photos (#6), back pairing (#4), negatives, slides and documents (#5). Additive only.

-- What a batch holds; the homelab makes the copies to suit it (crop, scanner colour, negative inversion, slide mount)
ALTER TABLE batches ADD COLUMN media TEXT NOT NULL DEFAULT 'print'
  CHECK (media IN ('print','digital','negative','negative_bw','slide','document'));

-- What the homelab treated the file as (NULL = print, for photos made before 0019)
ALTER TABLE photos ADD COLUMN media TEXT;
-- A digital photo's camera details, read from its EXIF: the camera clock's local time (ISO), the camera, its GPS
ALTER TABLE photos ADD COLUMN taken_at TEXT;
ALTER TABLE photos ADD COLUMN camera TEXT;
ALTER TABLE photos ADD COLUMN gps_lat REAL;
ALTER TABLE photos ADD COLUMN gps_lon REAL;
-- How much a print scan looks like the back of a print, 0 to 1 (homelab, backs.py)
ALTER TABLE photos ADD COLUMN back_score REAL;
-- On a scan that may be a back: the front it may belong to, waiting for a person's yes or no
ALTER TABLE photos ADD COLUMN back_suggest TEXT;
-- back_of was set automatically (a confident match); a person can undo it
ALTER TABLE photos ADD COLUMN back_auto INTEGER NOT NULL DEFAULT 0;
