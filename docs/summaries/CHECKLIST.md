# Checklist: M1 batches with context

_Updated: 2026-12-20 — m1-batches_

- [x] Plan and contract (`docs/summaries/m1-plan.md`)
- [x] Worker (34 tests): migration 0003, batches, activations, photo actions, assertions, jobs, versioned images (subagent)
- [x] recollectd (38 tests): scanned_at, YuNet auto-rotation, job runner + claude -p priors parse (subagent)
- [x] UI (builds; clicked through on a dev mock): batches, batch screen, priors editor, live strip actions, CSS rotation, versioned URLs (subagent)
- [x] Review: migration dry-run on a copy of live D1; rotation 9/10 upright on real scans (03 has no faces); API shapes match UI
- [x] Deployed 2026-12-20: backup ~/recollect-d1-backups/recollect-2026-12-20-pre-m1.sql, migration 0003, Worker, main at c60be7e, recollectd restarted (job runner polling)
- [ ] Acceptance: Thornton context → priors; photos start with them; rotate/back/discard; auto-rotation; cache
