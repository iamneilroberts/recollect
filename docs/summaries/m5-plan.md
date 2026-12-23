# M5 plan: re-pass, "I remembered something"

_Approved 2026-12-22: place records, event records, no Claude cap per note, chapters out._

## 1. Goal (SPEC §4 M5)

- Add a plain-text note to a batch, person, place or event. The app turns it into proposed record changes (new person, address, dates) for the user to confirm.
- After a change: linked photos show the new facts immediately, face matching re-runs locally, and Claude re-evaluates only the photos whose evidence changed. It proposes changes and never touches locked fields.
- **Done when:** adding the street address to the Thornton house updates every photo linked to that place; adding the neighbor kid as a new person and tagging one face produces suggestions in other photos from that place and period; the app reports which photos changed.

## 2. What exists today

- Per-photo notes → `parse_priors` → `source='user'` unlocked assertions (M1 override). Batch context → priors → `batch_context` assertions.
- Place and event are free text on each photo (M3 decision: `place` = `{name, city, state, country}`, `event` = text). There are no place or event records, so nothing can be "linked to the Thornton house".
- Face matching re-runs when a face is confirmed (M2), over all unknown faces; the year range of each photo feeds it.
- Re-check with confirm-before-apply exists (M3): Claude's differing values wait in Changes to check; `enrich_stale` marks photos whose inputs changed.

## 3. Proposed design

**Places and events become records** (decision 1). Migration 0010:
- `places` (id, name, aliases JSON, address, city, state, country, notes, created_by, created_at, updated_at), `events` (id, name, date_earliest, date_latest, place_id, notes, …).
- Backfill: one place per distinct normalized place value already on photos (same name+city+state); one event per distinct event text. Each photo's `place` / `event` assertion gains a `place_id` / `event_id`. The shown value of a linked photo is read through the record, so editing the record (address, city) shows on every linked photo at once (level 1, free).
- New values from batches, notes and Claude link to an existing record when the name or an alias matches, else create one (Claude-created records are proposals until a person touches them).

**Notes on records.** A "Remembered something?" box on the batch, person, place and event pages. The note goes to a `parse_note` homelab job (Claude, text only, given the record and a summary of known people/places/events) that returns proposed changes: field edits on that record, new people, new places or events, links (person lived at place, event at place). They appear on one confirm screen; nothing changes until confirmed.

**After a confirmed change** (the three levels in DESIGN §5):
1. Link: record edits show on linked photos immediately.
2. Re-match: a new or changed person queues face matching ordered by the same batch, then the same place and period, then the rest.
3. Re-reason: photos whose inputs changed are marked stale and all of them are queued for a Claude re-check (decision 3: no cap); results wait in Changes to check as in M3.
- The batch / record page lists "Photos changed by this note" (level 1 and 3 results).

## 4. Decisions (approved 2026-12-22)

1. **Place and event records.** Recommended: records as above (needed for the acceptance test). Alternative: keep text and, on an address edit, propose the new value to every photo with the same place text (no records; weaker linking; aliases impossible).
2. **Events in M5.** Recommended: yes, same mechanism as places. Alternative: places only now; events stay text.
3. **Claude cap per note.** Neil chose **no cap**: every photo a confirmed note affects is re-checked. (DESIGN §5 said each re-pass has a photo cap; this decision replaces it.)
4. **Chapters (DESIGN §12)** stay out (needs its own override).

## 5. Build plan (after approval)

- Builder A (Worker + homelab, one agent, since the job contract couples them): migration 0010 + backfill, place/event routes, shown-value resolution through records, note → job → proposals → confirm, levels 1–3 wiring, "changed photos" report, tests for the three acceptance cases.
  plus the homelab `parse_note` job (prompt + schema) and match ordering by batch/place/period.
- Builder B (web, after A, against A's final routes): Places and Events pages (list, detail, edit, linked photos), note box + confirm screen on batch/person/place/event, place/event pickers in the Details card, "Photos changed" list.
- Then independent review, backup, migration dry run, deploy, backfill check, acceptance with Neil.

Estimate: DESIGN §11 says 1–2 days; with records it is closer to 2. With three parallel builders, about 3–4 hours of wall time plus review.
