-- Unknown-face groups (issue #9): unnamed faces the homelab thinks are one person, so one answer names them all.
-- Each `group` job result replaces the whole table. Only face ids come from the homelab, never embeddings.
-- No foreign key: faces gets rebuilt by migrations (0007). Rows whose face has since been named, ignored or
-- redetected are left out when read.
CREATE TABLE face_groups (
  face_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,       -- the smallest face id in the group
  created_at INTEGER NOT NULL
);
CREATE INDEX face_groups_group ON face_groups (group_id);

-- group the unknown faces already in the vault
INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
SELECT 'group-0011', 'group', 'queued', '{}', CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM faces WHERE status = 'unknown');
