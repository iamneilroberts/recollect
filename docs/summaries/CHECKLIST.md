# Checklist: MVP status

_Updated: 2026-12-22 — main; M3 in progress_

## Built, acceptance to confirm (Neil)
- [ ] M1 acceptance: the Thornton context ("me and my siblings at the house we lived in from 1972 to 1975 in Thornton, Arizona") gives the right people, place and dates, and every photo in the batch starts with them
- [ ] M2 acceptance: person named in 5 photos -> suggestions in the same batch; unidentified count drops; Review sorted; reject stays rejected; timeline shows year and age; new scan gets faces within ~1 min
- [ ] ME: check a real black-and-white print stays neutral

## Not built
- [ ] M3 enrichment (plan `docs/summaries/m3-plan.md`, approved; Claude first, Jev later)
  - [x] Step 0 spike: 1 photo + back 7.5 s; 10-photo chunk 23.5 s; prompt fixes recorded
  - [ ] Build in parallel worktrees: m3-worker (server), m3-homelab (enrich job), m3-web (UI)
  - [ ] Merge, review, deploy (backup, migration 0008, Worker, recollectd restart), backfill existing photos
  - [ ] Acceptance: 30-photo batch fully filled with no typing; edited field survives re-processing; re-check changes wait for confirmation
  - [ ] Later: Jev quick questions after the B&W / date-stamp fixture check
- [ ] M4 albums and sharing with egress control (allow / ask me / never, stewards, expiring revocable links)
- [ ] M5 re-pass notes on batch, person, place or event -> proposed changes (per-photo notes already done)
- [ ] MR remote upload from a family member's computer
- [ ] MVP success test (SPEC §8)

## Housekeeping
- [ ] Remove merged worktrees and branches: m1-batches, move-photos, m2-people, rotate-any, photo-notes, tag-box, auto-tag
- [ ] Write M1 and M2 done summaries
