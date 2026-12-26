-- Photo edits: appearance (Auto-adjust and sliders) and crop, kept as parameters, never as pixels from a browser.
-- The original is never changed. Every save and every revert adds a row; rows are never deleted. The current edit is
-- the photo's newest row (params NULL = the photo as it is, "Back to the original").
-- The homelab makes the edited copies (job kind 'edit') from the original plus the params, under
-- edit/{photo}/{key}/{full.jpg,web.webp,thumb.webp}, where key is a hash of what they were made from (worker/src/adjust.ts).
CREATE TABLE photo_edits (
  id         TEXT PRIMARY KEY,
  photo_id   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('edit', 'revert')),
  params     TEXT,            -- JSON {"adjust": {slider: -100..100}, "crop": {x, y, w, h} (0..1 of the gallery copy)}; NULL = no edit
  base       TEXT NOT NULL CHECK (base IN ('enhanced', 'original')),  -- what the params apply to: the enhanced copy or the untouched scan
  reverts_to TEXT,            -- a revert: the earlier row whose params it repeats; NULL with NULL params = back to the original
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX photo_edits_photo ON photo_edits (photo_id, created_at);
CREATE INDEX photo_edits_rate ON photo_edits (created_by, photo_id, created_at);

-- the key of the edited copies the gallery shows now (NULL = the plain gallery copies), and of the ones being made
ALTER TABLE photos ADD COLUMN edit_key TEXT;
ALTER TABLE photos ADD COLUMN edit_want TEXT;
