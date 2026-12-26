#!/usr/bin/env bash
# Stores the Resend API key from the repo's .env as the Worker's RESEND_API_KEY secret.
# Reads RESEND_API_KEY_RECOLLECT (or RESEND_API_KEY) from .env; the value goes to wrangler through stdin, never printed.
# Usage: bash scripts/resend-key.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
env="$root/.env"
[ -f "$env" ] || { echo "No .env at $env" >&2; exit 1; }
key=""
for name in RESEND_API_KEY_RECOLLECT RESEND_API_KEY; do
  line="$(grep -E "^(export )?$name=" "$env" | tail -n 1 || true)"
  if [ -n "$line" ]; then
    key="${line#*=}"; key="${key%$'\r'}"; key="${key#\"}"; key="${key%\"}"; key="${key#\'}"; key="${key%\'}"
    [ -n "$key" ] && { echo "Using $name from .env"; break; }
  fi
done
[ -n "$key" ] || { echo "No RESEND_API_KEY_RECOLLECT or RESEND_API_KEY in $env" >&2; exit 1; }
case "$key" in re_*) ;; *) echo "That value doesn't look like a Resend key (expected it to start with re_). Nothing stored." >&2; exit 1 ;; esac
cd "$root/worker"
printf '%s' "$key" | npx wrangler secret put RESEND_API_KEY
echo "Done. Email digests can send from the next run (every 10 minutes)."
