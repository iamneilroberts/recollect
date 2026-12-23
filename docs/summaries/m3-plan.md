# M3 plan: enrichment (draft for Neil's approval)

_2026-12-22. Status: proposed. Nothing built yet._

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

## Data model (migration 0008)

- `assertions`: add `model`, `job_id` (METADATA H).
- `photos`: current best values for fast lists: `caption`, `category`, `date_lo`, `date_hi`, `place_text`, `enrich_status` (`none | queued | done | failed`), `enriched_at`, `enrich_inputs` (hash of what the last run saw), `pending_changes` (count).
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
