-- Kudos: the family's week (who named faces, dated and placed photos, answered questions), badges, and an opt-in
-- weekly recap email. Counts come from the records themselves (faces.confirmed_by, assertions.created_by,
-- questions.answered_by), not from help_log, which only sees answers given in the help feed.

-- 1 = the person who named this face had no suggestion of that person to say yes to: they knew it. 0 = they said yes
-- to a suggestion or an auto-tag. Set by every route that confirms a face.
ALTER TABLE faces ADD COLUMN unprompted INTEGER NOT NULL DEFAULT 0;
-- Faces named before this column: a confirmed face with no match score or basis had no suggestion behind it.
UPDATE faces SET unprompted = 1 WHERE status = 'confirmed' AND match_score IS NULL AND match_basis IS NULL;
-- Named faces by when (the week) and by whom (badges).
CREATE INDEX faces_confirmed_at ON faces (confirmed_at, confirmed_by, unprompted) WHERE status = 'confirmed';
CREATE INDEX faces_confirmed_by ON faces (confirmed_by) WHERE status = 'confirmed';

-- Dates and places a person typed (source user, locked): by when, for the week, and by whom and field, for badges.
CREATE INDEX assertions_typed_at ON assertions (created_at) WHERE source = 'user' AND locked = 1;
CREATE INDEX assertions_typed_by ON assertions (created_by, field) WHERE source = 'user' AND locked = 1;

-- The first answer to one of the AI's questions about a photo (those are not rows in `questions`). asked_at: when the
-- AI first asked it, for the Detective badge.
CREATE TABLE ai_answers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  photo_id    TEXT NOT NULL,
  question    TEXT NOT NULL,
  answered_by TEXT NOT NULL,
  asked_at    INTEGER NOT NULL,
  answered_at INTEGER NOT NULL,
  UNIQUE (photo_id, question)
);
CREATE INDEX ai_answers_by ON ai_answers (answered_by, answered_at);
CREATE INDEX ai_answers_at ON ai_answers (answered_at);

-- A badge, once earned, stays. seen_at NULL: the "you earned it" moment has not been shown yet.
CREATE TABLE badges (
  email     TEXT NOT NULL,
  badge     TEXT NOT NULL,
  earned_at INTEGER NOT NULL,
  seen_at   INTEGER,
  PRIMARY KEY (email, badge)
);
