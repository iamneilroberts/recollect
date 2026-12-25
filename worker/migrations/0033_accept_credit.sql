-- Who said yes to a suggested value, and when. Accepting an AI (or batch, visitor, look-alike) value keeps its source and
-- created_by, so until now no one was recorded. Set by every route a member accepts with: PATCH /photos/:id/fields
-- {accept}, POST /changes {action: accept}, POST /scenes/accept. Only the first yes is kept: a locked value is not
-- accepted again. Credits name the accepter when no member typed the value; the family's week counts it as a yes (1x).
ALTER TABLE assertions ADD COLUMN accepted_by TEXT;
ALTER TABLE assertions ADD COLUMN accepted_at INTEGER;
-- The week's accepted dates and places, by when and who.
CREATE INDEX assertions_accepted_at ON assertions (accepted_at, accepted_by) WHERE accepted_by IS NOT NULL;
