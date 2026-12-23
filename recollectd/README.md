# recollectd

Watches the inbox, crops each scan to the print, makes web/thumb copies and uploads to the Recollect Worker. Deletes the inbox file only after the Worker confirms `ready` with a matching sha256.

Install (from the repo root):

```
bash deploy/install-homelab.sh
```

It installs the Python dependencies, asks for the website address and keys (only the ones not set yet), checks them against the Worker, and installs and starts the systemd user units. Safe to rerun. Options: `--reconfigure` asks every question again, `--no-check` skips the credential check, `--dry-run` shows what it would do and writes nothing.

By hand:

```
cd recollectd && uv sync
mkdir -p ~/.config/recollect ~/.config/systemd/user && cp ../deploy/systemd/recollectd.env.example ~/.config/recollect/recollectd.env && chmod 600 ~/.config/recollect/recollectd.env
```

Edit `~/.config/recollect/recollectd.env`, then:

```
cp ../deploy/systemd/*.service ../deploy/systemd/*.timer ~/.config/systemd/user/ && systemctl --user daemon-reload
systemctl --user enable --now recollectd.service recollect-backup.timer
```

(The units assume the repo is at `~/dev/recollect`; the install script fixes the paths for other locations. Add `recollect-scan.service` to the enable line if you use the scanner loop.)

Logs: `journalctl --user -u recollectd -f`. Run by hand: `set -a; . ~/.config/recollect/recollectd.env; set +a; uv run recollectd`. Tests: `uv run pytest`.

## Importing a folder or a .zip (#6, #32)

Photos that are already on a disk (a phone or camera library, a folder of old scans, a shared album downloaded as a .zip) go into one batch. Set the batch's **What's in this batch** on its page first (prints, digital photos, negatives, slides, documents): it decides how each file is processed.

```
set -a; . ~/.config/recollect/recollectd.env; set +a; uv run python -m recollectd.importer --list
```
```
set -a; . ~/.config/recollect/recollectd.env; set +a; uv run python -m recollectd.importer ~/Pictures/2009 --batch <batch id>
```

Subfolders and .zip files inside are included; files stay where they are. It prints progress per file and a total. A rerun skips what was sent before (`imports.sqlite` in `RECOLLECT_DATA`), and a picture already in the vault is not added twice. `--watch` keeps checking the folder every 30 seconds. To have the daemon do that all the time, set `RECOLLECT_IMPORT_DIR` and `RECOLLECT_IMPORT_BATCH` in the env file and restart it.

iPhone HEIC files need `heif-convert` (`sudo apt install libheif-examples`); the HEIC stays the original and the copies are made from it.

iCloud and Google Photos shared albums cannot be read directly: iCloud has no public API (only scraping its web page), and Google Photos no longer lets an app read albums it did not create (the 2025 API change; the Picker API needs a Google Cloud OAuth app and the person signing in each time). Download the album as a .zip ("Download all" on the web page) and import the .zip.
