-- Lane R (0026): "Not a pet" on a photo's pet suggestion (#13). The suggestion comes from Claude's scene tags each
-- time the photo opens; a photo listed here gets none, so a dismissed suggestion does not come back.
CREATE TABLE pet_dismissed (
  photo_id     TEXT PRIMARY KEY,
  dismissed_by TEXT NOT NULL,
  dismissed_at INTEGER NOT NULL
);
