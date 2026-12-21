# Checklist: M0 scan to vault

_Updated: 2026-12-18 — m0-scan-to-vault_

- [x] Plan and contract (`docs/summaries/m0-plan.md`), Neil's answers recorded
- [x] Worker + D1 migration + tests (15 pass)
- [x] Gallery UI (builds; not yet seen in a browser)
- [x] recollectd + scanstation + systemd units (12 pass; scan uploaded as is, column-only crop)
- [x] Review both against the contract (fixed: crop data loss, print size from full scan)
- [x] Cloudflare: R2 recollect-vault, D1 recollect (c2bbb539), 2 admin users, AGENT_KEY, deployed https://recollect.somotravel.workers.dev
- [x] Moved to recollect.family (custom domain; workers.dev off)
- [x] Access app on recollect.family (team loran-game), service token recollect-homelab, token in recollectd.env
- [x] ACCESS_* vars set, redeployed; 6 auth probes pass (agent 400 with creds, 401 wrong key, 302 signed out)
- [x] Neil rotated the service token secret and deleted recollectd.env~
- [x] Services: recollectd + recollect-scan user units (run from the worktree until merge; linger on). Smoke test: 1 scan, 8 s, R2 sha256 = source
- [x] Acceptance passed 2026-12-20: 10 prints, 10 in gallery on phone, signed-out image requests redirect to login
- [ ] After acceptance: merge to main, repoint units at ~/dev/recollect, prune worktree
