#!/usr/bin/env bash
# Usage: watch-scan.sh [inbox]   (or set RECOLLECT_INBOX; Ctrl-C to stop)
# Polls the Z300 paper sensor once a second; when a print is inserted, scans it
# (300 dpi, enhance off, patched backend) and saves it into the inbox.
# The scan is written as .scan-*.part and renamed when complete, so recollectd never sees a partial file.
# Env: RECOLLECT_SANE_DIR (default ~/recollect-calibration/build-afe), RECOLLECT_INBOX.
set -uo pipefail
root=${RECOLLECT_SANE_DIR:-$HOME/recollect-calibration/build-afe}
dir=${1:-${RECOLLECT_INBOX:-$HOME/recollect-inbox-test}}; mkdir -p "$dir"
export SANE_CONFIG_DIR=$root/conf LD_LIBRARY_PATH=$root/lib
echo "watching for prints -> $dir  (Ctrl-C to stop)"
n=0
while true; do
  t0=$(date +%s.%N); tmp="$dir/.scan-$$.png.part"
  if scanimage -d ephoto:ephoto:z300 --resolution 300 --enhance=no --format=png -o "$tmp" 2> "$dir/.last.err"; then
    f="$dir/scan-$(date +%Y%m%d-%H%M%S).png"; mv "$tmp" "$f"; n=$((n + 1))
    printf '%d. saved %s (%s bytes, %.1f s)\n' "$n" "$(basename "$f")" "$(stat -c %s "$f")" "$(echo "$(date +%s.%N) - $t0" | bc)"
    sleep 2
  else
    rm -f "$tmp"
    grep -q "out of documents" "$dir/.last.err" || { echo "scan error:"; cat "$dir/.last.err"; sleep 5; }
    sleep 1
  fi
done
