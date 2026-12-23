#!/usr/bin/env bash
# One-shot, rerunnable homelab install for Recollect (no sudo).
# Usage: bash deploy/install-homelab.sh [--reconfigure] [--no-check] [--strict] [--dry-run]
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SYSTEMCTL=${SYSTEMCTL:-systemctl}
LOGINCTL=${LOGINCTL:-loginctl}
UV=${UV:-uv}
CURL=${CURL:-curl}

RECONFIGURE=0 NOCHECK=0 STRICT=0 DRY=0
for a in "$@"; do
  case "$a" in
    --reconfigure) RECONFIGURE=1 ;;
    --no-check) NOCHECK=1 ;;
    --strict) STRICT=1 ;;
    --dry-run) DRY=1 ;;
    -h|--help) sed -n '2,3p' "$0"; exit 0 ;;
    *) echo "Unknown option: $a (try --help)" >&2; exit 2 ;;
  esac
done

ENV_DIR="$HOME/.config/recollect"
ENV_FILE="$ENV_DIR/recollectd.env"
UNIT_DIR="$HOME/.config/systemd/user"
EXAMPLE="$REPO/deploy/systemd/recollectd.env.example"
MARK="# optional import keys asked by install-homelab.sh"

say()  { printf '%s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
run()  { if [ "$DRY" = 1 ]; then say "[dry-run] $*"; else "$@"; fi; }

# --- env file helpers -------------------------------------------------------
getkey() { # getkey KEY -> value of the last uncommented KEY= line (quotes stripped)
  [ -f "$ENV_FILE" ] || return 0
  K="$1" awk -F= '$1==ENVIRON["K"] {v=substr($0,index($0,"=")+1)} END{gsub(/^["\x27]|["\x27]$/,"",v); print v}' "$ENV_FILE"
}
haskey() { [ -f "$ENV_FILE" ] && grep -q "^$1=" "$ENV_FILE"; }
setkey() { # setkey KEY VALUE: replace the first KEY= line in place, drop duplicates, else append
  [ "$DRY" = 1 ] && { say "[dry-run] set $1 in $ENV_FILE"; return 0; }
  local tmp; tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  K="$1" V="$2" awk 'BEGIN{k=ENVIRON["K"]; v=ENVIRON["V"]}
    index($0,k "=")==1 { if (!done) { print k "=" v; done=1 } ; next }
    {print}
    END{ if (!done) print k "=" v }' "$ENV_FILE" >"$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$ENV_FILE"
}
is_placeholder() { case "$1" in ""|*replace-me*|*example*|*/home/YOU*) return 0 ;; *) return 1 ;; esac; }

# ask "prompt" default secret(0/1) required(0/1) -> sets REPLY_VAL. EOF: required -> die, else empty.
ask() {
  local prompt="$1" def="$2" secret="$3" required="$4" shown="" ans=""
  while :; do
    [ -n "$def" ] && [ "$secret" = 0 ] && shown=" [$def]"
    [ -n "$def" ] && [ "$secret" = 1 ] && shown=" [Enter keeps the current one]"
    printf '%s%s: ' "$prompt" "$shown" >&2
    if [ "$secret" = 1 ] && [ -t 0 ]; then
      read -rs ans || { echo >&2; ans=""; [ "$required" = 1 ] && die "No input for: $prompt"; }
      echo >&2
    else
      read -r ans || { echo >&2; [ "$required" = 1 ] && [ -z "$def" ] && die "No input for: $prompt"; ans=""; }
    fi
    [ -z "$ans" ] && ans="$def"
    if [ -z "$ans" ] && [ "$required" = 1 ]; then say "This one is needed." >&2; continue; fi
    case "$ans" in *[[:space:]]*) say "No spaces or tabs please." >&2; def=""; continue ;; esac
    REPLY_VAL="$ans"; return 0
  done
}

# --- 1. prerequisites -------------------------------------------------------
say "== Checking prerequisites"
missing=0
if ! command -v "$UV" >/dev/null 2>&1; then
  warn "uv is not installed. It runs the Python daemon. Install: curl -LsSf https://astral.sh/uv/install.sh | sh"
  missing=1
elif ! "$UV" python find 3.12 >/dev/null 2>&1; then
  warn "Python 3.12 was not found. uv can fetch it; 'uv sync' below will do that, or run: uv python install 3.12"
