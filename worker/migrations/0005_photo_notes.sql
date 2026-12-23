-- Per-photo note (override 2026-12-22): the text a person typed about one photo, and where reading it stands.
-- Facts read from the note are assertions with source 'user', locked = 0 (a person's locked edit is locked = 1).
ALTER TABLE photos ADD COLUMN note TEXT;
ALTER TABLE photos ADD COLUMN note_status TEXT CHECK (note_status IN ('parsing','parsed','failed'));
