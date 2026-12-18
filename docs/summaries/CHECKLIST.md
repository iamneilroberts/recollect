# Checklist: M0 scan to vault

_Updated: 2026-12-18 — m0-scan-to-vault_

- [x] Plan and contract (`docs/summaries/m0-plan.md`), Neil's answers recorded
- [ ] Worker + D1 migration + tests (subagent)
- [ ] Gallery UI (subagent, same as Worker)
- [ ] recollectd + scanstation + systemd units (subagent; built, 10 tests pass; fix in progress: upload scan as is, column-only crop)
- [ ] Review both subagent outputs against the contract
- [ ] Cloudflare setup: Neil creates Access app + service token; Claude creates R2/D1 with OK; deploy
- [ ] Services running; acceptance: 10 prints, second device, signed-out refused
