# Recollect

Turn old family prints into a private, well-documented digital archive.

Scan a batch of prints and say what you remember about it. Recollect then works out who, when, where and what for each photo. When the family remembers more, it goes back over the related photos and improves them. Every fact records where it came from. A fact a person confirmed is never overwritten by AI.

**Status (2026-12-22):** the MVP is scope-locked (`docs/SPEC.md` §9). Slices M0–M5, MC and ME are built and live at `recollect.family`. Slice MR (remote upload from a family member's own computer) is not built yet. The acceptance checks and the MVP success test (SPEC §8) are still open; see `docs/summaries/CHECKLIST.md`.

## What it does

- **Scan to vault.** A print fed into the scanner on the homelab is cropped and enhanced. The original is stored unchanged in a private R2 bucket and shows in the gallery within a minute.
- **Batches with context.** Write one paragraph about a batch ("me and my siblings at the Thornton house, 1972–75"). It becomes the starting facts for every photo in that batch.
- **People.** Faces are detected and matched on the homelab, and a person confirms who is who. Suggestions are made only within a confidence threshold. Each person has a timeline with the year and their age in each photo.
- **Enrichment.** Claude Code on the homelab fills in caption, description, date range, place, event, tags and questions. AI values are marked AI, and a change to an existing value waits in **Review → Changes to check**.
- **Albums and sharing.** Albums and revocable share links. Each person decides whether photos of them can leave the vault (allow, ask me, never).
- **"I remembered something."** Notes on a batch, person, place or event become proposed changes that you confirm. Places and events are records linked to photos, so fixing one fixes every photo linked to it. Face matching re-runs, and affected photos are re-checked.
- **Small things.** Keyword search, swiping between photos, rotation, moving photos between batches, answering the AI's questions in place.

## How it fits together

```
Scan station (Plustek Z300, SANE) ──> homelab inbox
                                        │
                              recollectd (Python, systemd user service)
                              crop, enhance, faces, Claude Code jobs
                                        │  outbound HTTPS only (Access service token)
                                        ▼
                     Cloudflare Worker (Hono) at recollect.family
                     D1 database "recollect"   R2 bucket "recollect-vault" (private)
                                        ▲
                     Web app (React + Vite), behind Cloudflare Access
```

- The browser never talks to the homelab, and the homelab never accepts inbound connections. It polls the Worker for jobs (`/agent/*`).
- Images are served only through the Worker, after the auth and egress checks. Public share pages (`/s/<token>`) bypass Access but show only the photos the share permits.
- No LLM is asked to identify a person from a face. Identity comes from local face embeddings plus a person's confirmation, and embeddings never leave the homelab.

See `docs/DESIGN.md` for the pipeline, data model and privacy design.

## Repository layout

| Path | What |
|---|---|
| `worker/` | Cloudflare Worker: API, auth, egress, share pages, job queue. D1 migrations in `worker/migrations/`. Tests in `worker/test/` (vitest). |
| `web/` | Mobile-first React app. `web/dev-mock.ts` is a fake API for local work. |
| `recollectd/` | Homelab daemon: inbox watcher, crop/enhance, faces, job runner, prompts for Claude Code. Tests in `recollectd/tests/` (pytest). |
| `scanstation/` | `watch-scan.sh`: scans each print as it's inserted, using the patched SANE backend. |
| `deploy/systemd/` | User units for `recollectd` and the scan loop, plus an env example. |
| `docs/` | `SPEC.md` (MVP and scope lock), `DESIGN.md`, `METADATA.md` (field catalog), `summaries/` (plans, reviews, session state). |

## Develop

```
cd web && npm install && MOCK=1 npx vite
```

This runs the app against the mock API with fake photos, so no Cloudflare account is needed. Open the printed URL at a phone-sized window.

Tests:

```
cd worker && npm install && npm test
```
```
cd recollectd && uv sync && uv run pytest
```

## Deploy

Order matters when a release changes the database or the job contract:

1. Back up D1: `npx wrangler d1 export recollect --remote --output ~/recollect-d1-backups/<name>.sql`
2. Dry-run new migrations on a copy of that backup with `sqlite3`.
3. Apply them: `cd worker && npx wrangler d1 migrations apply recollect --remote`
4. Deploy the Worker and web app: `cd worker && npm run deploy`
5. Restart the homelab daemon: `systemctl --user restart recollectd.service`

Homelab setup is in `recollectd/README.md`. The daemon reads `~/.config/recollect/recollectd.env`; `deploy/systemd/recollectd.env.example` lists its keys. Secrets are never committed.

Cloudflare Access protects everything except `/s/*`. Members are added to the Access allow policy and to the `users` table.

## Rules for contributors (and for Claude)

- Originals are immutable.
- AI never overwrites a field a person confirmed.
- No LLM identifies a person from a face.
- The R2 bucket stays private.
- The homelab makes outbound calls only.
- While the MVP is locked, new ideas become GitHub issues labelled `post-mvp`. Only Neil can override the lock (SPEC §9–10).

`CLAUDE.md` has the working rules for Claude Code sessions in this repo.
