# M1 plan and contract (2026-12-20)

Slice: SPEC section 4, M1 (batches with context). Neil also asked for auto-rotation (DESIGN stage 0 "rotation", METADATA `rotation_applied`) and the image cache fix in this slice. Branch `m1-batches`.

Builders: Worker (`worker/`), daemon (`recollectd/`), UI (`web/`), in parallel against this contract.

## Decisions

- **Rotation is metadata, never baked into copies.** `photos.rotation` is the clockwise degrees (0, 90, 180, 270) that make the photo upright. The UI applies it with CSS `transform: rotate(<rotation>deg)`. Set automatically at ingest (`rotation_source = 'auto'`) or by a person (`'user'`, which always wins). The original and the copies are not changed.
- **Batch assignment by scan time.** The daemon sends `scanned_at` (the file's mtime, ms). The Worker puts the photo in the batch whose activation interval contains `scanned_at`, else in the built-in `unsorted` batch. So a scan queued while the network was down still lands in the right batch.
- **Image cache fix: versioned URLs.** `photos.copies_v` starts at 1 and goes up by 1 whenever the web or thumb copy is replaced after the photo is ready. The UI requests `/img/<kind>/<id>?v=<copies_v>`. With `v`, the Worker answers `Cache-Control: private, max-age=31536000, immutable`; without it, `private, no-cache`.
- **Discard hides, never deletes** (originals are immutable). A discarded photo is left out of the gallery and the live strip.
- **Back of a photo:** `photos.back_of` = id of the front. Backs are left out of the gallery grid and shown with their front.
- **Priors** are a JSON object on the batch (schema below). Parsing is a `parse_priors` job: queued by the Worker, run by the daemon with `claude -p` (no tools, structured output), written back by the Worker. A person can edit priors; edited priors are never overwritten by a parse unless the person asks for a re-parse.
- **"Every photo in the batch starts with them":** the Worker writes one assertion per prior field for each photo in the batch, `source = 'batch_context'`. When priors change it supersedes the old batch_context assertions and writes new ones. Assertions a person locked are never touched.
- **People in priors are names or roles as text** (`"me"`, `"my siblings"`); people records come in M2. Claude must not invent names that are not in the context.

## D1 migration 0003_m1.sql

```
batches(id TEXT PK, title TEXT NOT NULL, context TEXT NOT NULL DEFAULT '', physical_source TEXT,
        priors TEXT,                      -- JSON, schema below; NULL until parsed
        priors_status TEXT NOT NULL DEFAULT 'none' CHECK (priors_status IN ('none','parsing','ready','edited','failed')),
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)
INSERT batch id 'unsorted', title 'Unsorted', created_by 'system'.
batch_activations(id INTEGER PK AUTOINCREMENT, batch_id TEXT NOT NULL, started_at INTEGER NOT NULL, stopped_at INTEGER)
  -- at most one row with stopped_at NULL (the active batch)
photos + batch_id TEXT, seq INTEGER, scanned_at INTEGER, back_of TEXT, discarded INTEGER NOT NULL DEFAULT 0,
         rotation INTEGER NOT NULL DEFAULT 0 CHECK (rotation IN (0,90,180,270)), rotation_source TEXT,
         copies_v INTEGER NOT NULL DEFAULT 1
  -- existing photos: batch 'unsorted', seq by ready_at, scanned_at = created_at
assertions(id INTEGER PK AUTOINCREMENT, subject_type TEXT CHECK IN ('photo','batch'), subject_id TEXT, field TEXT,
           value TEXT,                    -- JSON
           source TEXT CHECK IN ('user','batch_context','rule','face_match','jev','claude'),
           confidence REAL, evidence TEXT, -- JSON list
           status TEXT NOT NULL DEFAULT 'proposed' CHECK IN ('proposed','accepted','rejected','superseded'),
           locked INTEGER NOT NULL DEFAULT 0, inputs_hash TEXT, created_by TEXT, created_at INTEGER NOT NULL)
  index (subject_type, subject_id, field, status)
jobs(id TEXT PK, kind TEXT NOT NULL, status TEXT NOT NULL CHECK IN ('queued','running','done','failed'),
     payload TEXT NOT NULL, result TEXT, error TEXT, claim_token TEXT, heartbeat_at INTEGER,
     attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)
```

Photo fields written from priors: `people`, `place`, `date_earliest`, `date_latest`, `event` (values are the JSON of the prior field).

## Priors JSON

```
{
  "people":  [{"name": "me", "relation": "self"}, {"name": "my siblings", "relation": "siblings of me"}],
  "place":   {"name": "the house we lived in", "city": "Thornton", "state": "Arizona", "country": "US"} | null,
  "date_earliest": "1972-01-01" | null,
  "date_latest":   "1975-12-31" | null,
  "event":   "string" | null,
  "evidence": {"people": "quote from context", "place": "...", "dates": "...", "event": "..."}
}
```
`name` and `relation` are strings, `relation` may be null. Validation is the same in the Worker and the daemon: unknown keys refused, dates `YYYY-MM-DD`, earliest <= latest, at most 30 people, strings at most 200 chars.

## Agent routes (homelab; same auth as M0)

- `POST /agent/photos` gains optional `scanned_at` (ms) and `rotation` (0|90|180|270, sets `rotation_source='auto'`). The Worker sets `batch_id` (activation containing `scanned_at`, else `unsorted`; no `scanned_at` = now) and `seq` = next in that batch. New photos in a batch with priors get their batch_context assertions when they become ready.
- `PUT /agent/photos/:id/web|thumb` on a photo already `ready` increments `copies_v`.
- Jobs (protocol from voygent-lite research jobs):
  - `POST /agent/jobs/next` `{kinds:["parse_priors"]}` → `{job: {id, kind, payload, claim_token} | null}`. Claims the oldest queued job atomically (status running, new claim_token, heartbeat_at now, attempts+1). Running jobs with heartbeat older than 5 min go back to queued first (failed after 3 attempts).
  - `POST /agent/jobs/:id/heartbeat` `{claim_token}`; `POST /agent/jobs/:id/result` `{claim_token, result}`; `POST /agent/jobs/:id/fail` `{claim_token, error, retry}`. Wrong or stale claim_token → 409.
  - `parse_priors` payload: `{batch_id, context, context_hash, creator}`. On result, the Worker validates priors, and applies them only if the batch's context still hashes to `context_hash` and priors_status is not `edited`; else it records the job done and ignores the result.

## Browser routes (Access user, as M0)

- `GET /api/batches` → `{batches:[{id,title,physical_source,priors_status,active,photo_count,created_at}]}` newest first, `unsorted` last.
- `POST /api/batches` `{title, context, physical_source}` → batch; queues `parse_priors` if context is non-empty (priors_status `parsing`).
- `GET /api/batches/:id` → batch with parsed `priors`, `active` (bool).
- `PATCH /api/batches/:id` `{title?, context?, physical_source?, priors?}`. New context queues a parse unless priors_status is `edited`. `priors` (validated) sets priors_status `edited` and rewrites batch_context assertions.
- `POST /api/batches/:id/parse` re-parses even if edited (status `parsing`).
- `POST /api/batches/:id/start` stops any open activation and opens one for this batch. `POST /api/batches/:id/stop` closes it. `unsorted` cannot be started.
- `GET /api/batches/:id/photos` → photos in the batch by seq, newest first, not discarded, each with `back_of`.
- `GET /api/photos` (gallery) also returns `rotation`, `copies_v`, `batch_id`; leaves out discarded photos and backs.
- `GET /api/photos/:id` → photo, its back (if any), and its current assertions (status not superseded/rejected).
- `PATCH /api/photos/:id` `{rotation?, discarded?, back_of?}`. `rotation` sets `rotation_source='user'`. `back_of` must be a photo in the same batch that is not itself a back, or null.
- `GET /img/:kind/:id?v=N` as in Decisions.

## recollectd

- Sends `scanned_at` (file mtime in ms) and `rotation`.
- Auto-rotation: OpenCV YuNet face detector (`opencv-python-headless`, model `face_detection_yunet_2023mar.onnx` from opencv_zoo, MIT, checked into `recollectd/models/` with its sha256 pinned). On the cropped copy scaled to at most 640 px, for r in 0, 90, 180, 270 rotate clockwise by r, sum the scores of faces with score >= 0.7. Pick the best r only if its sum >= 0.9 and it is at least 1.5x the runner-up; otherwise 0.
- Job runner: a thread polling `/agent/jobs/next` every 10 s. For `parse_priors`: `claude -p --model sonnet --tools "" --output-format json --json-schema <priors schema> --no-session-persistence --setting-sources "" --strict-mcp-config --permission-mode dontAsk --system-prompt <prompt file>`, context on stdin. Validate, one repair turn, post result; heartbeat every 60 s; timeout 5 min; on failure `fail` with retry. The Claude process gets no credentials and no tools.
- Prompt rules: only facts in the context; names exactly as written; "me" means the batch creator; never invent names; "1972 to 1975" means 1972-01-01 to 1975-12-31; unknown is null.

## UI

- Header nav: Gallery, Batches. Gallery as M0 plus rotation, versioned image URLs, no discarded photos or backs.
- Batches: list and a "New batch" form (title, context, physical source).
- Batch screen: edit title, context and source; priors panel (status, people list, place, dates, event; edit and save; "Re-parse"); "Start scanning" / "Stop scanning"; while active, a live strip polled every 2 s, newest first. The newest scan has buttons: Rotate (adds 90), Back of previous, Discard (with Undo).

## Acceptance (SPEC M1)

The context "me and my siblings at the house we lived in from 1972 to 1975 in Thornton, Arizona" yields priors with the right people, place and date range, and every photo in the batch starts with them. Plus: rotating, marking a back and discarding work on the latest scan; auto-rotation turns sideways prints with faces upright; a re-made copy shows on a device that already viewed the old one.
