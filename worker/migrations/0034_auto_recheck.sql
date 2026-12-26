-- Out-of-date photos are re-read on their own once no one has touched them for 10 minutes (enrich.ts recheckStatement).
-- enrich_stale_at: when the photo last went out of date (markStale sets it each time, so more naming restarts the wait).
ALTER TABLE photos ADD COLUMN enrich_stale_at INTEGER;
-- photos already out of date have waited long enough
UPDATE photos SET enrich_stale_at = 0 WHERE enrich_stale = 1;
