# Checklist: backlog

_Updated: 2026-12-23 00:00 — main; wave 1: A, B, D deployed; C in review; E (mobile compact, Neil request) building_

## Wave 1 (parallel lanes)
- [x] A faces: #9 — deployed 0a637fc, migration 0011, Worker 72b01812, recollectd restarted (46 faces in 16 groups live)
- [x] B hygiene: #38 + #26 — deployed 51c1735, migration 0012, Worker 72b01812
- [ ] C upload: #23 + #24 — reviewed, fixing (rebase + 3 fixes); needs Neil: Access bypass app for /u/*
- [x] D viewer: UI #1, UI #2, #34, #37 — deployed 0f80ca6, Worker a5f24f87, migration 0014 (follow-up: TIFF originals need a viewable rendition on the homelab)
- [ ] E mobile compact (Neil 2026-12-22: "Improve the mobile device screen real estate usage"): bottom tab bar, one-row gallery toolbar — building (mobile-compact)
- [ ] Review, merge, deploy wave 1

## Wave 2: home and navigation
- [ ] Branding "Album Corners" (Neil picked) + #40 landing page (signed-in, default tab), UI #4 tab bar, UI #5 Review to-do, #28, #10, #33

## Wave 3
- [ ] G Admin and privacy: #29, #17, #20, #18, #19 — building (admin-privacy, 0016)
- [ ] Viewing and sharing: #14, #35, #36, #30, #8
- [ ] F Automation: #39, #12, #15, #31 — building (automation, 0015); #16, #25 later

## Wave 4: hardware and long tail
- [ ] #1–#7, #11, #13, #21, #22, #32

## Neil (needs a person)
- [ ] Acceptance checks M1–M5, ME; SPEC §8 success test (see git history of this file for the detail list)

## Housekeeping
- [ ] Write M1–M5 done summaries
- [ ] Optional: make /S/... (capital S) return 404 instead of the app shell
