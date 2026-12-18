# M0 plan and contract (2026-12-18)

Slice: SPEC section 4, M0. Branch `m0-scan-to-vault`.

## Decisions by Neil (2026-12-18)

- Host: `recollect.family` (bought by Neil 2026-12-18), Worker custom domain. The workers.dev address is turned off, so there is one Access application.
- Allow-list: Neil's email only.
- Homelab auth is two layers: a Cloudflare Access service token (Access lets it through and issues a JWT) plus the Worker's own agent key.

## Layout

```
worker/     Cloudflare Worker: TypeScript, Hono, wrangler. D1 migrations in worker/migrations/.
web/        Gallery UI: React + Vite, built to web/dist, served by the Worker as static assets.
recollectd/ Homelab daemon: Python 3.12, uv. Watches inbox/, crops, makes copies, uploads.
scanstation/watch-scan.sh   Scan-on-insert loop (from ~/recollect-calibration/scripts/watch-scan.sh).
deploy/systemd/             User units for the scan loop and recollectd.
```

## Cloudflare resources (created at deploy, with Neil's OK)

- Worker `recollect`, R2 bucket `recollect-vault` (binding `BUCKET`, private), D1 `recollect` (binding `DB`).
- Vars: `ACCESS_TEAM_DOMAIN` (e.g. `https://<team>.cloudflareaccess.com`), `ACCESS_AUD`, `AGENT_CLIENT_ID` (the service token's client id). Secret: `AGENT_KEY`.
- Allow-listed emails are rows in `users`, seeded by a command at deploy. No email is committed to the repo.

## Auth (every request)

- The Worker verifies the Access JWT from the `Cf-Access-Jwt-Assertion` header: signature against `${ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, `aud` contains `ACCESS_AUD`, `iss` equals `ACCESS_TEAM_DOMAIN`, not expired. There is no setting, env var or header that skips this.
- `/api/*`, `/img/*`: JWT must carry `email`, and that email (lowercased) must be in `users`. Missing or bad JWT gives 401, unknown email gives 403.
- `/agent/*`: JWT must carry `common_name` equal to `AGENT_CLIENT_ID`, and `Authorization: Bearer <AGENT_KEY>` must match (constant-time). Otherwise 401.

## D1 (migration 0001)

- `users(id, email UNIQUE, role CHECK admin|member, created_at)`
- `photos(id TEXT PK, sha256 UNIQUE, status CHECK uploading|ready, ext, bytes, width, height, dpi, print_w_in, print_h_in, source_name, created_at, ready_at)`. Index on `(status, ready_at)`.

Only the M0 columns. Later slices add columns by migration.

## Agent routes (homelab)

1. `POST /agent/photos` JSON `{sha256, ext:"png"|"jpg"|"tif", bytes, width, height, dpi|null, source_name, print_w_in|null, print_h_in|null}`. Width and height are the scan's; the print size in inches comes from the daemon's crop.
   Returns `{id, status}`. Same sha256 again returns the existing row (idempotent). Row starts `uploading`. `id` is a ULID-style sortable id.
2. `PUT /agent/photos/:id/original` raw body, `Content-Type` image/png, image/jpeg or image/tiff. Streamed to R2 `originals/{id}.{ext}` with R2's `sha256` integrity option set to the row's sha256, so R2 refuses a mismatch. Refused (409) once the row is `ready`: originals are immutable.
3. `PUT /agent/photos/:id/web` and `PUT /agent/photos/:id/thumb`, `Content-Type: image/webp`. Stored at `web/{id}.webp`, `thumb/{id}.webp`.
4. `POST /agent/photos/:id/complete`. The Worker `head`s all three objects, checks the original's stored sha256 equals the row's, then sets `ready` and `ready_at`. Returns `{id, status:"ready", sha256}`; 409 with a reason if something is missing or mismatched.

## Browser routes

- `GET /api/me` returns `{email, role}`.
- `GET /api/photos?limit=60&before=<ready_at cursor>` returns ready photos, newest first: `{photos:[{id, ready_at, width, height, print_w_in, print_h_in}], next}`.
- `GET /img/:kind/:id`, kind `thumb|web|original`. Streams from R2 with the right content type and `Cache-Control: private`. 404 for unknown or not-ready.
- Static UI: everything else. The whole hostname sits behind Access.

## recollectd (homelab)

- Config from env (systemd `EnvironmentFile=~/.config/recollect/recollectd.env`): `RECOLLECT_URL`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, `AGENT_KEY`, `RECOLLECT_INBOX`, `RECOLLECT_WORK`.
- Every 2 s, sweep `inbox/` for non-hidden `*.png|*.jpg|*.jpeg|*.tif|*.tiff` whose size is unchanged since the last sweep.
- Stage 0 for M0 only: the original is the scan file's exact bytes, uploaded unchanged (sha256, pixel size and dpi are of that file). The print box is found by columns only (the scanner's trim already removes the dark lead-in rows): a column is background when under 2% of its pixels differ from the edge-background median by more than 20 levels. The crop (box plus a 0.05 in margin) is used only for the web copy (longest side 2048, WebP), the thumb (400, WebP) and the print size in inches.
- Changed 2026-12-18 after review: the first build stored the crop as the original, using the `prep.py` row-and-column method. On the 20 test scans that method cut picture content off 6 dark prints, and the local scan would then have been deleted. Storing the scan as is follows DESIGN section 7 ("stored exactly as scanned"). DESIGN 3.1 ("stores that lossless crop as the original") is superseded. Cost: about 2x R2 storage per photo.
- Upload with steps 1 to 4. The local scan is deleted only after `complete` returns `ready` with the matching sha256. On any failure the file stays in `inbox/` and is retried with backoff. A file that cannot be decoded moves to `inbox/rejected/`.
- Not in M0: duplicates by perceptual hash, blur, rotation, color stats, batches, the job runner.

## Acceptance (SPEC M0)

10 prints fed in a row all appear in the gallery on a second device within 60 s each, and a signed-out request for any image is refused.
