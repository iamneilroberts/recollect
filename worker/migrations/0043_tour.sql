-- The quick start tour, kept per person on the server because the iPhone home-screen app and Safari don't share storage.
-- tour_done_at: when they finished it, said "Don't show again", or it had opened on its own 3 times. NULL: not yet.
-- tour_shown: how many times it has opened on its own (POST /api/tour/shown). Replays from Settings don't count.
ALTER TABLE users ADD COLUMN tour_done_at INTEGER;
ALTER TABLE users ADD COLUMN tour_shown INTEGER NOT NULL DEFAULT 0;
