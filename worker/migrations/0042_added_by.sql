-- Who added each photo, so homelab scans earn credit on the leaderboard ("Photos added"), not only browser and key uploads.
-- started_by: the member who started scanning into a batch (POST /api/batches/:id/start). NULL on rows from before.
ALTER TABLE batch_activations ADD COLUMN started_by TEXT;
-- added_by: set when the photo row is made (POST /agent/photos): the upload's creator, else the folder-import batch's
-- creator, else whoever started the batch scanning then (or that batch's creator). NULL in 'unsorted' or from 'system'.
ALTER TABLE photos ADD COLUMN added_by TEXT;
-- Existing photos: their batch's creator, then (winning) the member whose upload made them. Two passes, because uploads
-- has no photo_id index: one grouped read of uploads, not one scan per photo.
UPDATE photos SET added_by = (SELECT b.created_by FROM batches b WHERE b.id = photos.batch_id AND b.id != 'unsorted' AND b.created_by != 'system');
UPDATE photos SET added_by = u.created_by
  FROM (SELECT photo_id, created_by, MIN(created_at) FROM uploads WHERE photo_id IS NOT NULL AND duplicate = 0 GROUP BY photo_id) u
  WHERE u.photo_id = photos.id;
-- Photos added by when (fronts only), for the leaderboard's periods.
CREATE INDEX photos_added_at ON photos (created_at) WHERE back_of IS NULL;
