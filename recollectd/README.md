# recollectd

Watches the inbox, crops each scan to the print, makes web/thumb copies and uploads to the Recollect Worker. Deletes the inbox file only after the Worker confirms `ready` with a matching sha256.

Install (from the repo root):

```
cd recollectd && uv sync
mkdir -p ~/.config/recollect ~/.config/systemd/user && cp ../deploy/systemd/recollectd.env.example ~/.config/recollect/recollectd.env && chmod 600 ~/.config/recollect/recollectd.env
```

Edit `~/.config/recollect/recollectd.env`, then:

```
cp ../deploy/systemd/*.service ~/.config/systemd/user/ && systemctl --user daemon-reload
systemctl --user enable --now recollectd.service recollect-scan.service
```

Logs: `journalctl --user -u recollectd -f`. Run by hand: `set -a; . ~/.config/recollect/recollectd.env; set +a; uv run recollectd`. Tests: `uv run pytest`.
