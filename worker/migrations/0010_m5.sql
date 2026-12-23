-- M5 "I remembered something" (docs/summaries/m5-plan.md): place and event records, notes on records.
-- A photo's place or event assertion links to a record through assertions.ref_id; the shown value of a linked
-- assertion is read from the record (shown.ts), so editing a record shows on every linked photo at once.
-- The assertion's own value stays as it was claimed (history).

CREATE TABLE places (
  id         TEXT PRIMARY KEY,
  name       TEXT,                          -- NULL only for a place known by its city alone
  aliases    TEXT NOT NULL DEFAULT '[]',    -- JSON array of other names
  address    TEXT,
  city       TEXT,
  state      TEXT,
  country    TEXT,
  notes      TEXT,
  status     TEXT NOT NULL CHECK (status IN ('proposed','confirmed')),  -- proposed: made by Claude, no person has touched it
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (name IS NOT NULL OR city IS NOT NULL)
);

CREATE TABLE events (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  aliases       TEXT NOT NULL DEFAULT '[]',
  date_earliest TEXT,
  date_latest   TEXT,
  place_id      TEXT,
  notes         TEXT,
  status        TEXT NOT NULL CHECK (status IN ('proposed','confirmed')),
  created_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX events_place ON events (place_id);

ALTER TABLE assertions ADD COLUMN ref_id TEXT;
CREATE INDEX assertions_ref ON assertions (ref_id) WHERE ref_id IS NOT NULL;

-- "I remembered something": a note on a batch, person, place or event, read by the parse_note job into proposals
CREATE TABLE notes (
  id          TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('batch','person','place','event')),
  target_id   TEXT NOT NULL,
  text        TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('parsing','ready','failed','applied')),
  proposals   TEXT,      -- JSON list from parse_note
  accepted    TEXT,      -- JSON list of the proposal indexes applied
  people      TEXT,      -- JSON list of the person ids the apply created or changed (face suggestions report)
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  applied_by  TEXT,
  applied_at  INTEGER
);
CREATE INDEX notes_target ON notes (target_type, target_id, created_at);

-- photos a note changed: 'linked' = its shown values changed through a record, 'recheck' = queued for Claude
CREATE TABLE note_photos (
  note_id  TEXT NOT NULL,
  photo_id TEXT NOT NULL,
  how      TEXT NOT NULL CHECK (how IN ('linked','recheck')),
  PRIMARY KEY (note_id, photo_id, how)
);

-- ---- backfill ----
-- Places: one per distinct (name, city, state), lowercased and trimmed, among live place values that have a
-- name or a city; a value with only a name ("Home") is one place per batch. The record takes the parts of the
-- best-ranked value (locked, then source rank, then oldest). It is confirmed when any of its values came from a
-- person (anything but Claude or Jev). The same rules link new values (records.ts placeMatches, Linker).
CREATE TABLE m5_place_vals AS
SELECT a.id, a.value, a.source, a.locked,
       lower(trim(COALESCE(json_extract(a.value, '$.name'), ''))) || char(31) ||
       lower(trim(COALESCE(json_extract(a.value, '$.city'), ''))) || char(31) ||
       lower(trim(COALESCE(json_extract(a.value, '$.state'), ''))) ||
       CASE WHEN trim(COALESCE(json_extract(a.value, '$.city'), '')) = '' AND trim(COALESCE(json_extract(a.value, '$.state'), '')) = ''
            THEN char(31) || COALESCE(p.batch_id, '') ELSE '' END AS k
FROM assertions a JOIN photos p ON p.id = a.subject_id
WHERE a.subject_type = 'photo' AND a.field = 'place' AND a.status NOT IN ('superseded','rejected')
  AND (CASE WHEN json_valid(a.value) THEN json_type(a.value) END) = 'object'
  AND (trim(COALESCE(json_extract(a.value, '$.name'), '')) != '' OR trim(COALESCE(json_extract(a.value, '$.city'), '')) != '');

CREATE TABLE m5_place_keys AS
SELECT k, upper(hex(randomblob(13))) AS id FROM (SELECT DISTINCT k FROM m5_place_vals);

