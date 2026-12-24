# Recollect: Product Spec

**Status:** v1.0, MVP **locked** 2026-12-18. See section 9.

## 1. Purpose

Turn a large collection of family prints (early 1900s to early 2010s) into a private, well-documented digital archive. The prints carry no metadata, so the app builds it: who, when, where and what. It starts from whatever the person scanning remembers and improves as the family adds knowledge.

## 2. Users

| Role | Can do |
|---|---|
| Archivist (admin) | Scan, give batch context, review suggestions, manage people and places, manage members |
| Family member | Sign in, browse, upload scans into a batch, name faces, correct facts, add memories, control sharing of photos they are in |
| Outside viewer | See only what a share link exposes. No account. |

## 3. Principles

1. **Cheapest capable tool first.** Code, then local ML, then Jev, then Claude Code. Target marginal cost: under $0.01 per photo.
2. **Every fact has a source and a confidence.** A fact a person confirmed is never overwritten by AI.
3. **Knowledge lives on entities.** People, places and events are stored once and photos link to them. Fixing an entity fixes every linked photo.
4. **Originals are immutable.** Edits are metadata or derivatives.
5. **People in a photo decide whether it leaves the vault.**
6. **The archive outlives the app.** Originals plus a JSON sidecar per photo sit in plain object storage.

## 4. MVP scope

Nine slices. M0 to M5 are built in order and each is usable on its own. MC, MR and ME were added by override.

### M0. Scan to vault

- A scan file saved into the homelab inbox folder is stored as an original in private cloud storage and shows as a thumbnail in the web gallery within 60 seconds.
- The web app requires sign-in. Only allow-listed family emails get in.
- **Done when:** 10 prints fed in a row all appear in the gallery on a second device, and a signed-out request for any image is refused.

### M1. Batches with context

- Create a batch with a title, free-text context, and a note on where the prints physically came from.
- "Start scanning" makes it the active batch. New scans join it and appear in a live strip.
- On the latest scan: mark as the back of the previous photo, rotate, or discard.
- The context text is parsed into batch priors (likely people, place, date range, event) that the archivist can correct.
- **Done when:** the context "me and my siblings at the house we lived in from 1972 to 1975 in Thornton, Arizona" yields priors with the right people, place and date range, and every photo in the batch starts with them.

- Added by override, 2026-12-21: move photos between batches, one at a time or several at once. A back moves with its front. A moved photo takes the new batch's priors in place of the old batch's; fields a person locked stay as they are.
- Added by override, 2026-12-22: a note about one photo, typed on the latest-scan card or in the photo view. The homelab reads it like batch context into people, place, dates and event for that photo. These outrank the batch's priors and never touch a locked field. Clearing or changing the note removes the facts read from the old note. In the photo view, swipe left or right for the next or previous photo of the list it was opened from.

### M2. People

- Faces are detected and embedded on the homelab. Each face is unknown, suggested, confirmed, or ignored (not family, background).
- Name a face as a new or existing person. Confirm or reject suggestions one at a time or in bulk.
- Every photo shows counts: identified, unidentified, ignored. A queue lists photos that still have unidentified faces.
- Confirming a face re-runs matching for unknown faces. This is local and free.
- A family member's account links to their person record.
- **Done when:** after a person is confirmed in 5 photos the app suggests them in other photos of the same batch, the unidentified count drops as faces are named, and the queue sorts by unidentified count.

