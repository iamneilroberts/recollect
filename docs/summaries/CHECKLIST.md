# Checklist: backlog

_Updated: 2026-12-26 — main; #41 #40 #38 #22 shipped (Worker 4bd451ce); next: Neil phone tests_

## Wave 1 (parallel lanes)
- [x] A faces: #9 — deployed 0a637fc, migration 0011, Worker 72b01812, recollectd restarted (46 faces in 16 groups live)
- [x] B hygiene: #38 + #26 — deployed 51c1735, migration 0012, Worker 72b01812
- [x] C upload: #23 + #24 — deployed 8af5e2a, migration 0013, Worker 9b7c6be0 (/u/* Access bypass created via API 2026-12-23 at Neil's request; /u/check → 401 without a key)
- [x] D viewer: UI #1, UI #2, #34, #37 — deployed 0f80ca6, Worker a5f24f87, migration 0014 (follow-up: TIFF originals need a viewable rendition on the homelab)
- [x] E mobile compact — deployed 8f1b21d, Worker f86d5123
- [x] Wave 1 merged and deployed

## Wave 2: home and navigation
- [x] H Branding + #40 Home + Review to-do — deployed 7ff2bbd, Worker ef9a8f9e
- [x] I #28, #33, #10 — deployed a377307, migration 0017, Worker ddb80fb1

## Wave 3
- [x] G Admin and privacy — deployed 157533e, migration 0016, Worker b565b2ab (Neil: email config, backup timer). Follow-up: /changes stale count includes hidden photos
- [x] J Viewing and sharing — deployed 81c168c, migration 0018, Worker 2eee70ab
- [x] F Automation: #39, #12, #15, #31 — deployed 810040d, migration 0015, Worker 3fa0fb04, recollectd restarted (look-alike thresholds need tuning on real scans)

