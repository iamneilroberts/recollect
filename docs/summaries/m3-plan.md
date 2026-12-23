# M3 plan: enrichment (draft for Neil's approval)

_2026-12-22. Status: approved by Neil (four decisions as recommended). Step 0 spike done; build contract below._

## Goal (SPEC §4 M3)

Every photo gets category, caption, description, date range, place, event, tags, and transcribed text (on the print and on its back), each as a suggestion with source, confidence and evidence. Accepting or editing a field locks it. **Done when:** a 30-photo batch finishes with category, caption, date range and place on every photo with no per-photo typing, and an edited field is unchanged after the batch is re-processed.

Neil's addition (2026-12-22): photos can be **re-processed later** when the archive knows more (people, dates, places), and **changes to values already shown wait for his confirmation**.

## What exists to build on

- `claude -p` runner with JSON schema, one repair turn, usage-limit pause: `recollectd/priors.py`, `jobs.py`.
- Job queue with claim/heartbeat/result: `worker/src/jobs.ts`.
- Assertions table (source, confidence, evidence, status, locked, inputs_hash). Batch priors and photo notes already write people/place/date/event assertions; typed captions are locked `user` assertions.
- Faces with confirmed names; people with birth years; `photoYears` for the best date.
- Back of photo link (`photos.back_of`).
- Not there yet: places/events tables, image (CLIP) embeddings for "similar photos", any Jev code, a 1024 px analysis copy, a resolved "best value" per field.

## Decisions (recommended defaults; Neil to confirm)

1. **Claude first, Jev second.** Build M3 with Claude answering every field (the design requires the pipeline to work with Jev off). Add Jev's quick questions (category, color type, indoor/outdoor, date stamp, is-a-back) as a follow-up step once the black-and-white and date-stamp fixture check (SPEC §7 item 5) is done. Jev is ~$0.0001/photo; it mainly saves Claude effort, not correctness.
2. **Images reach Claude by file.** The homelab writes 1024 px JPEGs of each photo (and its back) into a temp folder and runs `claude -p` with only the Read tool, limited to that folder. Step 0 is a one-photo spike to confirm this works and to time it.
3. **Chunks of ~10 photos per Claude call, Sonnet,** one call at a time, in scan order so neighbours give each other context. One short reconcile call per batch makes dates, places and events consistent across the batch. ~30 calls for 300 photos, on the subscription (no per-photo cost).
4. **"Similar photos" = neighbours, for now.** Context comes from the photos scanned next to it, photos sharing confirmed people, and the batch's accepted values. Image-embedding similarity (CLIP) is left for later (#12).
5. **Place and event stay text in M3.** Place is `{name, city, state, country}` like batch priors. Place and event records (with addresses) arrive with M5, which needs them ("add the street address to the Thornton house").
6. **Identity rule kept.** Claude gets the names of confirmed faces and their positions; it never names a face itself. It may describe "a toddler" or "two adults".

## Step 0 spike results (2026-12-22)

