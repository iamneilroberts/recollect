-- Lane N scanning (#2, #1, #3): what the scan station last reported. The browser never talks to the homelab: the app
-- queues 'scanner' jobs (start, stop, settings, flatbed scan), recollectd claims them, and it posts this status
-- (also every minute). One row per station; 'main' is the only one for now.
-- status: JSON {loop, state, resolution, last_scan_at, scans, error, error_at, flatbed: {configured, film}} (scanner.ts checks it)
CREATE TABLE scanner_status (
  station     TEXT PRIMARY KEY,
  status      TEXT NOT NULL,
  reported_at INTEGER NOT NULL
);
