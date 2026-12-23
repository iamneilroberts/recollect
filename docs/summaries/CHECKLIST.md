# Checklist: MVP status

_Updated: 2026-12-22 — main; MVP lock ended by Neil; work moves to the issue backlog. M0–M5, MC, ME live; MR not built (backlog)_

## Unbuilt MVP work (now in the backlog)
- [ ] MR remote upload from a family member's computer (SPEC §4 MR; not started)

## MVP: acceptance checks (Neil, on recollect.family)
- [ ] M1: the Thornton context gives the right people, place and dates, and every photo in the batch starts with them
- [ ] M2: person named in 5 photos -> suggestions in the same batch; unidentified count drops; Review sorted; reject stays rejected; timeline shows year and age; new scan gets faces within ~1 min
- [ ] M3: 30-photo batch fully filled with no typing; edited field survives re-processing; re-check changes wait for confirmation
- [ ] M4: never-person hidden from an album link; ask-me request approve/deny; revoke stops access
- [ ] M5: Thornton address shows on every linked photo; neighbor kid tagged once -> suggestions in same place/period; changed photos reported (Neil merged a couple of places 2026-12-22)
- [ ] ME: a real black-and-white print stays neutral
- [ ] MVP success test (SPEC §8)
- [ ] Later: Jev quick questions after the B&W / date-stamp fixture check

## Deployed 2026-12-22
- [x] M3 (Worker 03d3ebcb), M4 (256aa054, migration 0009, Access bypass for /s/*), search override, UI fixes and polish, M5 (f7f674a3, migration 0010: 9 places, 17 events, 78 linked; recollectd restarted)
- [x] Answer AI questions in place (override, SPEC M3)
- [x] Decided by Neil: place/event edit, merge and note apply stay open to every signed-in member

## UI review follow-ups (docs/summaries/ui-review-2026-12-22.md)
- [x] Swipe blanking, clipped badges, search margin; smaller polish items 1–10
- [ ] Top-5 #1 eye toggle + name chips (NOT auto-on boxes), #2 photo view order + More section + folded empty fields (accept-all needs a scope check), #4 bottom tab bar, #5 Review as one to-do list

## Housekeeping
- [x] Merged worktrees and branches removed 2026-12-22 (only main left)
- [ ] Write M1–M5 done summaries
- [ ] Optional: make /S/... (capital S) return 404 instead of the app shell