fi
if ! "$SYSTEMCTL" --user show-environment >/dev/null 2>&1; then
  warn "'systemctl --user' is not available here (no systemd user session). Log in directly or via ssh with a normal session, not 'su'."
  missing=1
fi
[ "$missing" = 1 ] && [ "$DRY" = 0 ] && die "Fix the items above, then run this again."
command -v scanimage >/dev/null 2>&1 || say "  optional: scanimage not found (only needed for the scanner loop; skipping that is fine)."
command -v heif-convert >/dev/null 2>&1 || say "  optional: heif-convert not found. It is needed to import iPhone HEIC photos (they wait in the folder until it is there). Install: sudo apt install libheif-examples"
[ -f "$EXAMPLE" ] || die "Missing $EXAMPLE; is this a full Recollect checkout?"

# --- 2. python deps ---------------------------------------------------------
say "== Installing Python dependencies (uv sync --frozen)"
if [ "$DRY" = 1 ]; then say "[dry-run] (cd $REPO/recollectd && $UV sync --frozen)"
else (cd "$REPO/recollectd" && "$UV" sync --frozen); fi

# --- 3. env file ------------------------------------------------------------
say "== Settings file: $ENV_FILE"
if [ ! -f "$ENV_FILE" ]; then
  if [ "$DRY" = 1 ]; then say "[dry-run] create $ENV_FILE from the example (chmod 600)"
  else mkdir -p "$ENV_DIR"; cp "$EXAMPLE" "$ENV_FILE"; fi
fi
[ "$DRY" = 1 ] || chmod 600 "$ENV_FILE"
ENV_SHOW="$ENV_FILE"
if [ "$DRY" = 1 ] && [ ! -f "$ENV_FILE" ]; then ENV_FILE=/dev/null; fi

prompt_key() { # KEY "Question" default secret
  local key="$1" q="$2" def="$3" secret="$4" cur; cur="$(getkey "$key")"
  if [ "$RECONFIGURE" = 0 ] && ! is_placeholder "$cur"; then return 0; fi
  if [ "$DRY" = 1 ]; then say "[dry-run] would ask: $q"; return 0; fi
  if ! is_placeholder "$cur"; then def="$cur"; elif [ "$secret" = 1 ]; then def=""; fi
  ask "$q" "$def" "$secret" 1
  setkey "$key" "$REPLY_VAL"
}
prompt_key RECOLLECT_URL "Recollect website address (e.g. https://recollect.yourname.workers.dev)" "" 0
prompt_key CF_ACCESS_CLIENT_ID "Cloudflare Access service token: Client ID" "" 0
prompt_key CF_ACCESS_CLIENT_SECRET "Cloudflare Access service token: Client Secret (typing is hidden)" "" 1
prompt_key AGENT_KEY "Agent key (typing is hidden)" "" 1
prompt_key RECOLLECT_INBOX "Inbox folder (scans dropped here are picked up)" "$HOME/recollect-inbox" 0
prompt_key RECOLLECT_WORK "Work folder (temporary files)" "$HOME/recollect-work" 0

if [ "$DRY" = 0 ] && { [ "$RECONFIGURE" = 1 ] || ! grep -qF "$MARK" "$ENV_FILE"; }; then
  say "Optional: import existing scans or photos. Leave empty to skip."
  def="$(getkey RECOLLECT_IMPORT_DIR)"
  ask "Folder of existing scans or photos to keep importing (files stay where they are)" "$def" 0 0
  [ -n "$REPLY_VAL" ] && setkey RECOLLECT_IMPORT_DIR "$REPLY_VAL"
  def="$(getkey RECOLLECT_IMPORT_BATCH)"
  ask "Batch id for those imports (the part of the batch page address after /batches/)" "$def" 0 0
  [ -n "$REPLY_VAL" ] && setkey RECOLLECT_IMPORT_BATCH "$REPLY_VAL"
  grep -qF "$MARK" "$ENV_FILE" || printf '%s\n' "$MARK" >>"$ENV_FILE"
fi

if [ "$DRY" = 0 ]; then
  for k in RECOLLECT_INBOX RECOLLECT_WORK; do mkdir -p "$(getkey $k)"; done
  [ -n "$(getkey RECOLLECT_IMPORT_DIR)" ] && ! [ -d "$(getkey RECOLLECT_IMPORT_DIR)" ] && warn "RECOLLECT_IMPORT_DIR does not exist yet: $(getkey RECOLLECT_IMPORT_DIR)"
