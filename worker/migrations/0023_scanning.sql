-- Lane N scanning (#2, #1, #3): what the scan station last reported. The browser never talks to the homelab: the app
-- queues 'scanner' jobs (start, stop, settings, flatbed scan), recollectd claims them, and it posts this status
-- (also every minute). One row per station; 'main' is the only one for now.
-- status: JSON {loop, state, resolution, last_scan_at, scans, error, error_at, flatbed: {configured, film}} (scanner.ts checks it)
CREATE TABLE scanner_status (
  station     TEXT PRIMARY KEY,
  status      TEXT NOT NULL,
  reported_at INTEGER NOT NULL
);

-- Phone capture (#22): source 'phone' marks an upload taken with the app's camera page (no Z300 colour fix; the
-- camera's turn flag is applied). quad: JSON [x0,y0,x1,y1,x2,y2,x3,y3], the print's corners (top-left, top-right,
-- bottom-right, bottom-left) as shares of the upright photo, found in the browser; the homelab straightens the copies
-- from it, and restoration does the same. The original is the photo as taken. (Not via = 'phone': via has a CHECK.)
ALTER TABLE uploads ADD COLUMN source TEXT;
ALTER TABLE uploads ADD COLUMN quad TEXT;
