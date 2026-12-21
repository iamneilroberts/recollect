# M2 plan: People

_2026-12-21. Branch `m2-people`. SPEC §4 M2, DESIGN §3.2 and §4._

## Done when (SPEC)

After a person is confirmed in 5 photos the app suggests them in other photos of the same batch, the unidentified count drops as faces are named, and the queue sorts by unidentified count.

## Face check results (2026-12-21, 10 acceptance scans, `/media/storage/recollect/spike/`)

- InsightFace `buffalo_l` (2.2), ONNX Runtime CPU, detector at 640, on the 2048 px web copy: **16 faces in 10 photos**, none false. 03 (sign, no people) found 0. Detection score 0.81 to 0.89, one dark face 0.51.
- **1 to 2.4 s per photo** on this 4-core CPU. Models are 600 MB on disk.
- **Age estimates are wrong for children** (toddlers rated 43 and 52). Store the value, never show it, never use it for dates. Apparent age for dating is Claude's job in M3.
- Same-person cosine: likely pairs 0.45 to 0.63. Babies and toddlers cluster with each other (0.40 to 0.63), so a wrong baby suggestion is the expected failure. Suggestions are never auto-confirmed.
- **The 11 photos from before M1 all have rotation 0 and `rotation_source` NULL**, and 5 are sideways. The faces job must pick their rotation itself (below).

## Storage on the homelab

`RECOLLECT_DATA` (default `/media/storage/recollect`) holds `models/` (buffalo_l) and `faces.sqlite` (embeddings). The system drive is 82% full; nothing new goes there.

## D1: migration `0004_m2.sql`

```sql
CREATE TABLE people (
  id TEXT PRIMARY KEY,               -- ULID
  display_name TEXT NOT NULL,        -- 1..100 chars
  full_name TEXT,                    -- <= 200
  nicknames TEXT,                    -- JSON array of strings, <= 10 x 100
  relation_to_me TEXT,               -- free text, <= 100: "wife", "son", "sister", "Kat's mother"
  birth_year INTEGER, death_year INTEGER,   -- 1800..2100 or NULL
  notes TEXT,                        -- <= 2000
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
ALTER TABLE users ADD COLUMN person_id TEXT REFERENCES people(id);

CREATE TABLE faces (
  id TEXT PRIMARY KEY,               -- ULID made by the homelab (it keys the embedding)
  photo_id TEXT NOT NULL REFERENCES photos(id),
  x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,  -- 0..1 of the STORED image (before CSS rotation)
  det_score REAL NOT NULL,
  age_estimate REAL,                 -- stored, not shown (unreliable for children)
  status TEXT NOT NULL CHECK (status IN ('unknown','suggested','confirmed','ignored')),
  person_id TEXT REFERENCES people(id),  -- suggested or confirmed person; NULL for unknown/ignored
  match_score REAL,
  confirmed_by TEXT, confirmed_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK ((status IN ('suggested','confirmed')) = (person_id IS NOT NULL))
);
CREATE INDEX faces_photo ON faces (photo_id);
CREATE INDEX faces_person ON faces (person_id, status);
CREATE INDEX faces_status ON faces (status);

CREATE TABLE face_rejections (face_id TEXT NOT NULL, person_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (face_id, person_id));   -- "not this person": never suggested again for this face

ALTER TABLE photos ADD COLUMN faces_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE photos ADD COLUMN identified_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE photos ADD COLUMN unidentified_count INTEGER NOT NULL DEFAULT 0;  -- unknown + suggested
ALTER TABLE photos ADD COLUMN ignored_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE photos ADD COLUMN faces_at INTEGER;   -- NULL = detection not run yet
CREATE INDEX photos_unidentified ON photos (unidentified_count);

-- queue detection for every photo already in the vault
INSERT INTO jobs (id, kind, status, payload, created_at, updated_at)
SELECT 'faces-' || id, 'faces', 'queued', json_object('photo_id', id), CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000
FROM photos WHERE status = 'ready';
```

Counts are recomputed by the Worker for every photo a change touches (one UPDATE with subqueries). Discarded photos and backs keep faces but are left out of the queue.

## Jobs

Kinds become `parse_priors`, `faces`, `match`. The Claude usage pause applies only to `parse_priors`: while paused the runner still claims `faces` and `match`.

**`faces`** (one per photo; payload `{photo_id}`). Queued: on `complete` (new scans), by the migration (existing photos), and when a person changes a photo's rotation. No duplicate while one for that photo is queued.

1. Homelab: `GET /agent/photos/:id` → `{id, rotation, rotation_source, copies_v}`, then `GET /agent/photos/:id/web` (streams the 2048 px web copy).
2. Rotation to detect in: `rotation_source` set → use `rotation`. NULL → run detection in all 4 orientations and pick the best with the M1 rule (sum of scores ≥ 0.7; best ≥ 0.9 and ≥ 1.5× runner-up; else 0); report it.
3. Detect, embed, convert boxes back to stored-image 0..1 coordinates, give each face a ULID, save embeddings in `faces.sqlite`.
4. Match the new faces (below) and post the result:
   `{faces: [{id, x, y, w, h, det_score, age_estimate, person_id|null, match_score|null}], rotation: 0|90|180|270|null}`.
5. Worker: replaces the photo's `unknown` and `suggested` faces with the new list (`person_id` set → `suggested`), **keeps `confirmed` and `ignored` faces** and drops any new face whose box overlaps a kept one (IoU ≥ 0.5), sets `rotation`/`rotation_source='auto'` only if `rotation_source` is still NULL, sets `faces_at`, recomputes counts.

