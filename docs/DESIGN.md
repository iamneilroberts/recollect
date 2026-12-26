# Recollect: Design

**Status:** v1.0 (2026-12-18), MVP locked. Follows `SPEC.md`. Field catalog is in `METADATA.md`.

## 1. System overview

```
 Plustek Z300                       Homelab (Linux, always on)              Cloudflare
+------------------------+   USB   +------------------------------+  HTTPS  +---------------------------+
| sheet-fed photo        | ------> | scan loop -> inbox/ folder   | ------> | Worker   API, auth, images|
| scanner                |         | recollectd                   |         | D1       catalog and jobs |
+------------------------+         |   1 ingest      2 local ML   | <------ | R2       originals, copies|
                                   |   3 Jev calls   4 claude -p  |  polls  | Access   family sign-in   |
 Browser (any device) ------------------------------------------------------> | Web UI   static assets    |
                                   +------------------------------+         +---------------------------+
```

Three rules hold the system together:

1. **The homelab only makes outbound HTTPS calls.** It polls for work. No tunnel, no inbound port.
2. **D1 is the source of truth for the catalog and R2 for originals.** Everything on the homelab is a cache that can be rebuilt.
3. **The browser never talks to the homelab.**

## 2. Components

### 2.1 Scan station

The scanner is plugged into the homelab and driven by the community Linux SANE backend (clone at `~/dev/plustek-ephoto-z300`, pinned to a reviewed commit). A scan loop calls `scanimage` whenever a print is inserted and writes the result into `inbox/`. The ingest contract is: a complete JPEG, PNG or TIFF file appears in `inbox/`. Any producer satisfies it, so the vendor app on a Mac or Windows machine saving into a network share remains a fallback.

Remote members (slice MR) cannot reach `inbox/`. They upload scan files in the web UI. The Worker stores each file in R2 under `incoming/` and queues an `ingest_upload` job. The job runner downloads the file through the Worker and feeds it to stage 0 with its batch already assigned, so stages 0 to 4 are the same for local and remote scans.

### 2.2 recollectd (homelab daemon)

Python 3.12, managed with uv, run as a systemd user service. Parts:

- **Watcher.** inotify on `inbox/`. Waits until the file size is stable, then asks the Worker which batch is active. No active batch means the photo goes to an "Unsorted" batch.
- **Pipeline.** Stages 0 to 4 in section 3.
- **Job runner.** Polls the Worker for cloud-initiated work (enrich a batch, re-pass, re-match). Protocol copied from voygent-lite research jobs: `next`, `claim` with a claim token, heartbeat, `result`, `fail`, `requeue`. Every write is conditional on the claim token, so a stale runner cannot overwrite a newer one.
- **Claude runner.** Spawns `claude -p` per chunk of photos (section 3.4).
- **Local state.** SQLite file with face embeddings, image embeddings, perceptual hashes and a stage cache. Working copies of images in `work/`.

### 2.3 Cloudflare Worker

TypeScript, Hono, wrangler. One Worker serves the API, the image routes, share links and the static web UI. Bindings: D1 (catalog and jobs), R2 (private bucket).

| Caller | Auth | Routes |
|---|---|---|
| Browser | Cloudflare Access JWT | `/api/*` for batches, uploads, photos, faces, people, places, events, albums, shares, egress, notes. `/img/:kind/:photo_id` |
| Homelab | Service token, plus claim token on job writes | `/agent/active-batch`, `/agent/photos`, `/agent/uploads/:id`, `/agent/faces`, `/agent/assertions`, `/agent/jobs/*` |
| Outside viewer | Share token in the URL | `/s/:token`, `/s/:token/img/:photo_id` |

The homelab uploads originals through the Worker (`PUT /agent/photos/:id/original`, streamed to R2), so there is one credential and one code path.

### 2.4 Web UI

React and Vite, built to static assets served by the Worker. Screens: gallery, batch (context, live strip, progress), review (faces, then facts), person, place, album, sharing preferences. During scanning the batch screen polls every 2 seconds for new thumbnails.

## 3. Processing pipeline

Each stage is cheaper than the next, and later stages only get what earlier ones could not settle.

| Stage | Runs on | Marginal cost | Produces |
|---|---|---|---|
| 0 Deterministic | Homelab code | $0 | sha256, perceptual hash, pixel size, print size from pixels and dpi, rotation, web (2048 px) and thumb (400 px) copies, analysis copy (1024 px), blur score, color statistics |
| 1 Local ML | Homelab CPU | $0 | Faces with boxes, embeddings and age estimates, matches against known people, image embedding for similar-photo lookup |
| 2 Jev | TypeSafe API | about $0.0001 per photo | Typed answers with probabilities: category, color type, indoor or outdoor, date stamp present, looks like a back, studio or snapshot, occasion |
| 3 Claude Code | Homelab, `claude -p` | $0, rate-limited | Caption, description, date range with evidence, place with evidence, event, tags, transcriptions, open questions |
| 4 Commit | Worker | $0 | Assertions in D1, sidecar JSON in R2, album and count updates |

### 3.1 Stage 0 details

