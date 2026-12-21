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
  match_basis TEXT,                  -- JSON {sample_face_id, sample_year, age_then, similarity} for suggestions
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

## Time-aware matching (Neil, 2026-12-21)

Faces change most in infancy and least in adulthood. A person's gallery is every confirmed face of theirs, each tied to the time of its photo, so a new face only has to look like the **nearest-in-time** sample: a 2-year-old matches the 1- and 3-year-old samples, which matched the earlier ones. The chain grows as more photos are confirmed.

**Photo time.** A photo's date range is the current best `date_earliest`/`date_latest` assertion (status not superseded or rejected; locked first, then source rank user > batch_context > rule > face_match > claude > jev, then confidence, then newest). Years only: `year_lo`, `year_hi`; `date_locked` is whether the winning assertion is locked. Mid-year `t = (year_lo + year_hi) / 2`. Unknown dates → `t = null`.

**Time gap between a face f and a confirmed sample s of person P:**
- both `t` known and P has `birth_year` b: log-age gap `g = |ln((max(0, t_f − b) + 1) / (max(0, t_s − b) + 1))|`. Age 1 vs 3 → 0.69; age 30 vs 40 → 0.28.
- both `t` known, no birth year: `g = |t_f − t_s| / 10`.
- either unknown: `g = 0.5` (a neutral middle value).

**Score.** `adjusted = cosine(f, s) − 0.05 × min(g, 2)`. The person's score is the best `adjusted` over their samples. Not-yet-born or already-died at the photo's date (by more than 1 year, using `year_hi < birth_year − 1` or `year_lo > death_year + 1`) subtracts 0.15, or excludes the person outright when `date_locked`. Suggest the best person when their score ≥ `SUGGEST_T` (0.40). Rejected pairs are skipped.

**Why it is shown.** Each suggestion stores `match_basis = {sample_face_id, sample_year, age_then, similarity}` (`sample_year` and `age_then` describe the sample photo: its mid-year and the person's age in it) so the UI can say "Kat? Looks like her 1994 photo (age 2)".

**What re-runs matching.** Any face change by a person, a person's birth or death year changing, batch priors changing, and photos moving between batches all queue a `match` job.

**Person timeline.** The person page lists confirmed faces sorted by photo time, labeled with year and, when the birth year is known, age. This is how you see a face evolve from infancy to adult.

## Jobs

Kinds become `parse_priors`, `faces`, `match`. The Claude usage pause applies only to `parse_priors`: while paused the runner still claims `faces` and `match`.

**`faces`** (one per photo; payload `{photo_id}`). Queued: on `complete` (new scans), by the migration (existing photos), and when a person changes a photo's rotation. No duplicate while one for that photo is queued.

1. Homelab: `GET /agent/photos/:id` → `{id, rotation, rotation_source, copies_v, year_lo, year_hi, date_locked}`, then `GET /agent/photos/:id/web` (streams the 2048 px web copy).
2. Rotation to detect in: `rotation_source` set → use `rotation`. NULL → run detection in all 4 orientations and pick the best with the M1 rule (sum of scores ≥ 0.7; best ≥ 0.9 and ≥ 1.5× runner-up; else 0); report it.
3. Detect, embed, convert boxes back to stored-image 0..1 coordinates, give each face a ULID, save embeddings in `faces.sqlite`.
4. Match the new faces (below) and post the result:
   `{faces: [{id, x, y, w, h, det_score, age_estimate, person_id|null, match_score|null, match_basis|null}], rotation: 0|90|180|270|null}`.
5. Worker: replaces the photo's `unknown` and `suggested` faces with the new list (`person_id` set → `suggested`), **keeps `confirmed` and `ignored` faces** and drops any new face whose box overlaps a kept one (IoU ≥ 0.5), sets `rotation`/`rotation_source='auto'` only if `rotation_source` is still NULL, sets `faces_at`, recomputes counts.

**`match`** (payload `{}`). Queued by the triggers in "What re-runs matching" above, unless a `match` job is already queued.

1. Homelab: `GET /agent/faces/labels` → `{people: [{id, birth_year, death_year}], confirmed: [{face_id, person_id, year_lo, year_hi}], rejected: [{face_id, person_id}], open: [{face_id, year_lo, year_hi, date_locked}]}` (open = unknown or suggested faces on ready photos). The `faces` job fetches it too, to match new faces.
2. For each open face: score each person by the time-aware rule above; suggest the best if ≥ `SUGGEST_T` (start 0.40, in config).
3. Post `{updates: [{face_id, person_id|null, match_score|null, match_basis|null}]}`. Worker applies only to faces still `unknown`/`suggested` (status follows `person_id`), recomputes counts.

Embeddings never leave the homelab. Faces in the job result carry boxes and scores only.

## Worker routes

Agent (existing auth):
- `GET /agent/photos/:id`, `GET /agent/photos/:id/web`, `GET /agent/faces/labels`
- `POST /agent/jobs/:id/result` validates and applies `faces` and `match` results (existing claim-token rules).

Browser:
- `GET /api/photos/:id` adds `faces: [{id, x, y, w, h, status, person_id, person_name, match_score, match_basis}]`, `year_lo`, `year_hi`, and the four counts. List routes (`/api/photos`, batch photos) add the four counts.
- `GET /api/people` → `[{id, display_name, relation_to_me, birth_year, confirmed_count, suggested_count, cover: {photo_id, copies_v, rotation, x, y, w, h} | null}]` sorted by name.
- `POST /api/people`, `PATCH /api/people/:id`, `GET /api/people/:id` → record + `confirmed` faces sorted by photo time (each `{face_id, photo_id, copies_v, rotation, x, y, w, h, year_lo, year_hi}`) + `suggested` faces (same shape plus `match_score`, `match_basis`).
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
- Lower thresholds for people named in batch priors: needs person links in priors (§12). Better per-photo dates arrive in M3 and improve time-aware matching without code changes.
- Unknown-face groups ("this person appears in 14 photos") are parked issue 9.
- Whole-image embeddings for similar photos (OpenCLIP) move to M3, where they are used.

## Acceptance

1. Migration applied; faces jobs drain; every existing photo has `faces_at`; 5 sideways old photos get an upright `auto` rotation.
2. On Neil's phone: name one person in 5 photos → suggestions appear for them in other photos of Kat 90s.
3. Unidentified count drops as faces are named; Review sorts by unidentified count.
4. Reject a wrong suggestion → it does not come back after the next match.
6. The person page shows confirmed faces in time order with year and age; a suggestion says which earlier photo it looks like.
5. A new scan gets faces within about a minute of appearing.
