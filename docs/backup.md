# Backup and restore

A second copy of the archive lives on the homelab disk, outside Cloudflare.
The homelab only makes outbound calls: it asks the Worker for the data.

## What is backed up

- **Database (D1):** every table, saved as one `.jsonl` file per table plus `schema.json`, in `db/<timestamp>/`. `db/latest` points at the newest. The last 14 are kept.
- **Originals (R2):** every `originals/<id>.<ext>`, checked against its sha256. Existing files are never overwritten or deleted.
- **Not backed up:** the web and thumb copies. They can be made again from the originals. `recollectd/scripts/backfill_enhance.py` does this for photos in the vault (it reads originals from R2 and writes new web/thumb copies and the `enhance` setting); the daemon makes them for new scans. Restore originals first.

Default folder: `/media/storage/recollect/backup/` (change with `--root` or `RECOLLECT_BACKUP_ROOT`). `last-run.json` there shows the last result.

## Turn it on

The service uses the same env file as the daemon (`~/.config/recollect/recollectd.env`).

```
ln -s ~/dev/recollect/deploy/systemd/recollect-backup.service ~/dev/recollect/deploy/systemd/recollect-backup.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now recollect-backup.timer
systemctl --user start recollect-backup.service
journalctl --user -u recollect-backup.service -n 20
```

Test by hand: `cd recollectd && uv run python -m recollectd.backup --root /tmp/b`. Add `--verify-all` now and then to re-check every file on disk.

## Restore the database

Only into an EMPTY database. Running it on a database that already has tables will fail or duplicate rows.

```
cd recollectd && uv run python -m recollectd.backup restore-sql --snapshot /media/storage/recollect/backup/db/latest --out /tmp/restore.sql
cd ../worker && npx wrangler d1 execute recollect --remote --file /tmp/restore.sql
```

## Restore the originals

Puts every backed-up original back into the bucket (an original already there gets the same bytes again). This writes to the live bucket, so run it only for a real restore:

```
bash recollectd/scripts/restore_originals.sh
```

Then re-make the web/thumb copies (see above).