- Same print scanned twice (issue #1 step 5, 0027): stage 0 stores a 64-bit difference hash of the web copy at 4 turns (`photos.dhash`, after flat edges such as the scanner bed and a white border are trimmed, so a scan with its border cropped off still matches) and a sharpness score (variance of the Laplacian at 1024 px). `/api/duplicates` pairs ready, shown, non-back, non-document photos within 6 of 64 bits on each request; only answers are stored (`duplicate_dismissed`). "Keep" copies the other scan's person-confirmed dates, place, event, description and people to the kept one with the bulk-apply rules, then hides the other (`hidden_by` = who answered, `duplicate_of` = the scan kept), so it is undone from the Hidden photos page. Nothing skips stages 2 and 3. Older photos: `recollectd/scripts/backfill_dhash.py`.
- Search by main colour (issue #1, 0030): stage 0 names up to 3 main colours of the web copy with their shares (red, orange, yellow, green, blue, purple, pink, brown), or says it is black and white or sepia (`recollectd/colour.py`: HSV on a 128 px copy after the same edge trim, very dark and paper-white pixels ignored; a faded print's overall cast taken out first, skin tones not counted, and a colour kept only when it covers 5% of the picture; thresholds in the module). One `photo_colours` row per colour; `/api/search?colour=<name>` matches a photo when the colour is among them. They follow the copy the family sees (#31): a redone copy (`recopy` job) and a restoration (`restore` job) carry the new web copy's colours in their result; Keep makes the restoration's the photo's and saves the plain copy's in its job result, and Undo puts those back. When none are known (a homelab from before #31, a restoration kept before it) the photo has no colours until the backfill names them. The same-print fingerprint (`dhash`) stays the scan's. Older photos: `recollectd/scripts/backfill_colour.py` (reads the copy shown, `?shown=1`; `--all` redoes every photo after colour.py changes).
- Print size in inches comes from pixels divided by dpi. Print format is dating evidence (square 3.5 inch prints, 3.5 by 5, 4 by 6).
- The scanner returns the full sheet width (2550 px at 300 dpi) with the print on a dark background. The original is the scan file exactly as scanned. Stage 0 finds the print by columns (a column is background when almost all of it matches the dark background) and uses that crop, plus a small margin, only for the web copy, the thumbnail and the print size. Changed in M0 (2026-12-18): storing the crop as the original cut picture content off 6 of 20 dark test prints.

### 3.2 Stage 1: faces and similarity

- **Models.** InsightFace `buffalo_l` on ONNX Runtime CPU: SCRFD detector, ArcFace 512-dimension embeddings, age estimate. OpenCLIP ViT-B/32 for the whole-image embedding. Both fit in under 2 GB of RAM. Expected 1 to 2 seconds per photo on this CPU. That figure is an estimate to measure in M2. Measured 2026-12-21: 1 to 2.4 s per photo, 16 of 16 faces found on the 10 acceptance scans. The model's age estimate is unreliable for children (toddlers rated 43 and 52), so it is stored but never shown or used for dates.
- **License.** The `buffalo_l` weights are for non-commercial research use. That fits a private family archive and must be replaced before any commercial use.
- **Detection** runs on the 2048 px copy because faces in old group photos are small.
- **Matching across ages.** A person's gallery is every confirmed face of theirs, each tied to its photo's date range. A new face only has to look like the nearest-in-time sample, so the chain from infancy to adulthood grows as photos are confirmed. Time gap is measured in log-age when the birth year is known (age 1 vs 3 is a bigger gap than 30 vs 40), else in decades. Score = best cosine minus 0.05 × gap (gap capped at 2); a person not yet born or already dead at the photo's date is penalized, or excluded when that date is locked. Each suggestion records which sample it resembles. Rule and constants: `docs/summaries/m2-plan.md`.
- **Priors.** People named in the batch context get a lower threshold. People who cannot be in the photo (not yet born, or died before the date range) are excluded.
- **Outcome, three tiers (loosest to strictest).** Grouping joins `unknown` faces at `GROUP_T` (below). At or above `SUGGEST_T` (default 0.40) a face is `suggested` ("Is this Kat?" in the help feed and on the person page); below it the face is `unknown`. A suggestion is promoted to `auto` (auto-tagged, shown as that person and reviewed per person on Review > Auto-tags; #27) only when an admin has set `auto_tag_threshold` (absent = off) and the score reaches it, it leads the next person by `AUTO_MIN_MARGIN` (0.05), and the person has `AUTO_MIN_SAMPLES` (3) confirmed faces (`worker/src/faces.ts`). Only a person's confirmation makes a face `confirmed`. The admin slider can go down to 0.40, the suggestion default, so "stricter" rests on the margin and sample rules there. All three are to be retuned on the family's own confirmed faces.
- **Unknown-face groups (issue #9).** A `group` job (queued after every `faces` and `match` result; claimed one at a time and not within 3 minutes of the last one finishing) clusters the `unknown` faces on the homelab: average linkage on cosine similarity, joining while the mean is at least `GROUP_T` (default `SUGGEST_T`, 0.40), never two faces from one photo. It posts face ids only, and the Worker replaces table `face_groups (face_id, group_id = smallest face id, created_at)` (migration 0011, no foreign key; faces no longer unknown are left out on read). Naming a group (`POST /api/face-groups/name`) confirms each ticked face, skipping faces already named or ignored and faces with a rejection for that person; unticked faces get a rejection, like "No" on a suggestion. `GET /api/face-groups/count` gives `{groups, grouped_faces, to_name}`.
- **Similar photos.** The 3 nearest already-reviewed photos by image embedding are passed to stage 3 with their accepted metadata. This is how earlier work informs new photos without any model training.

### 3.3 Stage 2: Jev

- One request per photo with the 1024 px JPEG and all questions together. Endpoint `POST https://api.typesafe.ai/v1/systemone`, header `TypeSafe-Danger-Zone-Images: true`, key in `TYPESAFE_API_KEY`.
- Question types: Noul (yes or no probability) for `is_photo_back`, `has_people`, `has_date_stamp`, `has_text_or_handwriting`, `is_indoor`, `is_studio_portrait`, `is_damaged`. Choice for `category`, `color_type`, `occasion`.
- Price is $0.021 per million input tokens through 2026-12-31 and $0.042 after. A 1024 px image is roughly 2,000 tokens, so about $0.0001 per photo. The token figure is an estimate.
- **Use of answers.** High-probability answers become assertions for simple fields. `is_photo_back` raises a flag for the reviewer and switches stage 3 to transcription only. Everything is passed to stage 3 as evidence.
- **Trust.** TypeSafe labels image input as not production-grade. Thresholds are set only after measuring on a labeled set of real scans, following `~/dev/jev-usage-notes-from-voygent.md`. With Jev off, stage 3 answers the same questions.

### 3.4 Stage 3: Claude Code

- The daemon is the orchestrator. It splits a batch into chunks of about 10 photos and runs one `claude -p` session per chunk, one at a time, then one reconcile session per batch that checks dates, places and events for consistency across the batch.
- **Input per chunk:** batch context and priors, the relevant people (with birth years and relationships), the place record, known events in the date range, per-photo results of stages 0 to 2 (matched names, age estimates, Jev answers, print size), and the similar-photo metadata from 3.2. Images are the 1024 px copies in the session's working folder.
- **Output:** strict JSON per photo, validated by the daemon against a schema. One repair turn if invalid. Fields become assertions with source `claude`, a confidence and an evidence list.
- **Prompt rules:** do not identify anyone from a face, use the supplied face matches, estimating apparent age is fine, state the evidence for every date and place, say "unknown" instead of guessing.
- **Spawn.** Copy the voygent-lite runner: `claude -p --output-format stream-json --model sonnet --strict-mcp-config --mcp-config <job mcp> --permission-mode dontAsk --setting-sources "" --no-session-persistence --system-prompt <agents/enrich.md>`, with tools limited to reading the working folder and a local `job` MCP server that submits results. The Claude process holds no credentials. Re-check the flags against the installed CLI when implementing.
- **Models.** Sonnet for chunk and reconcile sessions. Haiku for transcription-only photos. The `Agent` tool is enabled only for reconcile and re-pass sessions, with subagents pinned to sonnet or haiku.
- **Limits.** A usage-limit hit requeues the job and pauses the runner until the reset time.

### 3.4a Media kinds, digital photos, backs, imports (lane K: #4, #5, #6, #32)

- **What a batch holds** (`batches.media`) picks how stage 0 makes the copies; the original is always the file as received. `print` and `document`: crop by columns and the scanner colour fix, as before. `digital`: no crop and no fixes; the EXIF turn flag is applied to the copies, and the camera's clock, camera and GPS are read. `negative` / `negative_bw`: inverted (colour: each channel divided by the film base, the orange mask, then stretched on its own), then the levels fix without the scanner cast. `slide`: cropped to the picture window inside the mount (the mount's brightness read from the outer ring), then the levels fix. The daemon asks `/agent/batches/active?at=` for an inbox scan; a remote upload's `/agent/uploads/:id` carries the batch's media. Changing a batch's media applies to files added afterwards (copies already made are not remade).
- **Camera date.** EXIF DateTimeOriginal (from 1980 on) becomes `date_earliest`/`date_latest`/`date_precision` assertions with source `rule`, confidence 0.9, evidence "camera clock (EXIF)". `rule` ranks under a person and the batch context and above the AI, and, like an AI value, it shows instead of the batch's range when it falls inside it. It is `rule`, not a new `exif` source, because the `assertions.source` CHECK would need a table rebuild. GPS (read from any file, not only digital ones) is stored on the photo and shown to members; it is not sent to the AI and not written into XMP. No download that leaves the vault carries it: a JPEG copy's Exif block, when it holds GPS, is swapped for one with only the turn flag; any other file with a position (HEIC, PNG, TIFF, or a JPEG the Worker cannot rewrite) leaves as the full-size web copy, with an `X-Recollect-Copy` header saying why. Originals in R2 stay byte-identical.
- **Documents** get no face search; enrichment is told to transcribe and leave scene, setting, occasion and tags empty.
- **Changing a batch's kind** applies to new scans; the batch page then offers "Redo the copies" for photos made as another kind (`GET/POST /api/batches/:id/recopy`). Each gets a `recopy` job: the homelab reads the original, runs stage 0 as the new kind (same Z300 / phone-corner choice as first time, from `photos.enhance` and the upload), puts new web and thumb copies (`copies_v` goes up) and reports media, settings, rotation (a person's rotation stays), print size and back score; faces are found again and the photo is marked as having new info. A photo with a kept restoration is skipped, and the Worker refuses homelab copies for it, so a chosen restoration is never replaced.
- **Backs.** Stage 0 scores a print scan 0 to 1 for looking like a back (bright, plain, grey paper; `backs.py`, calibrated on the 20 acceptance scans). When a photo becomes ready, the Worker compares it with the scan just before it in the batch: a back after its front, or a back just before it. Print outlines must match within 4% (8% to ask), either way round. Score 0.9 or more: `back_of` is set with `back_auto = 1` (the front's page offers "Not its back"); 0.6 or more: `back_suggest` asks on the batch page and the back's page, and the back is not enriched while it waits. Any person's change clears both. **Told backs:** Scanner settings has "Next scan is the back of the last one" (scanner command `back`, `{on}`). recollectd writes `next-is-back` beside the loop's settings file; `watch-scan.sh` names its next scan `scan-<time>-back-of-<front time>.png` (the loop's last print scan) and removes the file; the daemon uploads it only once no earlier `scan-*` waits in the inbox and completes it with `{back: true, front}`. The Worker pairs it at once (`back_auto = 1`, `back_score = 1`; "Not its back" still undoes it) only with the loop's own newest scan before it (no upload row; a phone upload in between is passed over) and only when that is the named front with no back yet; otherwise (front failed ingest, already has a back, or unknown) it sets `back_suggest` and a person is asked.
- **Imports.** `recollectd.importer` (CLI, or a daemon thread with `RECOLLECT_IMPORT_DIR`/`_BATCH`) walks a folder (subfolders and .zip files too), records what it sent in `imports.sqlite`, and posts each file with `batch_id`. HEIC is decoded with the system `heif-convert`; the original stays HEIC (in-app "Original" falls back to the enhanced copy where a browser cannot show it). Shared iCloud / Google Photos albums are imported from their downloaded .zip: reading them directly means scraping (iCloud) or a Google OAuth app (Google Photos' 2025 API change).
- **Video: not built.** R2 can serve byte ranges, so in-app playback behind Access is possible, but: an original goes back through the Worker in one request (100 MB cap; home videos are larger, so a multipart upload route is needed), a poster frame needs ffmpeg on the homelab, and there is no face detection on video, so a "never" person in a video would not block it from leaving. Until frames are searched for faces (or every video is treated as blocked from leaving), videos stay out.

### 3.4b Scanning from the app (lane N: #1, #2, #3, #22)

- **Scanner control (#2).** A member's command (`POST /api/scanner/commands`: `start`, `stop`, `settings` {resolution 300|600}, `flatbed` {source flatbed|film, resolution 300–2400, mode color|gray}) is checked against an allowlist, rate-limited (10 per member per 5 minutes) and queued as a `scanner` job; a newer start/stop or settings drops an older one still waiting. recollectd runs a second job runner that claims only `scanner` jobs (`SCANNER_KINDS`), so a long enrich never holds up "stop". It is opt-in (`RECOLLECT_SCAN_CONTROL=1`) and applies commands with argv lists only: `systemctl --user start|stop` on the scan-loop unit, a `resolution=` line in the loop's settings file (re-read before every scan), or `scanimage` on the flatbed. A command older than 15 minutes is refused. The batch the scans go into is the active batch (Start scanning), as before; with control on, Start/Stop scanning also turns the scan loop on and off.
- **Status (#1).** `watch-scan.sh` writes `<inbox>/.scan-status` (waiting, misfeed, jam, no_scanner, error; last scan; count; last problem). recollectd adds whether the loop unit runs and whether a scan is being written, and posts it to `/agent/scanner/status` every minute and on change (table `scanner_status`, migration 0023). The batch page shows it. The loop now backs off on repeated errors (2 s up to 60 s), stops a scan that hangs for 5 minutes, and moves scans shorter than 1 inch (a misfeed) to `<inbox>/misfeeds/`.
- **Flatbed (#3).** `RECOLLECT_FLATBED_DEVICE` (a SANE name), optional `RECOLLECT_FLATBED_SOURCE` and `RECOLLECT_FLATBED_FILM_SOURCE`. One scan of the glass is split into prints (`flatbed.py`: colour difference from the border's background, close/open, one box per blob, film strips cut at the gaps between frames) and each print is written to the inbox as a lossless PNG with the scan's dpi; that crop is the print's original (no resampling). Nothing found: the whole scan is kept as one picture.
- **Phone capture (#22).** `#/batches/:id/capture`: the back camera (getUserMedia, or the phone's camera app through `<input capture>` when the browser will not open it) with a frame guide. The photo as taken is the original and is uploaded unchanged (the camera's own JPEG where the browser offers `ImageCapture`, else the video frame at full sensor size encoded once at quality 0.95). Edge finding and the glare and darkness checks run in the browser (`web/src/edges.ts`, edges searched only near the guide's sides on a 320–480 px copy, tens of ms). The corners go with the upload (`?source=phone&quad=x0,y0,…`, shares of the upright photo; `uploads.source`, `uploads.quad`, migration 0023). Stage 0 applies the turn flag, straightens the copies from the corners (`stage0.flatten`, 2% margin, OpenCV perspective warp) and skips the Z300 colour fix; restoration looks up the same corners from the upload, so face boxes still fit. The preview shows that straightened result; "Use as taken" sends no corners. Without corners the normal crop is used. The Z300 colour fix is also skipped for `flatbed-*.png` (only the loop's `scan-*.png` get it); upload-key uploads keep it.

### 3.5 Stage 4: commit

Results are written as assertions (section 4.2). The Worker recomputes the current best value per field, updates the face counts and review status, and rewrites the photo's sidecar JSON in R2.

### 3.6 Restoration (#7, and #34's reset / re-enhance)

A person picks fixes on one photo (More, Restore); the Worker queues a `restore` job; the homelab downloads the original, crops it exactly like the gallery copies (so face boxes still fit), runs the automatic fixes again (or starts from the plain crop: "reset"), then the chosen fixes in order, and puts a full-size JPEG, web and thumb under `restore/{id}/`. The settings (every threshold and number used) go to `restorations.settings`, so the result can be made again. The app shows a before/after; nothing changes until the person keeps it. Keep saves the plain copies once to `plain/web|thumb/{photo}.webp`, copies the restored ones over `web/` and `thumb/`, sets `photos.restoration_id` and bumps `copies_v`; Undo copies the plain ones back. Face finding and the AI read `plain/web` when it exists, never added colors. The full-size restored copy is a download: same egress check as an original.

- Dust and scratches: pixels far from their 5 x 5 median (6 noise units, at least 20 levels) that form a small speck or a thin long line, filled with OpenCV inpainting (Telea). Capped at 1% of the picture.
- Fading: a full per-channel levels stretch (1st to 99th percentile), local contrast (CLAHE 1.5) on lightness, and up to 1.35x color for washed-out color prints.
- Colors (black-and-white photos only, labelled as a guess): the ECCV16 model of Zhang, Isola and Efros (BSD-2-Clause, 129 MB), converted to ONNX without PyTorch by `recollectd/scripts/fetch_colorizer.py` into `/media/storage/recollect/models/colorization/eccv16.onnx` and run with onnxruntime. Only the a/b color channels come from it; lightness is the photo's own. Missing file: the fix is skipped and the person is told.
- Adjust (More, Adjust): brightness, contrast, warmth, color strength, shadows, highlights, each -100..100. The browser previews them live on the plain web copy (`web/src/adjust.ts`, a canvas); Save sends them as `adjust` in the same `restore` request (with any ticked fixes), stored in `restorations.request.adjust` and the job payload. The homelab applies the same math (`recollectd/adjust.py`, checked against the browser's pixel values by a test) after colors and before upscaling, and records `settings.adjust`. No migration.
- Upscaling: Lanczos 2x (to at most 6000 px) plus a light unsharp mask. No learned model: the installed OpenCV 5.1 has no `dnn_superres` (a contrib module) and no Caffe or TensorFlow importer for the EDSR/ESPCN files.
- Viewable original: browsers can't show TIFF, so the first in-app Original view of a TIFF queues a `view_copy` job; the homelab writes every pixel (no crop, no fixes) as a quality-92 JPEG to `view/{id}.jpg` and the Worker serves it on `/img/original/:id?view=1` after the same never/deny check.

## 4. Data model (D1)

### 4.1 Tables

| Table | Holds |
|---|---|
| `users` | email, role (admin, member), linked `person_id` |
| `people` | names, nicknames, other names, birth and death date ranges, steward, egress preference, notes |
| `relationships` | person A, person B, type (parent, spouse) |
| `places` | name, kind, address, city, county, state, country, lat, lon, precision, parent place, notes |
| `person_places` | person, place, relation (lived, worked, school, visited), date range |
| `events` | name, type, date range, place, notes |
| `batches` | title, context text, parsed priors, physical source, status, created by |
| `uploads` | remote uploads (slice MR): batch, uploader, file name, type (jpg, png, tif; heic since 0024, which rebuilt the table for that CHECK), size, file time, status (received, ingested, failed), its `ingest_upload` job, the photo it became. The file waits at `incoming/{id}.{ext}`. |
| `upload_keys` | folder-uploader keys (issue 24): hashed key, maker, the one batch it uploads into, label, last used, revoked |
| `station_keys` | scan station keys (Windows app, `windows-station/`): hashed key (`rs_` prefix), member, label, last used, revoked. Not tied to a batch. Dead once its member leaves `users`, and stays dead if they are added back later (the member must predate the key). |
| `scan_targets` | the one batch each member scans into with a station key (set by "Scan into this batch"). None, or a batch that is gone: `/u/upload` answers 409 "Pick a batch to scan into on recollect.family". |
| `photos` | batch, sequence, hashes, R2 keys, pixel and print size, dpi, back-of link, status, counts, and the current best values for fast gallery queries |
| `faces` | photo, box, detection score, person, status, match score, age estimate, confirmed by |
| `assertions` | one row per claimed fact (section 4.2) |
| `notes` | free-text memories and "remembered something" notes on any record |
| `albums`, `album_photos` | manual and automatic albums |
| `egress_overrides` | per photo and person: allow or deny |
| `egress_requests` | pending "ask me" approvals |
| `shares` | hashed token, target, expiry, revoked, allow download |
| `jobs` | kind, status, payload, progress, result, claim token, heartbeat, attempts |
| `audit_log` | who did what: tags, permission changes, shares, downloads |
| `stars` | per-user favourite: email, photo (0014, #37). Private to that user; feeds the Starred search filter |
| `hygiene_dismissed` | place or person pairs a member marked "Not the same" (#38), so they are not suggested again |
| `duplicate_dismissed` | photo pairs a member answered "Keep both" or "Not the same photo" (0027), so they are not asked again |
| `photo_colours` | a photo's main colours from stage 0 (0030): photo, name, share; the search colour filter |
| `notify_prefs`, `notify_outbox` | per-user email choices (share_request, question, new_photo_of_me) and the digests built for sending (0016, #18) |
| `galleries` | smart galleries (0018, #30): title, saved search filters (JSON), maker. Published as a `shares` row with target `album` / `gallery:<id>` |
| `gallery_takedowns` | a viewer took a photo out of a published gallery; `pending`/`kept` keep it out, `restored` lets it back |
| `viewer_suggestions` | a correction a gallery viewer suggested, open until a member marks it done |
| `places.lat`, `places.lon` | a place's map position (0018, #14), typed in by a person |
| `backfill_runs`, `backfill_photos`, `auto_fixes` | overnight re-checks (0015, #39): one run per night, the photos it queued, and each value it applied on its own (old value, replaced AI assertions, new assertion) so it can be undone |
| `scene_pairs`, `scene_dismissed` | look-alike photos from different batches (0015, #12), replaced by each `scenes` job; "No" answers |
| `albums.kind`, `albums.intro`, `memory_dismissed` | memories (0015, #31): albums of kind `memory` made by the homelab, read-only; titles an admin removed |
| `relationships`, `relationships_removed` | parent and spouse links (0021, #11): person A is the parent (or one spouse) of B, source `user` or `gedcom`; siblings and grandparents are worked out. Removed links are remembered so an import does not add them back |
| `people.gedcom_fields` | the fields a family tree file filled, with the value it put there (0021, #11) |
| `pets`, `photo_pets` | pets and the photos they are tagged on (0021, #13) |
| `pet_dismissed` | photos marked "Not a pet": no pet suggestion again (0026) |
| `comments`, `reactions` | per-photo comments and emoji reactions (0021, #16), in the vault only |
| `activity` | one row per person action on a photo: reaction, comment, caption/date/place edit, face confirmed, question answered (0036). No per-recipient rows; `worker/src/activity.ts` decides who sees each at read time (confirmed in the photo or commented before it, never the actor, never a hidden or sensitive photo). Feeds the Activity page and the bell; `activity_seen:<email>` in `settings` is the read mark; `activity_*` kinds in `notify_prefs` switch kinds off |
| `shares.allow_comments`, `share_comments`, `share_comment_facts` | comments visitors leave on a share page (0025, lane Q), and which proposed facts each one produced (provenance; how a removal withdrew them, for Undo) |
| `restorations` | restoration requests (0020, #7): photo, fixes asked for, status (working, ready, failed, keeping, kept, dropped), settings for making it again, size, job. `photos.restoration_id` is the kept one; `photos.view_copy` marks a viewable copy of a TIFF original |
| `batches.media` | what a batch holds (0019, #5 #6): print, digital, negative, negative_bw, slide, document |
| `photos.media`, `taken_at`, `camera`, `gps_lat`, `gps_lon` | how the homelab treated the file, and a digital photo's EXIF clock time, camera and GPS (0019) |
| `photos.back_score`, `back_suggest`, `back_auto` | how much a print scan looks like a back, the front it may belong to (waiting for a person), and whether `back_of` was set automatically (0019, #4) |

Face and image embeddings stay in the homelab SQLite file. They can be recomputed from the originals and the stored face boxes.

Automation (0015). **Overnight re-checks (#39):** inside `BACKFILL_HOURS_UTC` (wrangler var, "7-12" = 1–6 am Central; empty = off) each `jobs/next` poll that includes `enrich` queues one batch's worth (≤10) of photos enriched over 7 days ago, stale first, only while no other enrichment waits, up to 100 a night; they run as ordinary `enrich` jobs. Chosen over a cron trigger because the trigger needs the homelab anyway (a cron would queue work nobody claims), and polling gives the throttle for free: scanning work goes first and a Claude usage pause stops claims. For a queued photo the apply rules change: unchanged values and AI text already present are skipped; a change at confidence ≥ 0.85 where no source above Claude holds the field is applied and recorded in `auto_fixes`; anything else waits in Changes to check. Locked fields are skipped as always. Undo (per photo, night or all) rejects the night's value, so it is not offered again, and restores the AI values it replaced. **Look-alike photos (#12):** a local `scenes` job (no AI, no faces) fingerprints each photo (32×32 Lab vector to shortlist, ORB keypoints and a RANSAC homography to confirm; homelab `scenes.sqlite`) and posts cross-batch pairs as ids and scores; a pair suggests copying a place or event to a photo that shows none (or only a guess, when the other's was confirmed); "Yes" writes it as that person's edit. **Plain-language search (#15):** the Worker parses the query with rules (filler words, "70s"/"seventies" as a decade, everyday variants such as kids → child, grandma → grandmother, people's relation as text); no AI at query time. **Memories (#31):** a weekly `memories` job sends Claude text only (shown captions, dates, places, events, tags, names on confirmed faces) and gets up to 8 themes; each becomes a read-only album of kind `memory`, never shared on its own (sharing one is an ordinary album share with the usual checks).

Family extras (lane M, 0021). **Family tree (#11):** a GEDCOM file is read in the Worker by a small parser (`gedcom.ts`: names, sex, birth and death years, families). Its people are matched to existing ones by the hygiene name rules plus years, as suggestions only; a person picks "same person", "add new" or "skip" for each, nothing merges on its own. An import fills only empty fields, or fields that still hold what an earlier import put there (`people.gedcom_fields`), so a value a person typed always wins (every person edit, note apply and merge takes the field off that list); it adds `gedcom` relationships among the people kept, except links a person removed (`relationships_removed`) and parent links that would make someone their own ancestor (also refused when typed; a merge drops any pair it turns into mutual parents). CONC/CONT lines are joined; an ANSEL file (header `CHAR ANSEL`) is sent byte for byte and decoded in the Worker, ANSI as Windows-1252, else UTF-8; over 5000 people or families is refused with a message. Years outside 1800–2100 are dropped (the people rules). Relationships go to Claude with the people of a photo (`family` in the enrich context, names and years only, never to name a face), and new years re-run face matching, whose age reasoning already uses birth years. A person merge moves relationships. **Pets (#13):** their own tables, not people rows: pets have no sign-in, no sharing choice and no face matching, so they cannot affect egress or the matcher. Tagging is by hand. No animal detector runs: the homelab has only the YuNet face model, and adding one (a COCO model plus a new job kind) was not worth it while Claude's `tags` and `category` already say "dog" or "cat"; those only suggest a family pet on the photo page, until someone taps "Not a pet" (`pet_dismissed`, 0026). Pet matching by embedding is not built. **Comments and reactions (#16):** members only, under `/api/photos/:id/*` (so hidden photos 404); share pages never read them. A comment changes no field; "turn into a note" adds `<name> said: …` to the photo's note, whose reader proposes facts. **Voice (#16, #25):** dictation uses the browser's Web Speech API where it exists (typing otherwise); the browser's speech service (Apple or Google) hears the audio, and the app says so on first use. Voice review (`#/voice`) starts with family questions waiting on you (help feed) and reads a photo's caption and an open question aloud (speechSynthesis, with an on-device voice; where there is none it asks once before an online voice is used) and adds the spoken answer to the photo's note (`Q: … A: …`), never to a field.

Hygiene and bulk apply (#38, #26). Likely duplicate places and people are worked out on each request (`/api/hygiene`, `/api/hygiene/count`); only dismissed pairs are stored. A person merge moves faces (status and confirmer kept), the sign-in link, steward, per-photo sharing choices, requests and notes, and keeps the stricter sharing preference; a face suggestion a person turned down for either is cleared. A bulk apply writes each value as a person's edit (source `user`, locked) where a photo's value is empty, AI or batch; a different person-confirmed value is listed, not replaced, unless the caller names that photo. A person added in bulk is a placed face (`manual = 1`) covering the whole photo (0, 0, 1, 1), so egress, search and counts see it like any tag.

### 4.2 Assertions

Every non-deterministic fact is an assertion:

```
subject (photo, face or batch) + field + value
source:      user | batch_context | rule | face_match | jev | claude
confidence:  0 to 1
evidence:    list (for example "border stamp JUL 72", "ages of two identified children")
status:      proposed | accepted | rejected | superseded
locked:      true once a person accepts or edits it
inputs_hash: hash of everything the claim was derived from
```

Resolution per field: a locked assertion wins. Otherwise the highest-ranked source wins (user, batch context, rule, face match, Claude, Jev), then the highest confidence. The winner is copied to the `photos` row. History is kept, so the UI can show why the app believes something.

### 4.3 Help queues (migration 0017)

- `questions`: a family member's question about a photo, to one account (`ask_to`) or everyone (NULL). An answer is appended to the photo's note as "Q: … A: …" (the same path as answering the AI's open questions), so the note reader proposes facts; no field is written directly.
- `feed_skips`: "Skip" in the help feed hides a card from that person for 3 days.
- `help_log`: one row per answer given in the feed (kind, how many photos or faces it covered), for today's count, the day streak and the family's weekly total. Written by the browser after the real action succeeds.
- `GET /api/attention` (Home cards) and `GET /api/feed` count and list only photos matching `VISIBLE` in `worker/src/help.ts`, the one place for the hide-in-vault rule.

## 5. Learning and re-pass

The app does not train models. It learns by growing three things: the face gallery, the entity records, and the set of reviewed photos used for similar-photo lookup. A re-pass spreads new knowledge in three levels, cheapest first:

| Level | Trigger example | What happens | Cost |
|---|---|---|---|
| 1 Link | Address added to the Thornton house | Every photo linked to that place shows it. Nothing is copied, so nothing needs updating. | Instant, free |
| 2 Re-match | Neighbor kid added and tagged in one photo | Unknown faces are re-matched, starting with the same batch, then the same place and period, then everything | Seconds to minutes, free |
| 3 Re-reason | Date range of the batch corrected | Claude re-evaluates photos whose `inputs_hash` changed and proposes new assertions. Locked fields are untouched. | Queued, rate-limited |

"I remembered something" flow: the note text is parsed by Claude into proposed record changes. The user confirms them on one screen. Levels 1 to 3 then run, and the batch screen lists the photos that changed. Each re-pass has a photo cap so one note cannot consume the day's Claude usage.

## 6. Privacy, auth and egress

> **Every query that lists, counts, serves or hands out photos uses `worker/src/visibility.ts`:** `notHidden(t)` for what members see, `notFlagged(t)` for anything that leaves the vault or goes to the AI, `isSensitive(t)` to mark thumbs for blurring (web: wrap them in `<Blur>` from `web/src/Sensitive.tsx`), and `unseenIds()` so a route that takes photo ids in its body treats a hidden id like an unknown one. All judge a back by its front.

- **Sign-in.** Cloudflare Access with an allow-list of family emails. The Worker verifies the Access JWT on every request and maps the email to a `users` row.
- **Inside the vault.** Every signed-in member can see every photo except hidden ones (below).
- **Egress** means a share link, an original download or an album export. The check runs at view time, so a changed preference or a revoked link takes effect immediately:

```
for each face in the photo with status confirmed or suggested:
    decision = per-photo override for that person, else the person's standing preference
               (set by the person, or by their steward if they have no account)
    never or deny -> BLOCKED
    ask me        -> PENDING, creates a request for that person
if nothing blocked or pending -> ALLOWED
```

- Suggested faces count as tagged, so an unreviewed match cannot leak a photo. Unidentified faces do not block.
- An album share link shows only the photos that are currently allowed.
- **Images.** The R2 bucket has no public access. The Worker streams images after the auth or share check. Share links serve the web-size copy unless download is allowed.
- **Share tokens** are 128-bit random values stored hashed, expiring after 30 days by default.
- **Uploads** require sign-in, or an upload key on `/u/*` (the folder uploader; Access bypass for that path only). A key can only add files to its one batch, as its maker; it is stored hashed, can be turned off, and dies with its maker's `users` row. The Worker accepts only JPEG, PNG and TIFF, checks the file signature and caps each file at 95 MB, because a Worker request body is capped at 100 MB and the homelab later puts the original back through the Worker in one request. The homelab treats uploaded files as untrusted input when decoding them.
- **Third parties.** Jev receives a 1024 px copy of each photo. Claude receives 1024 px copies and the names, birth years and relationships of the relevant people. Voice typing (#16, #25) sends the speaker's audio to the browser's speech service (Apple or Google), not to Recollect; photos are not sent. Nothing else leaves the homelab and Cloudflare. Family members should be told this.
- **Audit.** Tag changes, preference changes, share creation and downloads are logged.
- **Viewing and exports (lane J).** One check, `egressStates`/`checkEgress` in `worker/src/egress.ts`, guards every path: the in-app slideshow leaves out blocked photos; album exports (collage, contact sheet, PDF, built in the browser) get only allowed photos through `/img/export/:id` (re-checked per image), and pending ones are asked for, not included; gallery links never allow downloads. A downloaded original (in the app or through a link) is a copy with XMP embedded (JPEG APP1, PNG iTXt): caption, date, place (no GPS), confirmed or auto-tagged people whose egress allows it, keywords, provenance. TIFF downloads stay untouched; their details come from `/img/xmp/:id` as a sidecar. Originals in R2 are never rewritten. Download album / the selection tray's Download (#23) stream a zip (`/img/zip`, stored entries, `worker/src/zip.ts`) of those same copies after the same `checkEgress` download check per photo; left-out photos are only counted in its `README.txt`, a TIFF gets its `.xmp` beside it, and one zip holds at most 200 photos or about 2 GiB (more comes in parts). One audit row per zip lists the photo ids.
- **Visitor comments (lane Q, 0025).** A share's maker chooses whether visitors may comment (on for new links, off for links made before). A visitor types a name (shown as "Visitor: <name>", never matched to an account) and plain text on a photo the page shows now (egress `allowed`, so never a hidden, sensitive, blocked or waiting one) or on the whole album. Limits: the gallery form limits (10 posts a minute per IP), a name of 60 and a comment of 1000 characters, 200 live comments per link, a hidden honeypot box, control and text-direction characters stripped. Comments are not shown on the share page; members see them in the app beside their own, in a dotted plum "postmark" style. A photo comment the AI may read (`notFlagged`) queues a `parse_priors` job (payload `share_comment_id`, no new job kind); its people, place, dates and event become assertions with source `claude`, confidence 0.3 and `pending = 1` (nothing shows until a member accepts; a locked field is skipped), linked in `share_comment_facts`. A place or event links only to an existing record; a visitor's words never create one. Names are a "people named" fact on the photo and a link to a matching person record, never a face. A re-run of enrich does not supersede them. Removal is soft and audited: any member may remove one comment and its unconfirmed facts; dropping facts a member already confirmed, and removing all of a link's comments, is for the link's maker or an admin; Undo is for whoever removed them (or an admin). Any member may turn a link's comments off; only its maker or an admin turns them on. Claude reads at most 50 visitor comments a day per link and 300 in all; past that a comment is stored and a member can choose "Read it now". A removal calls off a read still waiting or running (its late result is refused) and Undo queues it again. 30 days after a removal the visitor's words are cleared (name, text, what was read, the parse job's payload and result, the quote in the facts' evidence) by the job poll, at most hourly; Undo ends then. The parse prompt treats the text as untrusted data.
- **Map.** No geocoding service and no map tiles: a family address sent to a geocoder, or tile requests around the family's places, would tell a third party where the family lives. Positions are typed in (copied from any maps app) and drawn as dots on a plain SVG; places without a position are listed.

- **Hidden photos (#17, migration 0016 `photos.hidden_by/hidden_at`).** Someone who decides for a person tagged in the photo (linked user or steward), or an admin, can hide it. A hidden photo is left out of every list, search, album, count, face queue and share target for everyone, and every `/api/photos/:id/*` route and `/img` answers 404 except to the one who hid it and admins, who find it on the Hidden photos page. Only they can unhide it. Hiding needs a tag someone else confirmed, so tagging yourself and then hiding does not work.
- **Sensitive photos (#20, `photos.sensitive_by/sensitive_at`).** Any member can flag one; only an admin clears it. It stays listed (list items carry `sensitive: true` and the app blurs the thumbnail until tapped).
- **Both block every egress path**: `egressStates`/`checkEgress` return `blocked` for a hidden or sensitive photo (or the back of one) whatever the people allow, so share pages, downloads and in-app original views refuse it, and no sharing request is created. Auto-galleries and feeds from other features skip them too (`notFlagged`).
- **The AI does not read hidden or sensitive photos.** No enrich job is made for one (queueing skips it, the job builder skips it, `/agent/enrich/context` leaves it out as a photo and as a neighbour, and the daemon skips what the context leaves out), and a note on one is saved but not read. Local face detection and matching on the homelab go on (nothing leaves).
- **Admin page (#29).** `/api/admin/users` (admins only) adds, changes and removes `users` rows. Removing a user deletes only that row and their email choices; what they added keeps their email as the author. Signing in also needs the Cloudflare Access allow policy, which stays a dashboard step.
- **Email (#18).** A scheduled run builds one digest per user with something new since their last (at most a week back) into `notify_outbox`, then hands waiting rows to the sender. No sender is configured yet: the log sender writes to the Worker log. The run needs a cron trigger in `wrangler.jsonc`.
- **Second backup (#19).** `recollectd.backup` on the homelab pulls `/agent/backup/*` nightly into `/media/storage/recollect/backup/` (see `docs/backup.md`). It copies every row and every original, hidden and "never" photos included: it is the owner's copy of the vault, not a share.

## 7. Storage

```
R2 (private)                         Homelab
originals/{photo_id}.{ext}           inbox/                 incoming scans
web/{photo_id}.webp                  work/{photo_id}/       analysis copies
thumb/{photo_id}.webp                state.db               embeddings, hashes, cache
sidecar/{photo_id}.json
incoming/{upload_id}.{ext}
restore/{restoration_id}/full.jpg|web.webp|thumb.webp
plain/web|thumb/{photo_id}.webp      the plain copies while a restoration is kept
view/{photo_id}.jpg                  viewable copy of a TIFF original
```

- The original is stored exactly as scanned. A local original is deleted only after the R2 copy's checksum is verified.
- The sidecar is a full metadata snapshot, rewritten on change. With originals and sidecars alone the archive is readable without the app.
- Files under `incoming/` are remote uploads waiting for the homelab. Each is deleted after its photo is ingested and the checksum is verified. A file that failed stays, so it can be tried again.
- Ingest is idempotent: the homelab makes the photo through `/agent/photos` with the upload's id, which finds an existing photo by sha256, so a re-run after a crash or a lost heartbeat returns the same photo instead of a second one.
- R2 is the only durable copy of the scans in the MVP. The prints remain the last-resort backup. A second backup target is parked issue 19.

## 8. Cost model

| Item | Per photo | 10,000 photos |
|---|---|---|
| Jev (2027 price) | about $0.0001 | about $1 to $2 once |
| R2 storage at about 5 MB per original | about $0.00008 per month | about $0.60 per month after the free 10 GB |
| Local ML, Claude Code | $0 | $0 (subscription, rate-limited) |
| Workers, D1, Access | $0 | within existing plan limits |

Figures for Jev tokens and file size are estimates to confirm in M0 and M3.

## 9. Decisions

| # | Decision | Reason |
|---|---|---|
| D1 | Ingest by watched folder | The scanner depends on a young community driver. A folder contract keeps the app independent of how files are produced. |
| D2 | Homelab polls a D1 job table | Proven in voygent-lite. No tunnel or inbound exposure. |
| D3 | Catalog in D1, files in R2, homelab is cache | One source of truth. Homelab disk is small. |
| D4 | Facts stored as assertions with provenance | Lets AI propose freely without overwriting people, and makes re-pass safe. |
| D5 | Identity from local embeddings plus confirmation | Free, private, and LLMs are not suited to identifying private individuals. |
| D6 | Cloudflare Access for sign-in | No custom auth code. |
| D7 | Python daemon, TypeScript Worker, React UI | Python for the ML libraries. Worker stack matches voygent-lite. |
| D8 | Jev is advisory and optional | Its image input is not production-grade. |
| D9 | Egress checked at view time, suggested faces count | Fails closed. |

## 10. Risks

| Risk | Mitigation |
|---|---|
| Community Linux backend is unreliable or scans poorly on this unit | First test scan worked. Calibration is slice MC. Review before updating the pinned commit. Fallback: vendor app on the Mac. |
| Jev image answers are weak on old black-and-white prints | Fixture test before use. Pipeline works without Jev. |
| Face matching is poor on small, blurry or decades-apart faces | Review is designed in. Galleries prefer samples near the photo's date. |
| Claude usage limits slow large batches | Queue with pause and resume. Chunks of 10. Re-pass caps. |
| Single storage provider | Sidecars and originals are portable. Second backup is parked issue 19. |
| Homelab disk is 80% full | Delete local originals after verified upload. Keep only 1024 px analysis copies. |
| Face model license is non-commercial | Fine for family use. Recorded here for any later change of purpose. |

## 11. Build order and rough effort

Estimates are unmeasured and assume Claude Code does the implementation in focused sessions.

| Slice | Effort |
|---|---|
| M0 Scan to vault | 1 to 2 days |
| M1 Batches with context | 1 day |
| M2 People | 2 to 3 days |
| M3 Enrichment | 2 to 3 days |
| M4 Albums and sharing | 2 days |
| M5 Re-pass | 1 to 2 days |
| MC Scanner calibration | 1 to 2 days, alongside M0 |
| MR Remote upload | 1 to 2 days, after M1 |

## 12. Proposed: chapters and context resolution

**Status:** proposal, 2026-12-21. Not in the MVP. Building it needs "override MVP lock: chapters and context resolution". Timeline and map views that would use it are parked issue 14.

### 12.1 Goal

Each batch description should be read against what the app already knows. Then "around 1980 at the green county house" gives a date range, a place, and the likely people, and every confirmation makes the next batch's guesses better. The archive grows three skeletons that hold each other up: people, places and chapters.

### 12.2 Model

| Entity | Holds | Status |
|---|---|---|
| People | The archivist is the anchor (`users.person_id`). Everyone else is linked by relationship. Birth years when known. | In the design (M2) |
| Places | Name, aliases ("the green county house", "Grandma's"), parent place, address and lat/lon when learned | In the design. Aliases are new. |
| Chapter | A place, a date range, and the people who lived there or were usually present. Example: "Thornton house, 1972–75: me, Mom, Dad, siblings". | New |
| Thread | A label grouping chapters into one line of a life: My childhood, My kids, Grandparents' house. Chapters in different threads can overlap. | New, label only |

New tables:

| Table | Holds |
|---|---|
| `place_aliases` | place, alias text (normalized for matching) |
| `chapters` | title, place, date range (earliest and latest bounds, each with precision), thread label, notes, status (proposed, confirmed) |
| `chapter_people` | chapter, person, role (resident, regular visitor), date range within the chapter when it differs |
| `batches.chapter_id` | the chapter a batch was resolved to, if any |

`relationships` also gets `sibling`, `child`, `grandparent` and `other` as stored types. Then "my siblings" can be recorded before the parents are entered. Derived relationships (shared parents) are computed and never stored twice.

Chapter dates are facts like any other. They are stored as assertions on the chapter (section 4.2), so a date a person confirmed is locked and AI only proposes changes to it.

A batch says where a print came from (the box or album it was scanned from) and gives every photo in it a starting guess. It does not decide what the photo belongs to. One photo can have people from several threads, sit in a chapter other than its batch's, and appear in any number of albums: people come from its faces, place, date and chapter are per-photo fields, and albums are many-to-many. A fact a person confirms on the photo always wins over the batch's guess (section 4.2), and a photo can be moved to another batch.

### 12.3 Resolution step (extends `parse_priors`)

The homelab job that parses batch context now receives a summary of the known graph: people with relationship to the anchor, places with aliases, and chapters with dates and people. It returns references to existing records where it can, and proposals for new ones where it cannot:

1. **People:** relative phrases ("me", "my siblings", "Mom") resolve through relationships to the anchor. If a group is not yet known, it stays as text ("my siblings", count unknown) until a face is named.
2. **Place:** the place phrase is matched against names and aliases. No match proposes a new skeleton place.
3. **Chapter:** place plus date phrase picks an existing chapter, or proposes a new one.
4. **Date:** "around 1980" becomes 1979–1981, clipped to the chapter's range. "The summer before I started school" uses the anchor's birth year when known.
5. **Priors:** the batch gets place, date range and the chapter's people as likely subjects, each a `batch_context` assertion with evidence ("chapter: Green County house 1978–84").

Proposals (new person, place, alias, chapter, changed chapter range) appear on one confirm screen in the batch view. Nothing becomes a record until the archivist confirms it. No LLM identifies anyone from a face: resolution works on text and the existing records only.

### 12.4 How it learns

| Signal | What it updates |
|---|---|
| A face is named and a relationship given | Person and relationship to the anchor. "My siblings" now resolves to those people in later batches. |
| A photo's date is confirmed (stamp, back, or by a person) | Proposes narrowing or widening the chapter's range. |
| A new person is confirmed in a chapter's photos | Proposes adding them to `chapter_people`. |
| A place alias is used and confirmed | Stored in `place_aliases`. |
| Birth year plus apparent age of an identified child | Date evidence for that photo (M3), the strongest clock in a family archive. |

Each update goes through the re-pass levels in section 5. Changing a chapter's range is a level 3 trigger for photos whose date came from that chapter.

### 12.5 Date evidence, strongest first

1. Printed date stamps and writing on backs.
2. Apparent age of identified people with known birth years, children especially.
3. Chapter range (where the family lived and who was present).
4. Neighboring scans in the same batch (prints fed together usually come from one roll).
5. Similar accepted photos (section 3.2).

### 12.6 Fit and effort

- Depends on M2 (people and relationships). M3 enrichment uses chapters as an input once they exist.
- Best built between M2 and M3: about 1 day for the tables, the extended resolution job and the confirm screen.
- Out of scope here: timeline and map views (issue 14), family tree and GEDCOM import (issue 11), automatic cross-batch inference from scene similarity (issue 12).
