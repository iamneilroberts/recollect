-- Lane L (#7, and #34's reset / re-enhance): restoration. The original is never changed. A restoration is a new set of
-- copies (full-size JPEG, web, thumb) made on the homelab from the original with the fixes a person picked; it shows
-- as a before/after and becomes the gallery copy only when a person keeps it. Copies: restore/{id}/{full.jpg,web.webp,thumb.webp}.
-- While one is kept, the plain enhanced copies wait at plain/web/{photo}.webp and plain/thumb/{photo}.webp for "Undo".
CREATE TABLE restorations (
  id         TEXT PRIMARY KEY,
  photo_id   TEXT NOT NULL,
  request    TEXT NOT NULL,   -- JSON {"fixes": [...], "base": "enhanced" | "plain"} as the person asked
  status     TEXT NOT NULL CHECK (status IN ('working', 'ready', 'failed', 'keeping', 'kept', 'dropped')),
  settings   TEXT,            -- JSON from the homelab: everything needed to make the same copies again
  width      INTEGER,         -- the full-size restored copy
  height     INTEGER,
  job_id     TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX restorations_photo ON restorations (photo_id, created_at);

-- the kept restoration whose copies are the gallery copies; NULL = the plain enhanced copies
ALTER TABLE photos ADD COLUMN restoration_id TEXT;
-- 1 when view/{id}.jpg holds a browser-viewable copy of a TIFF original (every pixel, no fixes) for the in-app Original view
ALTER TABLE photos ADD COLUMN view_copy INTEGER NOT NULL DEFAULT 0;
