# Recollect

Family photo digitization: scan prints, store them in a private vault on Cloudflare, backfill metadata with AI, and improve it as the family adds knowledge.

## MVP scope lock (read first)

- Lock state is the `LOCKED:` line in `docs/SPEC.md` section 9.
- When locked, build only what SPEC section 4 lists. Any other idea becomes a GitHub issue labeled `post-mvp` (use `/idea`). Do not implement it and do not add hooks for it "for later".
- Only Neil can add to the MVP, by saying "override MVP lock: <feature>". Record each override in SPEC section 10.
- Bug fixes and work needed to meet existing acceptance criteria are in scope.

## Where things live

- `docs/SPEC.md`: MVP slices and acceptance criteria, parked list, constraints
- `docs/DESIGN.md`: architecture, pipeline, data model, privacy, decisions
- `docs/METADATA.md`: field catalog
- `docs/summaries/`: session state

## Hard rules

- Originals are immutable.
- AI never overwrites a field a person confirmed (locked).
- No LLM is asked to identify a person from a face. Identity comes from local face embeddings plus human confirmation.
- The R2 bucket stays private. Images are served only through the Worker's auth and egress checks.
- The homelab makes outbound calls only. The browser never talks to the homelab.

## Reference implementations on this machine

- Job runner (poll, claim, heartbeat, `claude -p` spawn): `~/dev/voygent-lite/scripts/research-jobs/` and `~/dev/voygent-lite/src/research-jobs/`, runbook `~/dev/voygent-lite/docs/runbooks/research-jobs.md`
- Jev image calls: `~/dev/email-lockout-guard/src/mailagent/sync/pictures.py`
- Jev threshold method: `~/dev/jev-usage-notes-from-voygent.md`