- Added by override, 2026-12-22: tag a person where no face was detected. Tap the photo to place a box, resize it, and name it. A placed box is always named, counts as identified, shows on the person's timeline, and is not used as a matching sample (it has no embedding). "Not this person" removes it.
- Added by override, 2026-12-22: change a wrong person tag. A named face can be renamed to an existing or new person. The old person is recorded as "not this face".
- Added by override, 2026-12-22 (issue #27): confidence-controlled auto-tagging. An admin turns it on and sets a level with a slider that shows how many faces it would tag. A suggestion becomes an auto-tag (status 'auto') when its score reaches the level, it beats the next person by at least 0.05, and the person has at least 3 named detected faces. Auto-tags are reviewed by person (reject the wrong ones, confirm the rest), are not counted as named, and are never used as matching samples.

### M3. Enrichment: classify, caption, date, place

- Jev answers quick typed questions per photo: category, color type, indoor or outdoor, date stamp present, looks like a photo back, and similar.
- Claude Code on the homelab writes a caption and description, estimates a date range and place with stated evidence, assigns event and tags, and transcribes visible text and photo backs.
- Enrichment uses what the app already knows: batch priors, the people, place and event records, and the accepted metadata of the most similar earlier photos.
- Every result is a suggestion with source, confidence and evidence. Accepting or editing a field locks it.
- **Done when:** a 30-photo batch finishes with category, caption, date range and place on every photo with no per-photo typing, and an edited field is unchanged after the batch is re-processed.

- Override 2026-12-22: each AI question on a photo's Details card can be answered in place. The answer is added to the photo's note ("Q: … A: …"), the question is marked answered, and the note reader turns the answer into person-confirmed facts. The cross-photo "Ask the family" queue stays parked (#10).

### M4. Albums and sharing with egress control

- Albums: one automatic album per batch, plus manual albums.
- Share link for an album or a photo, expiring and revocable. Downloading an original also counts as leaving the vault.
- Each person has a standing preference: allow, ask me, or never. They can override it per photo.
- A photo leaves the vault only if every tagged person permits it. People without accounts (deceased, children, non-members) are represented by a steward, by default the admin.
- "Ask me" requests wait in the app until the person signs in. A preference change applies at once to links that already exist.
- Override 2026-12-22: keyword search box in the Gallery, album pages and Add photos (every word must match captions, descriptions, places, events, tags, print text, tagged names, batch title or note; a year or decade matches the date range). Natural-language search stays parked (#15).
- **Done when:** a photo with a "never" person does not appear through a share link of its album, an "ask me" person sees a pending request they can approve or deny, and revoking a link stops access immediately.

### M5. Re-pass: "I remembered something"

- Add a plain-text note to a batch, person, place or event. The app turns it into proposed record changes (new person, address, dates) for the user to confirm.
- After a change: linked photos show the new facts immediately, face matching re-runs locally, and Claude re-evaluates only the photos whose evidence changed. It proposes changes and never touches locked fields.
- **Done when:** adding the street address to the Thornton house updates every photo linked to that place, adding the neighbor kid as a new person and tagging one face produces suggestions in other photos from that place and period, and the app reports which photos changed.

### MC. Scanner calibration (added by override, 2026-12-18)

Done before any print is scanned for keeps. Can run alongside M0.

- The Linux driver uses this unit's own analog gain and offset values, read from the scanner, instead of values hard-coded from another unit (upstream issue 5).
- The two vertical lines seen in the first test scan are diagnosed: clean the glass, rescan, and compare with the vendor app if they remain. A fix is in scope only if the cause is calibration data the driver can read or apply.
- The change is kept as a patch on a fork of the GPL driver, pinned to a reviewed commit.
- **Done when:** the first test print, rescanned at 300 dpi with enhancement off, has under 0.1% of pixels with a channel at 255 inside the print (first test: 1.42%), and the cause of the vertical lines is recorded with either a fix or the reason it is not a calibration problem.

### MR. Remote upload (added by override, 2026-12-18)

Built after M1. For a family member who scans on their own computer outside the home network.

- Any signed-in member can create a batch, write its context, and drag scan files or a folder into it in the browser. JPEG, PNG and TIFF are accepted.
- Cloudflare stores each upload and queues it. The homelab pulls the files and runs the same pipeline as local scans. The homelab accepts no inbound connections and no tunnel is used.
- Uploads made while the homelab is off are kept and processed when it returns.
- Uploaded files are treated as scans of prints. Handling for photos that were born digital (camera metadata, bulk libraries) stays parked as item 6.
- Photos appear after upload. There is no live strip for remote scanning.
- **Done when:** a member on another network uploads 10 scans from a Windows PC into a new batch, all 10 appear in that batch and are enriched like local scans, and an upload made while the homelab is stopped is processed after it restarts.

### ME. Automatic enhancement on ingest (added by override, 2026-12-20)

- At ingest, the homelab applies automatic fixes to the web copy and thumbnail: this scanner's measured color cast, per-channel auto levels, a shadow lift for dark photos that brightens without making warm shadows orange, and black-and-white detection that keeps such prints neutral.
- The original stays exactly as scanned. The fix settings are stored with the photo so copies can be made again.
- If enhancement fails on a photo, its copies are made without it and the upload goes ahead.
- Photos already in the vault get enhanced copies too.
- **Done when:** every photo in the gallery, including the 11 already there, shows enhanced copies; each original is byte-identical to its scan; Neil judges dark photo 01 to have natural skin tones; and a black-and-white test image stays neutral (a real black-and-white print is checked when one is on hand).

## 5. Out of MVP (parked)

Each item is a GitHub issue labeled `post-mvp`, with the same number as here.

**Scanning**
1. Driver improvements beyond calibration (slice MC): the gear-noise issue, auto-trim accuracy, and offering our changes to the upstream GPL driver.
2. Direct scanner control from the app (start, stop, resolution).
3. Flatbed ingest through SANE for fragile or oversized prints.
4. Automatic pairing of photo backs without confirmation.
5. Negatives, slides, documents, video.
6. Import of photos that are already digital.

**Image processing**
7. Restoration: dust and scratch removal, colorization, upscaling, one-touch edit tools. (Automatic fade and tone correction moved into the MVP as slice ME.)
8. Embedded XMP, IPTC and EXIF metadata in downloads and exports.

**Knowledge**
9. Unknown-face groups ("this person appears in 14 photos").
10. "Ask the family" question queue.
11. Family tree and GEDCOM import.
12. Automatic cross-batch inference from scene similarity.
13. Pet recognition.

**Browsing**
14. Timeline and map views.
15. Natural-language search.
16. Comments, reactions, voice dictation of context.

**Privacy and operations**
17. Hide-in-vault: a tagged person restricts who inside the family can see a photo.
18. Email notifications for share requests and digests.
19. Second backup target outside Cloudflare.
20. Sensitive-content flag that blocks sharing by default.
21. Multiple families (multi-tenant).
22. Mobile or native scanning companion.

## 6. Constraints

- **Scanner.** The unit is USB ID 07b3:143d. Plustek ships Windows and macOS software only. The scan station is the homelab, using the community SANE backend `bosstschopp-star/plustek-ephoto-z300`, reviewed and tested at commit 23846c4. The scan station runs our fork `iamneilroberts/plustek-ephoto-z300`, branch `recollect/afe-from-flash`, pinned at commit a082085: upstream 23846c4 plus slice MC's patch, which uses this unit's own AFE gain and offset from flash (reviewed). The backend is young and has few users, so it stays pinned to a reviewed commit. Ingest is a watched folder, so any program that writes image files into the inbox works.
- **Homelab.** 4-core i5-6600, no GPU, about 6 GB RAM available, 44 GB disk free. CPU-only models. Originals are not kept locally once the upload is verified.
- **Claude Code** runs on the existing subscription, so it is rate-limited and not billed per photo. Work is batched and queued.
- **Jev** image input is labeled not production-grade by TypeSafe. Jev answers are advisory and the pipeline must work with Jev turned off.
- **Identity** comes only from local face embeddings plus human confirmation. No LLM is asked to identify a person from a face.

## 7. Verify before building M0 (hands-on, about 30 minutes)

1. Done 2026-12-18. The scan station is the homelab with the community Linux backend. One test scan worked. Fallback: the Mac with the vendor app.
2. Done 2026-12-18. The scan station scans on insert without a click per print and saves straight to a chosen folder: `~/recollect-calibration/scripts/watch-scan.sh` checks the paper sensor once a second. 3 prints in a row became 3 files with no command per print.
3. Done 2026-12-18. Output through `scanimage`: PNG, TIFF, JPEG, PNM or PDF. All our scans are PNG: RGB, 8 bits per channel, 300 or 600 dpi stored in the file, color mode only. Auto-enhance (tone curve and sharpening) switches off with `--enhance=no`, and every test scan used that. With enhance off, the driver still fills the sensor segment gaps at 300 dpi (green and blue interpolated in every 42nd column), aligns the color lines, mirrors, and trims the dark lead-in (`--trim=no` keeps it).
4. Partly done 2026-12-18. Beach print (4x6), start to file written: 300 dpi 4.6 s (5.8 MB PNG), 600 dpi 24.9 s (21 MB PNG; about 14 s of that is the scanner, the rest is processing and PNG encoding). 600 dpi is real sampling, not an enlarged 300 dpi image. How much more detail it resolves on prints is not settled: a fine-line test chart is needed.
5. Partly done 2026-12-18. 20 real scans (18 fronts, 2 backs, all color, 1980s to 2000s, mostly rotated 90 degrees), 3 runs each, jev-1.14.0. Correct at p 0.5: photo back 20/20, people 20/20, indoor 18/18, studio portrait 20/20, category 18/20, color type 19/20, occasion 19/19 (one ambiguous print excluded), date stamp 19/20, text 17/20, damaged 14/20 (false positives). Not yet tested: black-and-white or toned prints and real date stamps. Deferred 2026-12-18 because no black-and-white prints were on hand. It must be done before Jev thresholds are set in M3.

## 8. MVP success test

In one sitting, scan a 50-print batch with one paragraph of context. The next day every photo has a caption, category, date range and place, faces are named or counted, and review takes under 2 minutes per 10 photos. One family member other than the admin signs in, names a face and sets a sharing preference. A share link shows only permitted photos.

## 9. Scope lock

`LOCKED: no` (ended 2026-12-22 by Neil: "End mvp lock. We are moving on to the features backlog". Locked from 2026-12-18.)

**MVP closed 2026-12-23 (Neil).** Every slice in section 4 is built and live, slice MR included (`worker/src/uploads.ts`, migration 0013). Two hands-on checks remain as `field-test` issues: the MR field test (#26) and the section 8 success test (#27). Work now comes from the GitHub issue backlog (`post-mvp`, `bug`) in the order Neil sets. The rules below applied while locked.

Rules while locked:

- Sections 4 and 5 are frozen.
- A new idea is filed as a GitHub issue labeled `post-mvp`. It is not implemented and not designed into the code.
- Only Neil can add to the MVP, by saying "override MVP lock: <feature>". Each override is recorded in section 10.
- Not scope changes: bug fixes, work needed to meet the acceptance criteria in section 4, refactors with no new behavior.
- Triage of `post-mvp` issues starts after the section 8 test passes.

## 10. Change log

| Date | Change | By |
|---|---|---|
| 2026-12-18 | Draft v0.1. Decided: name Recollect, standing-preference egress, private GitHub repo, watched-folder ingest. | Neil |
| 2026-12-18 | Scanner facts corrected: unit is 07b3:143d and community Linux backends exist. Parked item 1 reworded. | Claude, from research |
| 2026-12-18 | Override: scanner calibration added to the MVP as slice MC. Parked item 1 narrowed to the remaining driver work. | Neil |
| 2026-12-18 | MVP locked, v1.0. Parked items filed as issues 1 to 22. | Neil |
| 2026-12-18 | Override: remote upload added to the MVP as slice MR. Issue 23 closed. | Neil |
| 2026-12-18 | Section 6: scan station pinned to fork commit a082085 (slice MC calibration patch). | Claude, after slice MC |
| 2026-12-20 | Override: automatic enhancement on ingest added to the MVP as slice ME. Parked item 7 narrowed. Trial: `docs/summaries/2026-12-20-enhance-trial.md`. | Neil |
| 2026-12-21 | Override: moving photos between batches added to M1. | Neil |
| 2026-12-22 | Override: per-photo notes and swiping between photos added to M1. Rotate added to the photo view as a fix. | Neil |
| 2026-12-22 | Overrides: tagging a person without a detected face, and changing a wrong person tag, added to M2. | Neil |
| 2026-12-22 | Override: confidence-controlled auto-tagging (#27) added to M2, as a separate 'auto' status the user reviews. Typed captions built early from M3 (editing a field locks it). | Neil |
| 2026-12-22 | Override: keyword search box (Gallery, album pages, Add photos) added to M4. Add photos picker for albums built as part of M4 albums. | Neil |
| 2026-12-22 | Override: answering an AI question on a photo's Details card added to M3 (the answer is saved to the photo note and read into facts; the family question queue stays parked as item 10). | Neil |
| 2026-12-22 | M5 built and deployed (migration 0010). Status: M0–M5, MC, ME live; MR not built; acceptance checks and §8 success test open. | Claude, after M5 |
| 2026-12-22 | MVP lock ended. Work moves to the features backlog (GitHub issues). MR, the acceptance checks and the §8 test are not done and join the backlog. | Neil |
| 2026-12-23 | MVP closed. MR built (wave 1, migration 0013); issue #1 finished (PRs #2–#20). The MR field test and the §8 success test are filed as `field-test` issues #26 and #27. | Neil |
