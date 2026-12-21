# Checklist: M2 people

_Updated: 2026-12-21 — main (530d7a5), not pushed_

- [x] Face check on the 10 acceptance scans (16/16 faces, 1-2.4 s/photo); plan `docs/summaries/m2-plan.md`
- [x] Time-aware matching across ages (Neil's request): log-age gap to nearest-in-time confirmed sample
- [x] Built: Worker 56 tests, recollectd 58 tests, UI build + mock screenshots; contract mismatches fixed (photo detail shape, /api/users/me)
- [x] Deployed 2026-12-21: backup ~/recollect-d1-backups/recollect-2026-12-21-pre-m2.sql, migration 0004, Worker ae9c513e, recollectd restarted with insightface (models + faces.sqlite on /media/storage/recollect)
- [x] Live: 11 photos processed, 17 faces; rotation now from the M1 YuNet rule; tiny low-score detections dropped
- [ ] Acceptance (Neil, phone): name one person in 5 photos -> suggestions elsewhere in Kat 90s; unidentified count drops; Review sorted; reject stays rejected; person timeline shows year/age; new scan gets faces within ~1 min
- [ ] Photo 10 (Unsorted seq 11, now Kat 90s) stays sideways: rotation evidence is borderline; Neil taps Rotate
- [ ] M1 scanning acceptance still open (next scanning session)
- [ ] After acceptance: remove worktrees move-photos, m1-batches, m2-people; write M1 and M2 done summaries; push main
