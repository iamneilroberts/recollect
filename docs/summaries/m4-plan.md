# M4 plan: albums and sharing with egress control

_Approved 2026-12-22: all four decisions in section 6 as recommended._

## 1. Goal (SPEC §4 M4)

- Albums: one automatic album per batch, plus manual albums.
- Share link for an album or a photo, expiring and revocable. Downloading an original also counts as leaving the vault.
- Each person has a standing preference (allow, ask me, never) and can override it per photo.
- A photo leaves the vault only if every tagged person permits it. People without accounts are represented by a steward (default: the admin).
- "Ask me" requests wait in the app until the person signs in. A preference change applies at once to existing links.
- **Done when:** a photo with a "never" person does not appear through a share link of its album; an "ask me" person sees a pending request they can approve or deny; revoking a link stops access immediately.

Not in M4 (per DESIGN §6): limiting what signed-in members see inside the vault. See decision 1.

## 2. Egress rule (one function, run at view time)

```
egress(photo, purpose):            # purpose: share link view, original download
  for each face with status confirmed, suggested or auto and a person:
    d = egress_overrides[photo, person] ?? person.egress_pref
    never / deny -> BLOCKED
    ask          -> PENDING (create or reuse an egress_request for that person and photo)
  nothing blocked or pending -> ALLOWED
```

- Suggested and auto faces count as tagged, so an unreviewed match cannot leak a photo. Unknown and ignored faces do not block.
- The person who is asked is the person's linked user if they have one, else their steward.
- An approved request becomes an `allow` override for that photo and person; a denied one becomes `deny`.
- Checked on every request, so a preference change, an approval or a revoke takes effect at once. No caching of decisions.

## 3. Data model (migration 0009)

- `people`: `egress_pref TEXT NOT NULL DEFAULT 'allow' CHECK IN ('allow','ask','never')`, `steward_email TEXT` (NULL means the admin).
- `albums` (id, title, kind 'batch'|'manual', batch_id UNIQUE NULL, created_by, created_at, updated_at). Batch albums are virtual: they follow the batch's photos, so no `album_photos` rows; one row per batch created lazily or by the migration.
- `album_photos` (album_id, photo_id, position, added_by, added_at), manual albums only.
- `shares` (id, token_hash UNIQUE, target_type 'album'|'photo', target_id, allow_download, expires_at, revoked_at, created_by, created_at, last_viewed_at, view_count).
- `egress_overrides` (photo_id, person_id, decision 'allow'|'deny', decided_by, decided_at; PK photo+person).
- `egress_requests` (id, photo_id, person_id, share_id NULL, purpose, status 'pending'|'approved'|'denied', created_at, decided_by, decided_at; UNIQUE pending photo+person).
- `audit_log` (id, at, actor, action, target_type, target_id, detail JSON): share create, revoke, download, preference change, override, request decision.

## 4. Routes

