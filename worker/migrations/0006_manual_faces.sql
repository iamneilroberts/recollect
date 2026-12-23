-- Hand-placed faces (override 2026-12-22): a box a person drew where no face was detected, always named.
-- No embedding exists for them, so they are left out of the labels the homelab matches against.
ALTER TABLE faces ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