## Wave 4: hardware and long tail
- [x] M family extras (#11, #13, #16, #25) — deployed d63a837, migration 0021, Worker a89f7d35
- [x] L restoration (#7) — deployed ccdf3e7, migration 0020, Worker 86e8657b, recollectd restarted
- [x] K ingest (#6, #32, #4, #5) — deployed 4a19633, migration 0019, Worker fbc97816, recollectd restarted; no GPS in any download
- [x] N scanning (#22, #2, #3, #1) — deployed 2b934b6, migration 0023, Worker 8708f99d, scan control on; Neil to test at scanner
- [x] O adjust sliders + Restore UX fixes — deployed
- [x] #21 multi-tenant — closed as not planned (Neil: "Keep single family")

## Neil (needs a person)
- [ ] Acceptance checks M1–M5, ME; SPEC §8 success test (see git history of this file for the detail list)

## Housekeeping
- [ ] Write M1–M5 done summaries
- [ ] Optional: make /S/... (capital S) return 404 instead of the app shell
- [x] P Windows station installer — deployed (0024); release built after going public
- [x] Q shared-album visitor comments — deployed (0025)
- [ ] Go public: history clean rehearsal → merge N/P/Q → clean → MIT LICENSE → force-push → public → tag win-v1.0.0
- [x] R small gaps (pet dismiss, stale count, redo copies, told backs, tsc) — deployed b2f1a8f, migration 0026, Worker 02797550; scan loop restarted

## Gamification (2026-12-25, Neil: "build all")
- [x] Lane kudos (migration 0031): reviewed, fixed, merged fbf17cd, 0031 applied, Worker 4941487b
- [x] Lane goals-credits (migration 0032): reviewed, fixed (hidden photos out, no re-set when done, auto-tag link), merged acb941d, 0032 applied, Worker 80bacb90
- [x] Review each lane (opus), merge --no-ff, D1 backup + dry-run + apply, deploy, push
- [x] History rewrite (Neil: yes): 3 terms replaced in 67 commits, tree unchanged, force-pushed main dfe206f; backup bundle /media/storage/recollect/recollect-pre-rewrite-2026-12-25.bundle
- [x] Lane accept-credit (migration 0033): reviewed, fixed (accept-all = 1 item, no double count, PATCH hardened), merged 4c00e67, Worker 3bf46fee

## Photo interfaces (2026-12-25)
- [x] Explore facet cloud (#/explore): reviewed, fixed (FLIP after scroll, stale results), merged 728e21e
- [x] Wall of faces (#/wall): reviewed, fixed (stale draft, skipped/409, Escape), merged f3c672b
- [x] Connections (#/connections): reviewed, fixed (default centre, keyboard, zoom, Back, CSS leak), merged 9487c53
- [x] Deployed Worker c586f006 (no migrations); filed #38–#42 for Lifelines, Similarity map, Map slider, This year, Then-and-now
- [ ] Neil: try all three on a phone
- [x] Wall shows single unnamed faces (Worker 6ee5fd11); Connections fills the window + "← Whole family" (00b2b119)
- [x] American spelling in UI + AI prompts (7b19b9d2)
- [x] Auto re-read of out-of-date photos after 10 quiet min (migration 0034, Worker d5be64fb)
- [x] Family section uses "Who are they to you?" + one-tap links (Worker b2abbc65)
- [x] Choose a person's face shot (migration 0035, Worker 743734e1); Neil confirmed it works
- [x] GitHub token for "File as GitHub issue" — set by Neil 2026-12-26; test feedback filed as issue #43
- [x] Triage (Neil picked #41, #40, #38); 11 stale worktrees removed

## Lanes (2026-12-26)
- [x] this-year: #41 This year — reviewed, fixed (broad guesses out, no age after death, Home card limit, chip spacing), merged aebe3d2, Worker 6e4866ca
- [x] map-slider: #40 Map slider — reviewed, fixed (stale responses + debounce, single fetch, decade link, bad person id, years from placed photos), merged 8801023, Worker e945bd83
- [x] lifelines: #38 Lifelines — reviewed, fixed (tap sets year, >100 without death year, photo people only, sticky axis, touch dots, opens at today), merged 6e18761, Worker 21945c23
- [ ] Neil: try This year (#/year), Map slider (#/map) and Lifelines (#/lifelines) on desktop and phone
- [x] download-exif: #22 Exif + IPTC caption and date in downloads — reviewed, fixed (2 GPS edge leaks closed, one text rule), merged 4f2650b, Worker 4bd451ce
- [ ] Neil: #22 phone test — download a dated, captioned photo; import into Apple Photos and Google Photos; check caption + date show
- [x] Light/dark toggle (light default, per device; header button + Settings switch) — reviewed, merged 13b8662, Worker a2a37a85
- [x] photo-download: Download button on the photo view (iPhone share sheet, two-tap Save photo) — reviewed, fixed, merged 070d7bc, Worker f9ef11fa
- [x] list-caps: Explore facets + Year lists cap at 20 with + N more — reviewed, fixed, merged 7e7d876, Worker f9ef11fa
- [x] person-viewall: See all photos link on person page + header fits at mid widths — merged 1c9c1d8, Worker f9ef11fa
- [x] home-requests: Home notices panel then link + count; bulk allow / dismiss; Allow refuses after a later "never"; admins see only their own on Home — reviewed, fixed, merged f5985b4, Worker 680b18b6
- [x] ui-cleanup: UI review 1, 2, 3, 4, 6 (Allow / Decline), 7, 9, 18, 20, 21; scanners keep Batches + scan card — reviewed, fixed, merged a045665, Worker 0253441e
- [x] ui-cleanup-2: UI review 5, 8, 12, 16, 17, 22 (admin tools switch, same-name labels, Looks right, privacy banner, calmer Explore/Map) — reviewed, fixed, merged 9246d7e, Worker db72d7e2
- [x] ui-pages: UI review 10, 11, 14, 19 (More as short list, one composer, person page view-first, one face count incl. sensitive) — reviewed, fixed, merged afbef21, Worker c6fff818
- [x] ui-members: UI review 13, 25 (People opens on Faces, Pets segment, members Review → feed, lighter wall, badges on end card) — merged d414327, Worker 1584dc54
- [x] ui-admin: UI review 15, 23 (changes as one card per photo, batch tabs Photos · Scan · About) — merged eabe17e, Worker 2adba603
- [x] ui-desktop: UI review 24 (two-column Home, People face grid on desktop; phone identical) — merged 0be8121, Worker ae69199d
- [x] color-filter: color search moved from the search popover to a Color ▾ filter — merged 5b0572e
- [x] feed-scroll: scroll feed (#/feed) + Just questions mode (0037 applied after backup pre-0037-2026-12-26.sql) — reviewed, fixed (iOS double-tap), merged
- [x] activity: activity log + Activity page + bell (0036 applied after backup pre-0036-2026-12-26.sql) — reviewed, fixed (paging must-fix), merged
- [x] notify: email (opt-in, weekly recap first) + phone push (0039 applied after backup pre-0039-2026-12-26.sql) — security-reviewed, fixed, merged. Neil: run bash scripts/vapid-keys.sh
- [x] join: request access + admin approve/decline + invite links (0038 applied after backup pre-0038-2026-12-26.sql) — security-reviewed, fixed, merged
- [x] home-feed: members Home = scroll feed, compact people line, to-dos in Review, goals/news/year feed cards — reviewed, fixed, merged
- [x] photo-tags: caption edit + admin restore, @mentions (0040 applied after backup pre-0040-2026-12-26.sql), compact chips, face boxes — reviewed, fixed, merged
- [x] photo-adjust lane: auto-adjust + detailed adjustments + crop, by tagged people/admins, original kept, revert — shipped (0041, 8984977e); admin switch off for now
- [x] feed-games: score strip + leaderboard (0042 applied after backup pre-0042-2026-12-26.sql; homelab scans credited) — reviewed, fixed, merged
- [x] tour lane: 8-beat quick start tour of non-obvious features, "Don't show again", replay from Settings — shipped (0043, 6e60bae1)
- [x] home-nav lane: a Home button on every full-screen mobile screen; Back leaves a review run in one step; new person links to their page — shipped
