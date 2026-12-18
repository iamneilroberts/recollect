# Checklist: M0 scan to vault

_Updated: 2026-12-18 — m0-scan-to-vault_

- [x] Plan and contract (`docs/summaries/m0-plan.md`), Neil's answers recorded
- [x] Worker + D1 migration + tests (15 pass)
- [x] Gallery UI (builds; not yet seen in a browser)
- [x] recollectd + scanstation + systemd units (12 pass; scan uploaded as is, column-only crop)
- [x] Review both against the contract (fixed: crop data loss, print size from full scan)
- [x] Cloudflare: R2 recollect-vault, D1 recollect (c2bbb539), 2 admin users, AGENT_KEY, deployed https://recollect.somotravel.workers.dev
- [x] Moved to recollect.family (custom domain; workers.dev off)
- [ ] Neil: Access self-hosted app for recollect.family, add both emails + service token policy; send team domain, AUD, client id; paste client id+secret into ~/.config/recollect/recollectd.env
- [ ] Claude: set ACCESS_* vars, redeploy, verify
- [ ] Services running; acceptance: 10 prints, second device, signed-out refused
