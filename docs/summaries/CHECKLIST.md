# Checklist: M0 scan to vault

_Updated: 2026-12-18 — m0-scan-to-vault_

- [x] Plan and contract (`docs/summaries/m0-plan.md`), Neil's answers recorded
- [x] Worker + D1 migration + tests (15 pass)
- [x] Gallery UI (builds; not yet seen in a browser)
- [x] recollectd + scanstation + systemd units (12 pass; scan uploaded as is, column-only crop)
- [x] Review both against the contract (fixed: crop data loss, print size from full scan)
- [ ] Cloudflare setup: Neil creates Access app + service token; Claude creates R2/D1 with OK; deploy
- [ ] Services running; acceptance: 10 prints, second device, signed-out refused
