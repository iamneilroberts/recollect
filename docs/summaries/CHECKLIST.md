# Checklist: MVP status

_Updated: 2026-12-22 — main; M3 and M4 deployed, M5 building_

## Built, acceptance to confirm (Neil)
- [ ] M1 acceptance: the Thornton context ("me and my siblings at the house we lived in from 1972 to 1975 in Thornton, Arizona") gives the right people, place and dates, and every photo in the batch starts with them
- [ ] M2 acceptance: person named in 5 photos -> suggestions in the same batch; unidentified count drops; Review sorted; reject stays rejected; timeline shows year and age; new scan gets faces within ~1 min
- [ ] ME: check a real black-and-white print stays neutral

## Not built
- [x] M3 enrichment deployed 2026-12-22 (Worker 03d3ebcb; 128/128 photos checked)
  - [ ] Acceptance (Neil): 30-photo batch fully filled with no typing; edited field survives re-processing; re-check changes wait for confirmation
  - [ ] Later: Jev quick questions after the B&W / date-stamp fixture check
- [ ] M4 albums and sharing (plan `docs/summaries/m4-plan.md`, approved 2026-12-22)
  - [x] Built, security-reviewed (5 findings fixed), deployed 2026-12-22: Worker 256aa054, migration 0009, Access bypass app 'recollect share links' for recollect.family/s/* only
  - [ ] Acceptance (Neil): never person hidden from album link; ask-me request approve/deny; revoke stops access
- [ ] M5 re-pass (plan `docs/summaries/m5-plan.md`, approved 2026-12-22: place + event records, no Claude cap)
  - [ ] Builder A: Worker + homelab (m5-server)
  - [ ] Builder B: web (m5-web), after A
  - [ ] Review, deploy (backup, migration 0010 + backfill, Worker, recollectd restart)
  - [ ] Acceptance: Thornton address shows on every linked photo; neighbor kid tagged once -> suggestions in same place/period; changed photos reported
- [ ] MR remote upload from a family member's computer
- [ ] MVP success test (SPEC §8)

## UI review follow-ups (docs/summaries/ui-review-2026-12-22.md)
- [x] #3 swipe blanking, clipped review badges, gallery search margin (2026-12-22)
- [ ] After M5's app part: top-5 #1 (eye toggle + name chips; NOT auto-on boxes), #2 (photo view order, More section, folded empty fields; accept-all needs a scope check), #4 (bottom tab bar), #5 (Review as one to-do list)
- [x] Answer AI questions in place (built 2026-12-22, 62a83f3 + bd34694)
- [ ] (was) After M5's app part: answer AI questions in place on the Details card (override 2026-12-22, ~45 min, web only: Answer → note "Q: … A: …" → parse)
- [x] Smaller polish items 1–10 built 2026-12-22 (f106b8f, c2f5f5b)

## Housekeeping
- [ ] Remove merged worktrees and branches: m1-batches, move-photos, m2-people, rotate-any, photo-notes, tag-box, auto-tag
- [ ] Write M1 and M2 done summaries

## M5 status 2026-12-22
- [x] Server + homelab built, reviewed, fixed (36507c0, d5ad376)
- [x] Web built (56c51d2), merged to main, final review fixes (bd34694)
- [x] Deployed 2026-12-22: backup recollect-2026-12-22-pre-m5.sql, 0010 applied (9 places, 17 events, 78 linked), Worker f7f674a3, recollectd restarted
- [ ] Neil: M5 acceptance check (Thornton house address, neighbor kid, changed-photos report); merge near-duplicate places/events
- [x] Decided by Neil 2026-12-22: place/event edit, merge and note apply stay open to every signed-in family member
