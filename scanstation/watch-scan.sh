#!/usr/bin/env bash
# Usage: watch-scan.sh [inbox]   (or set RECOLLECT_INBOX; Ctrl-C to stop)
# Polls the Z300 paper sensor once a second; when a print is inserted, scans it
# (enhance off, patched backend) and saves it into the inbox.
# The scan is written as .scan-*.part and renamed when complete, so recollectd never sees a partial file.
# Env: RECOLLECT_SANE_DIR (default ~/recollect-calibration/build-afe), RECOLLECT_INBOX.
# Settings (#2): RECOLLECT_SCAN_SETTINGS (default ~/.config/recollect/scan-settings), read again before every scan.
#   Only "resolution=300" or "resolution=600" is used; anything else is ignored. The app sets it through recollectd.
# Back (#4): while a file named next-is-back sits beside the settings file, the next scan is saved as
#   scan-<time>-back-of-<front time>.png (the back of this loop's last print scan; plain -back when it has none since
#   it started) and the file is removed: one scan only.
# Status (#1): written to <inbox>/.scan-status (state, last scan, count, error) for recollectd to report to the app.
#   States: waiting (no print in), misfeed, jam, no_scanner, error.
# A scan shorter than RECOLLECT_MIN_PRINT_IN inches (default 1) is a misfeed: it goes to <inbox>/misfeeds/.
# Errors are retried with a growing pause (2 s up to 60 s); a scan that hangs is stopped after 5 minutes.
set -uo pipefail
root=${RECOLLECT_SANE_DIR:-$HOME/recollect-calibration/build-afe}
dir=${1:-${RECOLLECT_INBOX:-$HOME/recollect-inbox-test}}; mkdir -p "$dir"
settings=${RECOLLECT_SCAN_SETTINGS:-$HOME/.config/recollect/scan-settings}
backflag=$(dirname "$settings")/next-is-back
min_in=${RECOLLECT_MIN_PRINT_IN:-1}
loops=${RECOLLECT_SCAN_LOOPS:-0}  # tests only: stop after this many tries (0 = run until stopped)
export SANE_CONFIG_DIR=$root/conf LD_LIBRARY_PATH=$root/lib
echo "watching for prints -> $dir  (Ctrl-C to stop)"
n=0; fails=0; tries=0; last_scan=; err_msg=; err_at=
front=  # time stamp of the last print scanned (not a back): the front a back belongs to

status() {  # state; the last problem (kept until the next good scan) goes with it
  printf 'state=%s\nupdated=%s\nlast_scan=%s\nscans=%s\nerror=%s\nerror_at=%s\n' "$1" "$(date +%s)" "$last_scan" "$n" "$err_msg" "$err_at" \
    > "$dir/.scan-status.tmp" && mv "$dir/.scan-status.tmp" "$dir/.scan-status"
}

resolution() {  # the last valid resolution= line of the settings file, else 300
  local r=300 line
  if [[ -r $settings ]]; then
    while IFS= read -r line || [[ -n $line ]]; do
      case $line in resolution=300) r=300 ;; resolution=600) r=600 ;; esac
    done < "$settings"
  fi
  echo "$r"
}

png_height() {  # rows in a PNG (IHDR), or 0 when it is not one
  local sig
  sig=$(od -An -tx1 -N8 "$1" 2>/dev/null | tr -d ' \n')
  [[ $sig == 89504e470d0a1a0a ]] || { echo 0; return; }
  od -An -tu1 -j20 -N4 "$1" | awk '{ print $1 * 16777216 + $2 * 65536 + $3 * 256 + $4 }'
}

failed() {  # state message: report it and wait longer after each failure in a row
  fails=$((fails + 1))
  err_msg=${2//[$'\t\r\n']/ }; err_msg=${err_msg:0:200}; err_at=$(date +%s)
  status "$1"
  echo "scan error ($1): $2"
  local wait=$((2 ** (fails < 6 ? fails : 6)))
  sleep $((wait < 60 ? wait : 60))
}

status waiting
while [[ $loops -eq 0 || $tries -lt $loops ]]; do
  tries=$((tries + 1))
  res=$(resolution)
  back=; [[ -e $backflag ]] && back=-back${front:+-of-$front}  # read when the scan starts: a flag set mid-scan waits
  t0=$(date +%s.%N); tmp="$dir/.scan-$$.png.part"
  if timeout 300 scanimage -d ephoto:ephoto:z300 --resolution "$res" --enhance=no --format=png -o "$tmp" 2> "$dir/.last.err"; then
    rows=$(png_height "$tmp")
    if [[ $rows -eq 0 ]]; then
      rm -f "$tmp"; failed error "The scanner sent something that is not a picture."
    elif awk -v r="$rows" -v d="$res" -v m="$min_in" 'BEGIN { exit !(r < d * m) }'; then
      mkdir -p "$dir/misfeeds"; mv "$tmp" "$dir/misfeeds/misfeed-$(date +%Y%m%d-%H%M%S).png"
      failed misfeed "That print did not go through properly. Feed it again."
    else
      stamp=$(date +%Y%m%d-%H%M%S); f="$dir/scan-$stamp$back.png"; mv "$tmp" "$f"; n=$((n + 1)); fails=0; last_scan=$(date +%s); err_msg=; err_at=
      if [[ -n $back ]]; then rm -f "$backflag"; front=; else front=$stamp; fi
      status waiting
      printf '%d. saved %s (%s bytes, %s dpi, %.1f s)\n' "$n" "$(basename "$f")" "$(stat -c %s "$f")" "$res" "$(echo "$(date +%s.%N) - $t0" | bc)"
      sleep 2
    fi
  else
    code=$?
    rm -f "$tmp"
    err=$(grep -v '^$' "$dir/.last.err" | tail -n 1)
    if grep -q "out of documents" "$dir/.last.err"; then
      [[ $fails -gt 0 ]] && { fails=0; status waiting; }
      sleep 1
    elif [[ $code -eq 124 ]]; then
      failed error "A scan took over 5 minutes and was stopped. Check the scanner, then feed the print again."
    elif grep -qi "jammed" "$dir/.last.err"; then
      failed jam "A print is stuck. Open the scanner and take it out."
    elif grep -qiE "open of device|no SANE devices|Error opening|Invalid argument" "$dir/.last.err"; then
      failed no_scanner "The scanner is not connected or is switched off."
    elif grep -qi "busy" "$dir/.last.err"; then
      failed error "The scanner is busy (another program is using it)."
    else
      failed error "${err:-scanimage failed (exit $code)}"
    fi
  fi
done