INSERT INTO places (id, name, city, state, country, status, created_by, created_at, updated_at)
SELECT pk.id,
       NULLIF(trim(COALESCE(json_extract(r.value, '$.name'), '')), ''),
       NULLIF(trim(COALESCE(json_extract(r.value, '$.city'), '')), ''),
       NULLIF(trim(COALESCE(json_extract(r.value, '$.state'), '')), ''),
       NULLIF(trim(COALESCE(json_extract(r.value, '$.country'), '')), ''),
       CASE WHEN EXISTS (SELECT 1 FROM m5_place_vals o WHERE o.k = pk.k AND (o.locked = 1 OR o.source NOT IN ('claude','jev')))
            THEN 'confirmed' ELSE 'proposed' END,
       'system', CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000
FROM m5_place_keys pk
JOIN (SELECT k, value, ROW_NUMBER() OVER (PARTITION BY k ORDER BY locked DESC,
        CASE source WHEN 'user' THEN 0 WHEN 'batch_context' THEN 1 WHEN 'rule' THEN 2 WHEN 'face_match' THEN 3 WHEN 'claude' THEN 4 ELSE 5 END, id) AS rn
      FROM m5_place_vals) r ON r.k = pk.k AND r.rn = 1;

UPDATE assertions SET ref_id = (SELECT pk.id FROM m5_place_vals v JOIN m5_place_keys pk ON pk.k = v.k WHERE v.id = assertions.id)
WHERE id IN (SELECT id FROM m5_place_vals);

-- a batch's priors place names its record, so the batch's photos keep linking to it after a rename
CREATE TABLE m5_batch_keys AS
SELECT id,
       lower(trim(COALESCE(json_extract(priors, '$.place.name'), ''))) || char(31) ||
       lower(trim(COALESCE(json_extract(priors, '$.place.city'), ''))) || char(31) ||
       lower(trim(COALESCE(json_extract(priors, '$.place.state'), ''))) ||
       CASE WHEN trim(COALESCE(json_extract(priors, '$.place.city'), '')) = '' AND trim(COALESCE(json_extract(priors, '$.place.state'), '')) = ''
            THEN char(31) || id ELSE '' END AS k
FROM batches
WHERE priors IS NOT NULL AND (CASE WHEN json_valid(priors) THEN json_type(priors, '$.place') END) = 'object';

UPDATE batches SET priors = json_set(priors, '$.place.place_id',
         (SELECT pk.id FROM m5_batch_keys bk JOIN m5_place_keys pk ON pk.k = bk.k WHERE bk.id = batches.id))
WHERE id IN (SELECT bk.id FROM m5_batch_keys bk JOIN m5_place_keys pk ON pk.k = bk.k);

-- Events: one per batch and distinct event text, lowercased and trimmed ("Christmas" in two boxes is two events).
CREATE TABLE m5_event_vals AS
SELECT a.id, a.value, a.source, a.locked, COALESCE(p.batch_id, '') || char(31) || lower(trim(json_extract(a.value, '$'))) AS k
FROM assertions a JOIN photos p ON p.id = a.subject_id
WHERE a.subject_type = 'photo' AND a.field = 'event' AND a.status NOT IN ('superseded','rejected')
  AND (CASE WHEN json_valid(a.value) THEN json_type(a.value) END) = 'text' AND trim(json_extract(a.value, '$')) != '';

CREATE TABLE m5_event_keys AS
SELECT k, upper(hex(randomblob(13))) AS id FROM (SELECT DISTINCT k FROM m5_event_vals);

INSERT INTO events (id, name, status, created_by, created_at, updated_at)
SELECT ek.id, trim(json_extract(r.value, '$')),
       CASE WHEN EXISTS (SELECT 1 FROM m5_event_vals o WHERE o.k = ek.k AND (o.locked = 1 OR o.source NOT IN ('claude','jev')))
            THEN 'confirmed' ELSE 'proposed' END,
       'system', CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000
FROM m5_event_keys ek
JOIN (SELECT k, value, ROW_NUMBER() OVER (PARTITION BY k ORDER BY locked DESC,
        CASE source WHEN 'user' THEN 0 WHEN 'batch_context' THEN 1 WHEN 'rule' THEN 2 WHEN 'face_match' THEN 3 WHEN 'claude' THEN 4 ELSE 5 END, id) AS rn
      FROM m5_event_vals) r ON r.k = ek.k AND r.rn = 1;

UPDATE assertions SET ref_id = (SELECT ek.id FROM m5_event_vals v JOIN m5_event_keys ek ON ek.k = v.k WHERE v.id = assertions.id)
WHERE id IN (SELECT id FROM m5_event_vals);

DROP TABLE m5_place_vals;
DROP TABLE m5_place_keys;
DROP TABLE m5_batch_keys;
DROP TABLE m5_event_vals;
DROP TABLE m5_event_keys;
