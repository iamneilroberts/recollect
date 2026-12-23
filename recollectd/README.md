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
