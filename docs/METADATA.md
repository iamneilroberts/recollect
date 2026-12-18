# Recollect: Metadata Catalog

**Status:** v1.0 (2026-12-18), MVP locked. Every field the app tries to backfill for a scanned print.

## Conventions

- **Filled by** names the first stage that can propose a value: S0 code, S1 local ML, Jev, Claude, batch (parsed batch context), user. A later source or a person can replace it.
- Fields in groups C to F are stored as assertions with source, confidence and evidence (`DESIGN.md` section 4.2). Group A is plain columns.
- **Dates are ranges.** Stored as `earliest` and `latest` ISO dates plus a precision and a display string such as "Summer 1973" or "about 1973".
- **MVP** column: yes means filled in the MVP. Later means the field is reserved and its feature is parked.

## A. Scan record

| Field | Type | Filled by | MVP |
|---|---|---|---|
| `photo_id` | ULID | S0 | yes |
| `sha256` | hash of the original file | S0 | yes |
| `phash` | perceptual hash for near-duplicates | S0 | yes |
| `duplicate_of` | photo link, confirmed by a person | S0 | yes |
| `batch_id`, `seq` | batch and feed order | S0 | yes |
| `scanned_at`, `scanned_by` | time and user | S0 | yes |
| `scanner_model`, `scan_dpi`, `bit_depth` | from the file header or batch settings | S0 | yes |
| `file_format`, `file_bytes`, `pixel_width`, `pixel_height` | | S0 | yes |
| `print_width_in`, `print_height_in` | pixels divided by dpi | S0 | yes |
| `side` | front or back | user, Jev flag | yes |
| `back_photo_id` | link from a front to the scan of its back | user | yes |
| `rotation_applied` | 0, 90, 180, 270 | S0, user | yes |
| `physical_source` | where the print is kept and who holds it ("Mom's blue album, box 3") | batch, user | yes |
| `pipeline_version` | version of the processing code | S0 | yes |

## B. Physical print

These describe the object. Most are evidence for dating.

| Field | Type | Filled by | MVP |
|---|---|---|---|
| `print_format` | 3.5 in square, 3.5x5, 4x6, 5x7, 8x10, wallet, instant, photo-booth strip, mounted card, postcard, other | S0, Jev | yes |
| `color_type` | black-and-white, toned, hand-tinted, color | S0, Jev | yes |
| `border_style` | none, white, scalloped, rounded corners | Claude | yes |
| `border_text` | text printed in the border, such as a month and year | Claude | yes |
| `image_date_stamp` | date burned into the image by the camera | Jev detects, Claude reads | yes |
| `capture_type` | snapshot, studio portrait, school photo, professional event, photo booth | Jev | yes |
| `studio_imprint` | studio name or town printed or embossed on the print | Claude | yes |
| `back_text` | transcription of handwriting and stamps on the back | Claude | yes |
| `back_markings` | paper brand, lab stamp, print or frame number | Claude | yes |
| `condition` | fading, color shift, crease, tear, stain, writing on the face | Jev, Claude | yes |

## C. When

| Field | Type | Filled by | MVP |
|---|---|---|---|
| `date_earliest`, `date_latest` | ISO dates | batch, Claude | yes |
| `date_precision` | day, month, season, year, range, decade | Claude | yes |
| `date_display` | text built from the range | S0 | yes |
| `date_basis` | evidence list: border text, date stamp, back text, batch context, ages of identified people, print format, clothing, vehicles, decor, event, user | Claude | yes |
| `date_confidence` | 0 to 1 | Claude | yes |
| `season` | winter, spring, summer, fall | Claude | yes |
| `occasion` | Christmas, Easter, birthday, wedding, graduation, vacation, reunion, funeral, none | Jev, Claude | yes |

## D. Where

