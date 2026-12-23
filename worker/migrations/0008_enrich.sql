-- M3 enrichment (docs/summaries/m3-plan.md "Build contract").
-- assertions: the model and job that wrote a Claude value; pending = 1 is a re-run value held for confirmation
-- (never shown, never wins).
ALTER TABLE assertions ADD COLUMN model TEXT;
ALTER TABLE assertions ADD COLUMN job_id TEXT;
ALTER TABLE assertions ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;
CREATE INDEX assertions_pending ON assertions (subject_id) WHERE pending = 1;

-- photos: where enrichment stands (NULL = never queued), when it last finished, and whether its inputs changed since
ALTER TABLE photos ADD COLUMN enrich_status TEXT CHECK (enrich_status IN ('queued','running','done','failed'));
ALTER TABLE photos ADD COLUMN enriched_at INTEGER;
ALTER TABLE photos ADD COLUMN enrich_stale INTEGER NOT NULL DEFAULT 0;
CREATE INDEX photos_enrich ON photos (enrich_status, batch_id, seq);

-- backfill: every ready, kept front photo is queued
UPDATE photos SET enrich_status = 'queued' WHERE status = 'ready' AND discarded = 0 AND back_of IS NULL;
