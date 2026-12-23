#!/usr/bin/env bash
# Put backed-up originals back into the R2 bucket. Usage: restore_originals.sh [BACKUP_ROOT]
# Run from anywhere; needs wrangler logged in. Writes every file; an object already there gets the same bytes again.
set -euo pipefail
root="${1:-${RECOLLECT_BACKUP_ROOT:-/media/storage/recollect/backup}}"
cd "$(dirname "$0")/../../worker"
for f in "$root"/originals/*; do
  b="$(basename "$f")"
  [[ "$b" == .part-* ]] && continue
  npx wrangler r2 object put "recollect-vault/originals/$b" --file "$f" --remote
done