**`match`** (payload `{}`). Queued when a person confirms, names, rejects, un-confirms, or merges faces, unless a `match` job is already queued.

1. Homelab: `GET /agent/faces/labels` → `{confirmed: [{face_id, person_id}], rejected: [{face_id, person_id}], open: [face_id...]}` (open = unknown or suggested).
2. For each open face: score per person = best cosine against that person's confirmed embeddings; skip rejected pairs; suggest the best person if score ≥ `SUGGEST_T` (start 0.40, in config).
3. Post `{updates: [{face_id, person_id|null, match_score|null}]}`. Worker applies only to faces still `unknown`/`suggested` (status follows `person_id`), recomputes counts.

Embeddings never leave the homelab. Faces in the job result carry boxes and scores only.

## Worker routes

Agent (existing auth):
- `GET /agent/photos/:id`, `GET /agent/photos/:id/web`, `GET /agent/faces/labels`
- `POST /agent/jobs/:id/result` validates and applies `faces` and `match` results (existing claim-token rules).

Browser:
- `GET /api/photos/:id` adds `faces: [{id, x, y, w, h, status, person_id, person_name, match_score}]` and the four counts. List routes (`/api/photos`, batch photos) add the four counts.
- `GET /api/people` → `[{id, display_name, relation_to_me, birth_year, confirmed_count, suggested_count, cover: {photo_id, copies_v, rotation, x, y, w, h} | null}]` sorted by name.
- `POST /api/people`, `PATCH /api/people/:id`, `GET /api/people/:id` (record + confirmed faces + suggested faces, each with photo info for a crop).
- `POST /api/faces/:id` body one of:
  `{action:"confirm", person_id}` · `{action:"new_person", person:{display_name, relation_to_me?, birth_year?}}` · `{action:"reject"}` (records a rejection of the current suggestion, face → unknown) · `{action:"ignore"}` · `{action:"unignore"}` · `{action:"clear"}` (confirmed → unknown).
- `POST /api/faces/bulk` `{face_ids: [..≤500], action: "confirm"|"reject"}`: confirm accepts each face's current suggestion; reject rejects it.
- `GET /api/review` → photos (ready, not discarded, not a back) with `unidentified_count > 0`, sorted by `unidentified_count DESC, ready_at DESC`, plus totals.
- `PATCH /api/users/me` `{person_id|null}` links the signed-in account to a person ("This is me"). Admin `PATCH /api/users/:email` `{person_id}` links another member.
- Rotation change via `PATCH /api/photos/:id` queues a `faces` job.

Every face change by a person sets `confirmed_by`/`confirmed_at` where relevant, recomputes counts, and queues `match`.

## recollectd

- `config.py`: `RECOLLECT_DATA` (default `/media/storage/recollect`), `SUGGEST_T`.
- `faces.py`: lazy model load (`FaceAnalysis("buffalo_l", root=DATA/models)`, CPU, det 640), `detect(img_bgr, rotation_source, rotation) -> (rotation_used, faces)`, box mapping back to stored coordinates, `faces.sqlite` (face_id, photo_id, model, embedding float32 blob, created_at).
- `match.py`: `suggest(open_ids, confirmed, rejected, store, t) -> updates` with numpy.
- `jobs.py`: dispatch by kind; usage pause only for `parse_priors`.
- Dependencies: `insightface`, `onnxruntime` (check Python 3.12 builds; the face check used 3.13).
- Tests use a fake detector and fixed embeddings. One real-model test runs only when the model files exist.

## UI

- Nav: Gallery · Batches · **People** · **Review**.
- **Photo view** (from Gallery, batch strip, Review): image and face boxes sit in one container that gets the CSS rotation, so stored-coordinate boxes line up. Box colors: confirmed green with name, suggested amber "Kat?", unknown white, ignored hidden (toggle). Counts line: "2 named · 1 unknown". Tap a face → sheet:
  - suggestion: **Yes, Kat** / **No**
  - pick an existing person (searchable list, most-used first)
  - **New person**: name, who they are to you (suggestions: wife, husband, son, daughter, mother, father, sister, brother, grandmother, grandfather, aunt, uncle, cousin, friend), birth year (optional)
  - **Not family / ignore**
- **Face crops** everywhere (people list, person page, sheet) are CSS crops of the web copy (`/img/web/:id?v=`), rotated to match the photo. No new images are stored.
- **People**: list with cover crop, name, relation, counts. **Person page**: edit fields, "This is me" (links your account), confirmed photos, and "Is this Kat?" grid of suggested faces with select / Select all → **Confirm** / **Not Kat**.
- **Review**: photos sorted by unidentified count, each with its counts; tap → photo view; after the last face on a photo is handled, offer **Next photo**.
- Gallery and batch thumbnails get a small badge when a photo has unidentified faces.

## Out of M2 (by SPEC or deferred)

- Relationships table, parents/spouses graph, chapters (DESIGN §12, needs override).
- Lower thresholds for people named in batch priors, and date-aware matching (prefer samples within 10 years; exclude people not born yet): need per-photo dates (M3) and person links in priors (§12).
- Unknown-face groups ("this person appears in 14 photos") are parked issue 9.
- Whole-image embeddings for similar photos (OpenCLIP) move to M3, where they are used.

## Acceptance

1. Migration applied; faces jobs drain; every existing photo has `faces_at`; 5 sideways old photos get an upright `auto` rotation.
2. On Neil's phone: name one person in 5 photos → suggestions appear for them in other photos of Kat 90s.
3. Unidentified count drops as faces are named; Review sorts by unidentified count.
4. Reject a wrong suggestion → it does not come back after the next match.
5. A new scan gets faces within about a minute of appearing.
