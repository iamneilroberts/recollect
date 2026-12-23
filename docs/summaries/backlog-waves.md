# Backlog waves (Neil, 2026-12-22: "Work in the most logical order to group fixes until the backlog is clear. Push and deploy without my ok until further notice." "Use parallel subagents where it makes sense.")

Landing page (#40): signed-in only, the new default tab (Neil).

## Wave 1: four parallel lanes. Each has its own worktree and a reserved migration number.
| Lane | Issues | Branch / worktree | Migration |
|---|---|---|---|
| A faces | #9 unknown-face groups | `faces-groups` | 0011 |
| B hygiene | #38 place/person hygiene, #26 bulk-apply to selected photos | `hygiene-bulk` | 0012 |
| C upload | #23 MR remote upload (SPEC §4 MR), #24 folder-watcher uploader | `remote-upload` | 0013 |
| D viewer | UI review top-5 #1 (eye toggle + name chips) and #2 (view order, More section, folded empty fields); #34 original/enhanced toggle; #37 star + filter chips | `viewer-polish` | 0014 |

## Running 2026-12-23
| Lane | Issues | Branch | Migration |
|---|---|---|---|
| E mobile compact | Neil: "Improve the mobile device screen real estate usage"; UI #4 tab bar, polish #1, #9 | `mobile-compact` | none |
| F automation | #39, #12, #15, #31 | `automation` | 0015 |
| G admin and privacy | #29, #17, #20, #18, #19 | `admin-privacy` | 0016 |
| H home + brand | Branding "Album Corners", #40 landing page, UI #5 Review to-do | `home-brand` | none |
| I help queues | #28 needs-attention, #33 bored-scrolling feed, #10 ask-the-family; serves GET /api/attention | `help-queues` | 0017 |
| J viewing + sharing | #14 timeline/map, #35 slideshow, #36 collage/print, #30 smart galleries, #8 XMP export | `viewing-sharing` | 0018 |
| K ingest | #6 import digital, #32 one-click install + imports, #4 auto-pair backs, #5 negatives/slides/docs/video | `ingest-more` | 0019 |
| L restoration | #7 dust, scratches, fading, colorization, upscaling | `restoration` | 0020 |
| M family extras | #11 GEDCOM, #13 pets, #16 comments/reactions/dictation, #25 voice review | `family-extras` | 0021 |
| N scanning | #22 phone capture, #2 scanner control via jobs, #3 flatbed SANE, #1 driver | `scanning` | 0023 |
| O adjust | Neil 2026-12-23: "I don't see any adjustment sliders": manual sliders with live preview, Restore UX fixes | `adjust` | 0022 |
| P win-station | Windows tray app + installer for Neil's daughter (Z300), station keys | `win-station` | 0024 |
| Q share-comments | Neil 2026-12-23: visitor comments on shared albums, AI parsing, shown distinct, one-click remove | `share-comments` | 0025 |
#21 closed (Neil: "Keep single family"). Next free migration: 0026. Repo goes public after a history clean (Neil: "Clean, then flip this repo", MIT): no real family names/places/dates in any commit. Job KINDS must match between worker/src/jobs.ts and recollectd jobs.py, or every claim fails with 400 invalid kinds.

## Wave 2: home and navigation (depends on wave 1)
Apply branding "Album Corners" (Neil chose it 2026-12-22; spec + file-change list in docs/summaries/branding-2026-12-22.md), #40 landing page, UI #4 bottom tab bar, UI #5 Review as one to-do list, #28 needs-attention queue, #10 ask-the-family queue, #33 bored-scrolling feed

## Wave 3: parallel lanes
- Admin and privacy: #29 admin page, #17 hide-in-vault, #20 sensitive flag, #18 email notifications, #19 second backup
- Viewing and sharing: #14 timeline/map, #35 slideshow, #36 collage/print, #30 smart galleries, #8 XMP export
- Automation: #39 overnight backfill, #12 cross-batch inference, #15 natural-language search, #31 Memories, #16 comments/voice, #25 voice review

## Wave 4: hardware and long tail (some need Neil at the scanner)
#1–#7, #11 GEDCOM, #13 pets, #21 multi-tenant, #22 mobile scanning, #32 one-click install

## Rules for every lane (subagents read this)
1. Work only in your own worktree: `git worktree add -b <branch> .claude/worktrees/<branch> main`, then `ln -s /home/neil/dev/recollect/web/node_modules web/node_modules` and `ln -s /home/neil/dev/recollect/worker/node_modules worker/node_modules` inside it. Never edit the main clone. Never `git checkout` in the main clone.
2. Commit to your branch only. Do NOT push, deploy, run `wrangler ... --remote`, or touch live D1/R2. The orchestrator merges and deploys.
3. Use only your reserved migration number (`worker/migrations/00NN_<slug>.sql`). Migrations must be additive and must apply cleanly after 0010 (and in any order relative to the other lanes' migrations).
4. Hard rules (CLAUDE.md): a person's "never" egress setting (or a per-photo deny) blocks EVERY path a full image or export can take: originals (even in-app view), shares, slideshows, galleries, print/PDF, XMP export, merges (Neil, 2026-12-22: "Honor the never setting for anything"); originals immutable; AI never overwrites a locked (person-confirmed) field; no LLM identifies a person from a face (identity = local embeddings + human confirmation); R2 stays private, images only through Worker auth/egress checks; homelab makes outbound calls only; the browser never talks to the homelab.
5. Disk: the system drive is 83% full. No `.venv` in a worktree. For Python: `UV_CACHE_DIR=/media/storage/recollect/uv-cache UV_PROJECT_ENVIRONMENT=/media/storage/recollect/venv-m3 uv run --frozen pytest` from `recollectd/`. Don't add Python deps unless unavoidable; if you must, say so in your report (the venv is shared with other lanes).
6. Keep `web/dev-mock.ts` working for every new endpoint so `MOCK=1 npx vite` shows the feature. Update `docs/SPEC.md` only if asked; add short notes to `docs/DESIGN.md` for data-model changes.
7. Tests: `cd worker && npx vitest run`, `cd web && npx tsc --noEmit && npm run build`, pytest as above. Add ~one focused test per stated behavior where the repo already tests that layer. Never mock away the thing under test to get green; if a requirement can't be met, report it instead.
8. Surgical changes; mobile-first UI matching existing style; plain everyday wording (no jargon).
9. Report: branch, commit SHAs, migration file, what works and how to see it in the mock, test output summary (actual counts), anything not done or needing the homelab/Neil, and any deploy step beyond the standard order (e.g. recollectd restart, new env key).