Script: scratchpad `m3spike/spike.py` (copied into the recollectd builder's brief). `claude -p --model sonnet --tools Read --permission-mode dontAsk`, run with cwd = a temp folder of 1024 px JPEGs (rotated as shown), `--json-schema`, minimal env (`priors._env`).

- **One photo + its back** ("Tanya and kids" #3): 7.5 s, 4 turns. Read both images. Transcribed the back ("Tanya 1-97"), dated it Jan 1997 with that evidence and checked it against Tanya's birth year (1980 → about 16, fits). Place null with a stated reason. Equivalent API cost $0.026.
- **Chunk of 10** (same batch, 1 back, 3 named faces): 23.5 s, 13 turns, 3,555 output tokens, equivalent $0.087 (on the subscription: no bill, uses quota). Good captions and categories.
- **Prompt fixes found:** (1) dates were null on 9/10 because the prompt said "null rather than guess"; M3 needs a range on every photo, so the prompt must always estimate from era clues (clothing, print format and border, film colour, hairstyles) with evidence, using a wide range and low confidence when unsure; null only for a document with no clues. (2) Supplied face names were not used in captions; the prompt must say to use them. (3) Face boxes must be given in the displayed (rotated) orientation, as left/middle/right and top/middle/bottom.
- Throughput: ~2.5 s per photo → 300 photos ≈ 13 minutes of Claude time in 30 calls.

## Changes to the plan from the spike and contract work

- **No best-value columns on `photos`.** Lists resolve shown values from assertions at read time (cheap at this scale); this avoids keeping copies in sync from many code paths.
- **"Could learn more" is a flag** (`photos.enrich_stale`), set where inputs change (batch priors, photo note, a face confirmed or renamed on the photo, a person's name or birth year), instead of recomputing input hashes.
- **Debounced queueing without timers:** photos are marked `enrich_status='queued'`; when the homelab asks for work, the Worker turns queued photos into `enrich` jobs of up to 10 per batch, once the batch has 10 waiting or no new scan for 2 minutes.
- **Batch reconcile call deferred.** Neighbour context covers consistency for now; add the reconcile call only if the acceptance run shows inconsistent dates or places within a batch.

## Data model (migration 0008)

- `assertions`: add `model TEXT`, `job_id TEXT`, `pending INTEGER NOT NULL DEFAULT 0` (1 = a re-run value held for confirmation; never shown, never wins).
- `photos`: add `enrich_status TEXT` (`NULL` = never queued, `queued`, `running`, `done`, `failed`), `enriched_at INTEGER`, `enrich_stale INTEGER NOT NULL DEFAULT 0`.
- The migration marks every ready, non-discarded front photo `enrich_status = 'queued'` (backfill).
- Fields written by Claude: `category`, `caption`, `description`, `date_earliest`, `date_latest`, `date_precision`, `place`, `setting`, `scene`, `occasion`, `event`, `tags`, `visible_text`, `back_text`, `color_type`, `has_date_stamp`, `open_questions` (stored only).

## Resolution and confirmation rules

- Best value per field: locked wins; else source rank (user > batch context > rule > face match > claude > jev); then confidence; then newest. Copied to the `photos` row.
- **First run:** a field with no shown value gets Claude's suggestion straight away, marked "AI" in the photo view. This meets "no per-photo typing".
- **Re-run:** if a field already shows a value (from any source) and Claude now says something different, the new value is held as a **pending change**, not applied. It appears in **Review → Changes to check**, with old → new and Claude's evidence. **Accept** applies and locks it; **Keep** rejects it.
- Locked fields are never re-asked. Captions you typed are never touched.
- Accepting or editing any field in the photo view locks it.

## Re-processing (Neil's request)

- **What it sees:** each run records a hash of its inputs: batch context, photo note, confirmed people (names, birth years), and best dates and places of neighbouring photos.
- **"Could learn more":** when those inputs change (new person named, birth year added, batch context edited, note added), the photo is flagged. Review shows "N photos have new information since they were checked".
- **Re-check, by hand:** a **Re-check** button on a photo, on a batch, and on a selection (Select → Re-check). Re-checks are queued and run when the homelab has Claude capacity.
- **No automatic re-runs in M3** (they would spend the Claude subscription without asking). An automatic idle-time sweep can be added later.
- M5 then adds notes on people, places and events that flag exactly the photos they affect.

## Jobs and endpoints

- Job kind `enrich`: payload `{photo_ids: [...≤10], batch_id, reason: first|recheck}`; queued on photo complete (debounced per batch: a chunk is queued after 10 new photos or 2 minutes of no new scans), and by Re-check.
- `GET /agent/enrich/context?ids=…`: per photo: rotation, copies, back id, batch context and priors, note, confirmed faces with names and boxes, people (name, relation, birth year), neighbour photos' accepted values.
- Result: per photo, per field `{value, confidence, evidence[]}`; validated in the Worker (strict keys, lengths, ISO dates, enums); applied by the resolution rules above.
- Browser: `PATCH /api/photos/:id/fields` (accept or edit a field → locked user assertion); `POST /api/enrich` `{photo_ids | batch_id}` (re-check); `GET /api/changes` and `POST /api/changes/:id` (accept/keep).

## UI

- **Photo view:** a "Details" card: caption, date, place, event, category, description, tags, text on the print, text on the back. Each shows its source (AI / batch / you). Tap to edit (locks), or ✓ to accept an AI value (locks). Status line: "Checked Dec 22 · Re-check".
- **Gallery / batch grid:** caption and date under each thumbnail; a small marker on photos not yet enriched.
- **Review:** "Changes to check" (old → new, Accept / Keep, Accept all for a batch) and "N photos could learn more → Re-check".

## Steps and effort

0. Spike: one photo + back through `claude -p` with Read on a temp folder; check image reading, JSON, time per chunk. (~1 h)
1. Migration 0008, resolution function, enrich result validate/apply, Worker tests. (~0.5 day)
2. recollectd: `enrich` job (fetch context, 1024 px copies, prompt, schema, repair turn, usage pause), tests. (~0.5 day)
3. Queueing on ingest (debounced chunks), Re-check routes, inputs hash and "could learn more". (~0.5 day)
4. UI: Details card with accept/edit, grid captions, Changes to check, Re-check buttons. (~0.5–1 day)
5. Deploy (backup, migration, Worker, recollectd restart), backfill the existing photos (~300 → ~30 Claude calls), then the acceptance run on a 30-photo batch.

Total: about 2.5–3 days of work.

## Acceptance

- A fresh 30-photo batch: every photo has category, caption, date range and place, with no typing.
- Edit one field; re-process the batch; the edited field is unchanged.
- Re-check after adding a birth year: changed values appear in Changes to check and are applied only when accepted.

## Build contract (shared by the Worker, homelab and web builders)

### Fields Claude may write (anything else is refused)

| field | value |
|---|---|
| `category` | one of: candid people, posed group, portrait, baby or child, event, scenery, building, vehicle, pet or animal, document or other |
| `caption` | string ≤ 300, one sentence |
| `description` | string ≤ 1200 |
| `date_earliest`, `date_latest` | ISO `YYYY-MM-DD`, real dates; both or neither; earliest ≤ latest |
| `date_precision` | one of: day, month, season, year, range, decade |
| `place` | `{name, city, state, country}`, each string ≤ 200 or null, at least one non-null (same shape as batch priors) |
| `event` | string ≤ 200 |
| `occasion` | one of: Christmas, Easter, Thanksgiving, birthday, wedding, graduation, vacation, reunion, funeral, holiday other, none |
| `setting` | indoor or outdoor |
| `scene` | string ≤ 100 |
| `tags` | array ≤ 20 of strings ≤ 50 |
| `visible_text` | string ≤ 2000 |
| `back_text` | string ≤ 2000 (only when a back image was given) |
| `color_type` | one of: black-and-white, toned, hand-tinted, color |
| `has_date_stamp` | boolean |
| `open_questions` | array ≤ 5 of strings ≤ 300 (stored, shown as "Questions") |

Each field value arrives as `{"value": V, "confidence": 0..1, "evidence": [string ≤ 300, ≤ 5 items]}`. A missing field or `value: null` means no opinion.

### Job and endpoints

- Job kind `enrich`, payload `{"photo_ids": [1..10 ids], "batch_id": "..."}`. Created by the Worker in `/agent/jobs/next` (materialize step) when `enrich` is among the requested kinds. When a job is created its photos go `queued → running`; a failed-for-good job puts them back to `failed`.
- `GET /agent/enrich/context?ids=<comma list ≤ 10>` (agent auth) returns:
```json
{
  "batches": {"<batch_id>": {"title": "...", "context": "...", "priors": {...} | null}},
  "people": [{"name": "...", "relation": "...|null", "birth_year": 1980, "death_year": null}],
  "photos": [{
    "id": "...", "batch_id": "...", "seq": 3, "rotation": 0, "copies_v": 1,
    "back": {"id": "...", "rotation": 0, "copies_v": 1} | null,
    "note": "...|null",
    "known": {"<field>": {"value": V, "source": "user|batch_context|claude|...", "locked": true}},
    "named_faces": [{"name": "...", "x": 0.1, "y": 0.2, "w": 0.1, "h": 0.1}]
  }],
  "neighbours": [{"id": "...", "seq": 2, "caption": "...|null", "date_earliest": "...|null", "date_latest": "...|null", "place": {...}|null, "event": "...|null"}]
}
```
  `known` holds the current shown value of each field (people, place, date_earliest, date_latest, event, caption, …). `people` lists everyone with a confirmed face in these photos plus people named in their batches' priors that match a person record by name. `neighbours` are up to 6 photos of the same batch nearest by `seq` that are not in this chunk, with their shown values. Face boxes are 0..1 of the stored image; the homelab converts them for the displayed orientation.
- Result body (`POST /agent/jobs/:id/result`):
```json
{"model": "sonnet", "photos": [{"id": "...", "fields": {"<field>": {"value": V, "confidence": 0.8, "evidence": ["..."]}}}]}
```
  Every id must be in the job's payload. The Worker validates strictly (unknown field or key → 422).

### Apply rules (Worker)

For each photo and field in the result:
1. If the photo has a locked, non-superseded, non-rejected assertion for the field: skip.
2. Old `claude` assertions for this field that are not locked: mark `superseded` (pending ones too).
3. Compute the field's shown value now (resolution: locked > source rank user, batch_context, rule, face_match, claude, jev > confidence > newest; ignoring `pending = 1`, rejected and superseded).
4. Insert the new assertion: source `claude`, status `proposed`, confidence, evidence, `model`, `job_id`, and `pending`:
   - `pending = 0` if there is no shown value, or the shown value came from a `claude` assertion that was never accepted and the field is free text (caption, description, tags, visible_text, back_text, scene, open_questions), or the new value is a **refinement**: a date range inside the shown range, or a place whose non-null parts agree with the shown place;
   - `pending = 1` otherwise when the new value differs from the shown value (dates: not inside; place: a non-null part differs; other fields: not equal).
   - If the new value equals the shown value: insert with `pending = 0` (it supports the shown value).
5. Set `photos.enrich_status = 'done'`, `enriched_at = now`, `enrich_stale = 0`.

Accept a pending change: that assertion → `pending = 0`, `status = 'accepted'`, `locked = 1`; other non-locked assertions for the field stay as they are (the locked one wins). Keep: → `status = 'rejected'`, `pending = 0`. Editing a field in the UI writes a `user` assertion, `locked = 1`, `status = 'accepted'`, and marks earlier `user` assertions for that field superseded. Accepting a shown AI value: that assertion → `locked = 1`, `status = 'accepted'`.

### Browser endpoints

- `GET /api/photos/:id` also returns `shown: {field: {value, source, locked, assertion_id, confidence, evidence}}` and `pending: [{assertion_id, field, value, evidence, current}]` and `enrich: {status, enriched_at, stale}`.
- `GET /api/photos` and `GET /api/batches/:id/photos` items gain `caption` (shown) and `date_label` ("1997", "1990–1999", or null) and `enrich_status`.
- `PATCH /api/photos/:id/fields` body `{"field": f, "value": V}` (edit → locked user) or `{"field": f, "accept": assertion_id}` (lock a shown AI value). Same field rules and validation as Claude's, plus `caption` stays editable through the existing caption PATCH.
- `POST /api/enrich` body `{"photo_ids": [...]} | {"batch_id": "..."} | {"stale": true}` → those photos (ready, not discarded, fronts only; `stale` = every photo with `enrich_stale = 1`) get `enrich_status = 'queued'` (max 500 ids). Returns `{queued: n}`.
- `GET /api/changes?batch_id=` → `{changes: [{assertion_id, photo_id, field, value, evidence, confidence, current: {value, source} | null, photo: {id, copies_v, rotation}}], stale: n}` (stale = photos with `enrich_stale = 1`).
- `POST /api/changes` body `{"assertion_ids": [...], "action": "accept" | "keep"}` → `{changed: n}`.

### Homelab (`recollectd`)

- Add `enrich` to `KINDS` (it is a Claude kind: not claimed during a usage pause).
- `enrich_job(payload)`: GET context; download web copies (front and back) to a fresh temp folder under `/media/storage/recollect/enrich-tmp/`, rotate as shown, 1024 px JPEG q85; build the prompt (system rules + JSON stdin); `claude -p --model sonnet --tools Read --permission-mode dontAsk` with cwd = the temp folder, `--json-schema`, `--output-format json`, `--no-session-persistence`, `--setting-sources ""`, `--strict-mcp-config`, env from `priors._env()`; timeout 900 s; validate locally with the same rules as the Worker; one repair turn on invalid output; delete the temp folder; post the result. `UsageLimit` → pause, as for `parse_priors`.
- Prompt rules: never identify anyone from a face; use the supplied names for the named faces (positions given as left/middle/right, top/middle/bottom of the displayed photo); describing apparent age is fine; always give a date range with evidence, estimating from era clues when nothing else (a wide range with low confidence is right; null only for a document with no clues); use the batch's place unless the photo contradicts it; give evidence for every date and place; transcribe backs exactly; keep known locked values (do not contradict them); output only the fields listed.