Signed in (Access + users row):
- Albums: `GET /api/albums`, `POST /api/albums`, `PATCH /api/albums/:id`, `DELETE /api/albums/:id` (manual only), `POST /api/albums/:id/photos {photo_ids, remove?}`, `GET /api/albums/:id` (photos plus each photo's egress state for the viewer).
- Shares: `POST /api/shares {target_type, target_id, expires_days (1..365, default 30), allow_download}` returns the link once (token never stored in plain text); `GET /api/shares` (mine; admin sees all); `POST /api/shares/:id/revoke`.
- People: `PATCH /api/people/:id {egress_pref, steward_email}`: only the linked user, their steward, or the admin.
- Overrides: `PUT /api/photos/:id/egress {person_id, decision}` same permission.
- Requests: `GET /api/requests` (waiting on me), `POST /api/requests/:id {decision}`.
- Original download: `/img/original/:id` runs the egress check (purpose download) for everyone, members included.

Public (no sign-in; token is the credential):
- `GET /s/:token` share page (album grid or single photo, read-only, no names of blocked people, no counts that reveal hidden photos).
- `GET /s/:token/img/:kind/:id` web-size or thumb only; original only when allow_download and egress allows.
- Expired, revoked or unknown token: the same 404 page.
- Rate limit per token and IP (simple D1 counter or the Workers rate limiting binding).

## 5. Cloudflare Access

All of recollect.family is behind Access. Public share links need an Access **bypass** application for `recollect.family/s/*` (everyone). The token in `.env` (`CF_ACCESS_TOKEN`, Access: Apps and Policies Edit) can create it; done as a deploy step with Neil's OK. The Worker still verifies the Access JWT on every non-`/s/` route, so the bypass cannot widen anything else.

## 6. Decisions (approved 2026-12-22, all as recommended)

1. **Members inside the vault.** SPEC/DESIGN: every signed-in member sees every photo; M4 controls only what leaves. Option: "never" also hides a photo from other members (an override; adds the check to every list and image route).
2. **Default preference.** Recommended: `allow` for people without an account (their steward, you, is the one sharing); `ask me` for people with an account (Tanya, Milo), so they are asked before their photos leave.
3. **Who can share.** Recommended: any member can create share links; the egress rule protects everyone in the photos.
4. **Share page address.** Recommended: `recollect.family/s/<token>` with the Access bypass in section 5.

## 7. Build plan

- Worker (one builder): migration 0009, `egress.ts` (the one function plus request creation), albums, shares, people/override/request routes, public `/s/` routes, original-download check, audit log, tests for the three acceptance cases and for suggested/auto faces blocking, token hashing, expiry, revoke, rate limit.
- Web (one builder): Albums tab (batch albums + manual albums, add/remove from select mode), Share sheet (expiry, download toggle, copy / share-sheet link, list of my links with revoke), person page preference control, per-photo "who allows sharing" panel, Requests card in Review, public share page.
- Then: integration review (independent reviewer), backup, migration, deploy, Access bypass, acceptance run with Neil.

Estimate: about 2 days of build per DESIGN §11; with two parallel builders about 2–3 hours of wall time plus review.

## 8. Build contract (both builders code to this)

**Preference.** `people.egress_pref` NULL means the default: `ask` if a `users` row links to the person, else `allow`. So linking an account later flips the default by itself. `steward_email` NULL means any admin. "Can decide for person P" = the user linked to P, P's steward, or any admin.

**Public share page is server-rendered by the Worker** (plain HTML, inline CSS, no SPA assets), because everything outside `/s/*` stays behind Access, including `/assets/*`. The web builder does not build it.

JSON shapes (ImgInfo = `{id, copies_v, rotation}`; ListMeta = `{caption, date_label, enrich_status}`):

- `GET /api/albums` → `{albums: [{id, title, kind: "batch"|"manual", batch_id, photo_count, cover: ImgInfo|null, updated_at}]}` (batch albums for every batch with photos, manual albums, newest first).
- `GET /api/albums/:id` → `{album: {id, title, kind, batch_id}, photos: [ImgInfo & ListMeta & {egress: "allowed"|"pending"|"blocked"}]}`. Batch album ids are `batch:<batch_id>`.
- `POST /api/albums {title, photo_ids?}` → `{album}`; `PATCH /api/albums/:id {title}`; `DELETE /api/albums/:id` (manual only; 400 for batch albums); `POST /api/albums/:id/photos {photo_ids ≤500, remove?: true}` → `{count}` (manual only).
- `POST /api/shares {target_type: "album"|"photo", target_id, expires_days: 1..365 (default 30), allow_download: bool}` → `{share: Share, url}`; the url (`https://<host>/s/<token>`) is returned only here.
- `GET /api/shares?target_type=&target_id=` → `{shares: Share[]}`, Share = `{id, target_type, target_id, title, allow_download, expires_at, revoked_at, created_by, created_at, view_count, last_viewed_at, visible, pending, blocked}` (counts computed now). Members see their own; admins see all.
- `POST /api/shares/:id/revoke` → `{ok: true}` (creator or admin).
- `GET /api/photos/:id/egress` → `{state: "allowed"|"pending"|"blocked", people: [{person_id, name, pref: "allow"|"ask"|"never", pref_is_default: bool, override: "allow"|"deny"|null, decision: "allow"|"ask"|"never"|"deny", can_edit: bool}]}`.
- `PUT /api/photos/:id/egress {person_id, decision: "allow"|"deny"|null}` (null clears the override) → same shape as GET.
- `PATCH /api/people/:id {egress_pref: "allow"|"ask"|"never"|null, steward_email?: string|null}`; `GET /api/people/:id` adds `{egress_pref, effective_pref, steward_email, can_edit_egress}` to the person.
- `GET /api/requests` → `{requests: [{id, photo: ImgInfo, person: {id, name}, purpose: "share"|"download", share_title, requested_by, created_at}]}` (pending ones I can decide); `POST /api/requests/:id {decision: "approve"|"deny"}` → `{ok: true}`.
- `GET /api/me` adds nothing new (already `{email, role, person_id}`; check and keep).
- `GET /api/review` totals add `requests` (count I can decide).
- Original download: `/img/original/:id` runs egress (purpose download) for members too: 403 `{error, state}` when blocked or pending (pending creates the requests).
- Public: `GET /s/:token` (HTML page: album grid or single photo, captions and date labels, no names of blocked people, no hidden counts); `GET /s/:token/img/thumb|web/:id`; `GET /s/:token/img/original/:id` only when allow_download and allowed. Unknown, expired or revoked token, or a photo not in the target or not allowed: identical 404. `Cache-Control: private, no-store` on all `/s/` responses. A share view of a pending photo creates the requests (purpose share) and does not show the photo.
