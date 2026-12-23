-- Lane M (0021): family tree (#11), pets (#13), comments and reactions (#16).
-- No REFERENCES clauses: a person merge and the record deletes move or clear these rows themselves.

-- #11: who is whose parent or spouse. person_a is the parent (or one spouse), person_b the child (or the other).
-- A spouse pair is stored once, smaller id first. source: 'user' (typed in the app) or 'gedcom' (a family tree file).
CREATE TABLE relationships (
  person_a   TEXT NOT NULL,
  person_b   TEXT NOT NULL,
  type       TEXT NOT NULL CHECK (type IN ('parent','spouse')),
  source     TEXT NOT NULL CHECK (source IN ('user','gedcom')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (person_a, person_b, type),
  CHECK (person_a != person_b)
);
CREATE INDEX relationships_b ON relationships (person_b);
-- a link a person removed: a later GEDCOM import does not add it back (adding it by hand clears this)
CREATE TABLE relationships_removed (
  person_a   TEXT NOT NULL,
  person_b   TEXT NOT NULL,
  type       TEXT NOT NULL,
  removed_by TEXT NOT NULL,
  removed_at INTEGER NOT NULL,
  PRIMARY KEY (person_a, person_b, type)
);

-- #11: person fields filled from a family tree file, with the value imported (JSON object, e.g. {"birth_year": 1931}).
-- A field counts as from the file only while it still holds that value and no person has saved it since; an import
-- fills only empty fields and fields that still count as from the file, so it never changes what a person typed.
ALTER TABLE people ADD COLUMN gedcom_fields TEXT;

-- #13: pets are their own records, not people: they have no sign-in, no sharing choice and no face matching.
CREATE TABLE pets (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  species    TEXT,               -- free text, lower case: "dog", "cat", "horse"
  birth_year INTEGER,
  death_year INTEGER,
  notes      TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE photo_pets (
  photo_id TEXT NOT NULL,
  pet_id   TEXT NOT NULL,
  added_by TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (photo_id, pet_id)
);
CREATE INDEX photo_pets_pet ON photo_pets (pet_id);

-- #16: comments and reactions on a photo, inside the vault only (never on share pages). A comment is not a fact;
-- "turn into a note" copies it into the photo's note (noted_at), whose reader proposes facts to confirm.
CREATE TABLE comments (
  id         TEXT PRIMARY KEY,
  photo_id   TEXT NOT NULL,
  author     TEXT NOT NULL,      -- email
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  noted_at   INTEGER
);
CREATE INDEX comments_photo ON comments (photo_id, created_at);
CREATE TABLE reactions (
  photo_id   TEXT NOT NULL,
  email      TEXT NOT NULL,
  emoji      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (photo_id, email, emoji)
);