| Field | Type | Filled by | MVP |
|---|---|---|---|
| `place_id` | link to a place record | batch, Claude, user | yes |
| `place_text` | free text when no record fits ("somewhere in the Smokies") | Claude, user | yes |
| `location_basis` | evidence list | Claude | yes |
| `location_confidence` | 0 to 1 | Claude | yes |
| `setting` | indoor or outdoor | Jev | yes |
| `scene` | living room, kitchen, yard, porch, beach, car, church, classroom, studio, other | Jev, Claude | yes |

Place record: `name`, `kind` (home, relative's home, church, school, workplace, park or beach, business, town or landmark), `address`, `city`, `county`, `state`, `country`, `lat`, `lon`, `geo_precision_m`, `parent_place_id`, `notes`. Who lived, worked or studied there and when is stored in `person_places`.

## E. Who

| Field | Type | Filled by | MVP |
|---|---|---|---|
| `faces[]` | per face: box, detection score, person, status (unknown, suggested, confirmed, ignored), match score, age estimate, confirmed by | S1, user | yes |
| `faces_total`, `identified_count`, `unidentified_count`, `ignored_count` | counts | S1 | yes |
| `people_not_detected` | people added by hand (back to camera, too small) | user | yes |
| `photographer_person_id` | who took the photo, often the family member who is missing from it | batch, user | yes |
| `group_description` | "three siblings", "four generations", built from relationships | Claude | yes |
| `animals` | pets as tags | Claude | yes |

Person record: `display_name`, `full_name`, `other_names` (maiden, married), `nicknames`, birth and death date ranges, parents and spouses (in `relationships`), linked user, steward, `egress_pref` (allow, ask, never), `notes`.

## F. What

| Field | Type | Filled by | MVP |
|---|---|---|---|
| `category` | candid people, posed group, portrait, baby or child, event, scenery, building, vehicle, pet or animal, document or other | Jev | yes |
| `caption` | one factual sentence | Claude | yes |
| `description` | 2 to 4 sentences, usable as alt text | Claude | yes |
| `event_id` | link to an event record | batch, Claude | yes |
| `activity` | what is happening ("opening presents") | Claude | yes |
| `tags` | objects, clothing, vehicles, decor | Claude | yes |
| `visible_text` | signs, banners, shirts, cakes, license plates | Claude | yes |
| `era_clues` | datable details with estimated ranges ("late-1960s pickup truck") | Claude | yes |
| `memories` | notes written by family members. Never written by AI. | user | yes |
| `sharpness` | blur score | S0 | yes |
| `keeper` | flag set by a person | user | yes |
| `open_questions` | what the AI could not answer ("who is the boy on the left?") | Claude | yes, stored only |

## G. Rights and access

| Field | Type | Filled by | MVP |
|---|---|---|---|
| `owner_user_id` | who scanned it | S0 | yes |
| `egress_state` | allowed, pending, blocked, with the people blocking. Computed at view time. | Worker | yes |
| `egress_overrides[]` | per person: allow or deny for this photo | user | yes |
| `sensitivity` | flag that blocks sharing by default | Jev, user | later |
| `copyright_note` | for studio portraits | user | later |

## H. Review and system

| Field | Type | Filled by | MVP |
|---|---|---|---|
| Per assertion | source, confidence, evidence, status, locked, model and version, job id, timestamps | all stages | yes |
| `review_status` | unreviewed, needs attention (unidentified faces or low-confidence date or place), reviewed | Worker | yes |
| `inputs_hash` | hash of what an enrichment was derived from, used by re-pass | S4 | yes |
| `reprocess_history` | list of re-pass runs that touched the photo | S4 | yes |

## Standards mapping (for parked issue 8, embedded metadata on export)

| Recollect | Standard field |
|---|---|
| `caption`, `description` | `dc:description`, IPTC Caption |
| `tags` | `dc:subject` |
| `date_earliest` | EXIF `DateTimeOriginal`. The full range goes in a custom XMP field. |
| `scanned_at` | EXIF `DateTimeDigitized` |
| confirmed people | IPTC Extension `PersonInImage` |
| face boxes | MWG Regions |
| place | IPTC Extension `LocationCreated`, EXIF GPS |
| event | IPTC Extension `Event` |