fi

# --- 4. credential check ----------------------------------------------------
if [ "$NOCHECK" = 1 ] || [ "$DRY" = 1 ]; then
  say "== Skipping the credential check"
else
  say "== Checking the credentials"
  url="$(getkey RECOLLECT_URL)"; url="${url%/}"
  rc=0
  # headers on stdin (-H @-), so the secrets never show in the process list
  code="$(printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\nAuthorization: Bearer %s\n' \
    "$(getkey CF_ACCESS_CLIENT_ID)" "$(getkey CF_ACCESS_CLIENT_SECRET)" "$(getkey AGENT_KEY)" |
    "$CURL" -sS -o /dev/null -w '%{http_code}' -H @- "$url/agent/check" 2>/dev/null)" || rc=$?
  bad=""
  if [ "$rc" != 0 ] || [ "$code" = 000 ]; then bad="cannot reach RECOLLECT_URL ($url). Check the address and this machine's internet."
  else case "$code" in
    200) say "  OK: the Worker accepted the credentials." ;;
    401|403) bad="the Access service token or AGENT_KEY is wrong (or the service token is not in the Access policy for /agent/*)." ;;
    301|302|303|307|308) bad="Access is not letting the service token through: add it to the Access application's Service Auth policy." ;;
    *) bad="unexpected answer (HTTP $code) from $url/agent/check." ;;
  esac; fi
  if [ -n "$bad" ]; then
    [ "$STRICT" = 1 ] && die "Credential check failed: $bad"
    warn "Credential check failed: $bad Continuing; fix it and run: bash deploy/install-homelab.sh --reconfigure"
  fi
fi

# --- 5. systemd user units --------------------------------------------------
say "== Installing systemd user units into $UNIT_DIR"
case "$REPO" in *[[:space:]]*|*%*) die "Repo path '$REPO' has spaces or %; move the checkout to a plain path." ;; esac
UVBIN="$(command -v "$UV")"
run mkdir -p "$UNIT_DIR"
for f in recollectd.service recollect-scan.service recollect-backup.service recollect-backup.timer; do
  content="$(cat "$REPO/deploy/systemd/$f")"
  if [ "$REPO" != "$HOME/dev/recollect" ]; then content="${content//%h\/dev\/recollect/$REPO}"; fi
  content="${content//%h\/.local\/bin\/uv/$UVBIN}"
  if [ "$DRY" = 1 ]; then say "[dry-run] write $UNIT_DIR/$f"; else printf '%s\n' "$content" >"$UNIT_DIR/$f"; fi
done
run "$SYSTEMCTL" --user daemon-reload
run "$SYSTEMCTL" --user enable recollectd.service recollect-backup.timer
run "$SYSTEMCTL" --user restart recollectd.service
run "$SYSTEMCTL" --user start recollect-backup.timer
if command -v scanimage >/dev/null 2>&1; then
  if [ "$DRY" = 0 ] && [ "$("$SYSTEMCTL" --user is-enabled recollect-scan.service 2>/dev/null || true)" = enabled ]; then
    run "$SYSTEMCTL" --user restart recollect-scan.service
  elif [ "$DRY" = 1 ]; then say "[dry-run] would ask whether to enable the scanner loop"
  else
    printf 'Enable the scan-on-insert scanner loop (recollect-scan.service)? [y/N]: ' >&2
    read -r yn || yn=""
    case "$yn" in [yY]*) run "$SYSTEMCTL" --user enable --now recollect-scan.service ;; *) say "  scanner loop left off." ;; esac
  fi
fi

# --- 6. summary -------------------------------------------------------------
cat <<MSG

== Done$( [ "$DRY" = 1 ] && echo " (dry run: nothing was written)")
  Settings file:  $ENV_SHOW
  Logs:           journalctl --user -u recollectd -f
  Change a value: bash deploy/install-homelab.sh --reconfigure

  To keep the daemon running when you are logged out, run once (needs your admin password):
    sudo loginctl enable-linger $USER

  Next: start a batch on the Recollect website, then put scans in the inbox:
    $(getkey RECOLLECT_INBOX)
MSG
