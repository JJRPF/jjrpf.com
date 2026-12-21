#!/bin/bash
# get-installer-logs.sh: collect the Aurora installer's logs on a Mac and
# upload them to the jjrpf.com text drop (/d), then print a private link.
#
# Run it (macOS):
#   curl -fsSL https://jjrpf.com/d/get-installer-logs.sh -o /tmp/get-installer-logs.sh && bash /tmp/get-installer-logs.sh
#
# What it collects, and nothing else:
#   - the newest files in ~/Library/Logs/<installer folder>/ (found by name,
#     anything with "aurora" in it), including a diagnostics subfolder
#   - names and sizes only (never contents) of ~/Library/Application Support/*/*/staging/
#   - today's and yesterday's sleep/wake lines from `pmset -g log`
#   - sw_vers, the Mac model, and free space on the startup volume
#
# The upload is authenticated with the site's STATUS_TOKEN, read from
# 1Password with the op CLI. The token is never printed or logged.
#
# Options:
#   --no-upload   save the bundle in the current folder instead of uploading
#   --publish     also store this script at jjrpf.com/d/get-installer-logs.sh (no expiry)
#   --help        show this help
#
# Environment overrides:
#   STATUS_TOKEN        use this token and skip 1Password
#   STATUS_TOKEN_REF    an op:// secret reference to read instead of the item below
#   STATUS_TOKEN_ITEM   1Password item title (default "jjrpf.com STATUS_TOKEN");
#                       the field tried is "credential", then "password", then "token"
#   INSTALLER_LOG_DIR   the installer's log folder, if the search doesn't find it
#   LOGS_TTL            seconds the upload is kept (default 259200 = 3 days, max 2592000)
#   DROP_URL            upload endpoint (default https://jjrpf.com/d)

set -u
umask 077

DROP_URL="${DROP_URL:-https://jjrpf.com/d}"
LOGS_TTL="${LOGS_TTL:-259200}"
ITEM="${STATUS_TOKEN_ITEM:-jjrpf.com STATUS_TOKEN}"
MAX_TOTAL=1000000      # the drop takes up to 1 MiB of UTF-8 text
MAX_FILES=8            # newest log files included per folder
NEWEST_CAP=400000      # bytes kept from the end of the newest log
OTHER_CAP=100000       # bytes kept from the end of each older log
PMSET_LINES=1500

UPLOAD=1
PUBLISH=0
SELF="$0"
for arg in "$@"; do
  case "$arg" in
    --no-upload) UPLOAD=0 ;;
    --publish) PUBLISH=1 ;;
    -h|--help) sed -n '2,/^[^#]/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*" >&2; }
die() { say "error: $*"; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/installer-logs.XXXXXX")" || die "could not make a temp folder"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
trap 'exit 130' INT TERM

OUT="$WORK/bundle.txt"
: > "$OUT"

# Keep only valid UTF-8 (the drop refuses anything else).
clean_utf8() {
  if iconv -c -f UTF-8 -t UTF-8 </dev/null >/dev/null 2>&1; then
    iconv -c -f UTF-8 -t UTF-8 2>/dev/null
  else
    LC_ALL=C tr -cd '\11\12\15\40-\176'
  fi
}

section() { printf '\n===== %s =====\n' "$*" >> "$OUT"; }
run() {   # run a command into the bundle, or note that it isn't there
  printf '$ %s\n' "$*" >> "$OUT"
  if command -v "$1" >/dev/null 2>&1; then
    "$@" 2>&1 | clean_utf8 >> "$OUT"
  else
    printf '(%s is not available on this machine)\n' "$1" >> "$OUT"
  fi
}
fsize() { wc -c < "$1" 2>/dev/null | tr -d ' '; }
if [ "$(uname -s)" = Darwin ]; then
  fmtime() { stat -f '%Sm' -t '%Y-%m-%d %H:%M:%S' "$1" 2>/dev/null || echo '?'; }
else
  fmtime() { date -r "$1" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo '?'; }
fi

# Newest regular files in a folder (no deeper than its own subfolders), newest first.
newest_files() {
  # -exec ... + runs nothing when there are no matches (xargs would list the current folder).
  find "$1" -maxdepth "$2" -type f ! -name '.*' -exec ls -t {} + 2>/dev/null | head -n "$MAX_FILES"
}

add_file() {   # add_file <path> <byte cap>
  local f="$1" cap="$2" size
  size="$(fsize "$f")"; size="${size:-0}"
  if [ -s "$f" ] && ! LC_ALL=C grep -Iq . "$f" 2>/dev/null; then
    printf '\n----- %s (%s bytes, %s): binary, skipped -----\n' "$f" "$size" "$(fmtime "$f")" >> "$OUT"
    return
  fi
  if [ "$size" -gt "$cap" ]; then
    printf '\n----- %s (%s bytes, %s): last %s bytes -----\n' "$f" "$size" "$(fmtime "$f")" "$cap" >> "$OUT"
    tail -c "$cap" "$f" | clean_utf8 >> "$OUT"
  else
    printf '\n----- %s (%s bytes, %s) -----\n' "$f" "$size" "$(fmtime "$f")" >> "$OUT"
    clean_utf8 < "$f" >> "$OUT"
  fi
}

say "Collecting Aurora installer logs..."

printf 'Aurora installer logs, collected %s\n' "$(date '+%Y-%m-%d %H:%M:%S %z')" >> "$OUT"

section "System"
run sw_vers
run uname -m
if command -v sysctl >/dev/null 2>&1; then
  printf '$ sysctl -n hw.model\n%s\n' "$(sysctl -n hw.model 2>/dev/null || echo '(unavailable)')" >> "$OUT"
fi

section "Free space on the startup volume"
run df -h /
if command -v diskutil >/dev/null 2>&1; then
  printf '$ diskutil info / (space lines)\n' >> "$OUT"
  diskutil info / 2>&1 | grep -iE 'Volume Name|Container|Free Space|Available|Total Size' | clean_utf8 >> "$OUT"
fi

section "Installer logs"
LOGROOT="$HOME/Library/Logs"
LOGDIRS="$WORK/logdirs"
if [ -n "${INSTALLER_LOG_DIR:-}" ]; then
  printf '%s\n' "$INSTALLER_LOG_DIR" > "$LOGDIRS"
else
  find "$LOGROOT" -mindepth 1 -maxdepth 1 -type d -iname '*aurora*' 2>/dev/null > "$LOGDIRS"
fi
if [ ! -s "$LOGDIRS" ]; then
  printf 'No folder with "aurora" in its name in %s.\n' "$LOGROOT" >> "$OUT"
  printf 'Folders there (names only):\n' >> "$OUT"
  ls -1 "$LOGROOT" 2>/dev/null | clean_utf8 >> "$OUT"
  say "No Aurora log folder found in ~/Library/Logs. Set INSTALLER_LOG_DIR=<folder> and run again if it's elsewhere."
fi
found_logs=0
while IFS= read -r dir; do
  [ -d "$dir" ] || { printf '%s is not a folder.\n' "$dir" >> "$OUT"; continue; }
  printf 'Folder: %s\n' "$dir" >> "$OUT"
  printf 'Contents (names and sizes):\n' >> "$OUT"
  find "$dir" -maxdepth 3 ! -name '.*' -print 2>/dev/null | head -n 200 | while IFS= read -r p; do
    if [ -d "$p" ]; then printf '  %s/\n' "$p"; else printf '  %s  %s bytes  %s\n' "$p" "$(fsize "$p")" "$(fmtime "$p")"; fi
  done | clean_utf8 >> "$OUT"

  first=1
  newest_files "$dir" 1 > "$WORK/top"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if [ "$first" = 1 ]; then add_file "$f" "$NEWEST_CAP"; first=0; else add_file "$f" "$OTHER_CAP"; fi
    found_logs=$((found_logs + 1))
  done < "$WORK/top"

  # Diagnostics (any subfolder with "diag" in its name)
  find "$dir" -mindepth 1 -maxdepth 2 -type d -iname '*diag*' 2>/dev/null > "$WORK/diag"
  while IFS= read -r d; do
    newest_files "$d" 2 > "$WORK/diagfiles"
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      add_file "$f" "$OTHER_CAP"
      found_logs=$((found_logs + 1))
    done < "$WORK/diagfiles"
  done < "$WORK/diag"
done < "$LOGDIRS"

section "Staging folders (names and sizes only)"
staged=0
for d in "$HOME/Library/Application Support"/*/*/staging; do
  [ -d "$d" ] || continue
  staged=1
  printf 'Folder: %s\n' "$d" >> "$OUT"
  find "$d" -maxdepth 4 -print 2>/dev/null | head -n 300 | while IFS= read -r p; do
    if [ -d "$p" ]; then printf '  %s/\n' "$p"; else printf '  %s  %s bytes  %s\n' "$p" "$(fsize "$p")" "$(fmtime "$p")"; fi
  done | clean_utf8 >> "$OUT"
done
[ "$staged" = 1 ] || printf 'No staging folders under ~/Library/Application Support/*/*/.\n' >> "$OUT"

section "Sleep and wake (pmset -g log, today and yesterday)"
if command -v pmset >/dev/null 2>&1; then
  today="$(date '+%Y-%m-%d')"
  yday="$(date -v-1d '+%Y-%m-%d' 2>/dev/null || date -d yesterday '+%Y-%m-%d' 2>/dev/null)"
  pmset -g log 2>/dev/null \
    | grep -E "^(${today}|${yday}) " \
    | grep -E '[[:space:]](Sleep|Wake|DarkWake|Start|Shutdown|Restart|Failure|Wake Requests)[[:space:]]' \
    | tail -n "$PMSET_LINES" | clean_utf8 >> "$OUT"
else
  printf '(pmset is not available on this machine)\n' >> "$OUT"
fi

# Stay under the drop's size limit.
total="$(fsize "$OUT")"
if [ "${total:-0}" -gt "$MAX_TOTAL" ]; then
  head -c "$MAX_TOTAL" "$OUT" | clean_utf8 > "$WORK/cut"
  printf '\n[bundle cut at %s bytes; it was %s]\n' "$MAX_TOTAL" "$total" >> "$WORK/cut"
  mv "$WORK/cut" "$OUT"
fi
total="$(fsize "$OUT")"
say "Bundle ready: ${total} bytes, ${found_logs} log file(s)."

if [ "$UPLOAD" = 0 ]; then
  dest="$PWD/aurora-installer-logs-$(date '+%Y%m%d-%H%M%S').txt"
  cp "$OUT" "$dest" || die "could not save $dest"
  say "Saved to $dest (not uploaded)."
  exit 0
fi

# ---- token ----
TOKEN="${STATUS_TOKEN:-}"
opErr="$WORK/op.err"
if [ -z "$TOKEN" ] && command -v op >/dev/null 2>&1; then
  if [ -n "${STATUS_TOKEN_REF:-}" ]; then
    TOKEN="$(op read "$STATUS_TOKEN_REF" 2>"$opErr")" || TOKEN=""
  else
    for field in credential password token; do
      TOKEN="$(op item get "$ITEM" --fields "label=$field" --reveal 2>"$opErr")" \
        || TOKEN="$(op item get "$ITEM" --fields "label=$field" 2>>"$opErr")" || TOKEN=""
      [ -n "$TOKEN" ] && break
    done
  fi
  if [ -z "$TOKEN" ]; then
    say "Couldn't read the token from 1Password (item \"$ITEM\"${STATUS_TOKEN_REF:+, ref $STATUS_TOKEN_REF})."
    if grep -qiE 'not (currently )?signed in|sign in|authoriz|session' "$opErr" 2>/dev/null; then
      say "op isn't signed in. Unlock the 1Password app with \"Integrate with 1Password CLI\" turned on (Settings > Developer), or run: eval \"\$(op signin)\""
    fi
    [ -s "$opErr" ] && say "op said: $(head -n 1 "$opErr")"
  fi
elif [ -z "$TOKEN" ]; then
  say "The 1Password CLI (op) isn't installed."
fi
# No op, or op couldn't read it: ask in the terminal, with typing hidden.
if [ -z "$TOKEN" ]; then
  if { : < /dev/tty; } 2>/dev/null; then
    printf 'Paste the jjrpf.com STATUS_TOKEN from 1Password (it will not show): ' > /dev/tty
    IFS= read -rs TOKEN < /dev/tty || TOKEN=""
    printf '\n' > /dev/tty
  fi
  [ -n "$TOKEN" ] || die "no token. Set STATUS_TOKEN, sign in to op, or paste it when asked."
fi
TOKEN="$(printf '%s' "$TOKEN" | tr -d '\r\n')"
[ -n "$TOKEN" ] || die "the token is empty."

# The header goes through a private temp file, so the token never shows in
# the process list or the terminal.
HDR="$WORK/auth"
printf 'Authorization: Bearer %s\n' "$TOKEN" > "$HDR"
unset TOKEN

command -v curl >/dev/null 2>&1 || die "curl isn't available."
say "Uploading..."
code="$(curl -sS -o "$WORK/resp" -w '%{http_code}' -X POST \
  -H @"$HDR" -H 'content-type: text/plain; charset=utf-8' \
  --data-binary @"$OUT" "${DROP_URL}?ext=txt&ttl=${LOGS_TTL}")" || die "the upload didn't go through (network error)."

case "$code" in
  200|201) ;;
  401) die "the site refused the token (401). Check the 1Password item." ;;
  413) die "the bundle is too big for the drop (413). Run with --no-upload to keep it locally." ;;
  *) die "the upload failed with HTTP $code: $(head -c 300 "$WORK/resp")" ;;
esac

link="$(sed -n 's/.*"url":"\([^"]*\)".*/\1/p' "$WORK/resp")"
expires="$(sed -n 's/.*"expires":"\([^"]*\)".*/\1/p' "$WORK/resp")"
[ -n "$link" ] || die "uploaded, but the reply had no link: $(head -c 300 "$WORK/resp")"

if [ "$PUBLISH" = 1 ]; then
  if [ -f "$SELF" ]; then
    pcode="$(curl -sS -o "$WORK/presp" -w '%{http_code}' -X PUT -H @"$HDR" \
      -H 'content-type: text/plain; charset=utf-8' --data-binary @"$SELF" \
      "${DROP_URL}/get-installer-logs.sh?ttl=never")" || pcode=000
    case "$pcode" in
      200|201) say "Stored this script at ${DROP_URL}/get-installer-logs.sh" ;;
      *) say "Couldn't store the script (HTTP $pcode). The logs still went up." ;;
    esac
  else
    say "Can't store the script: run it from a saved file, not a pipe."
  fi
fi
rm -f "$HDR"

say ""
say "Uploaded. Send this link to Claude:"
printf '%s\n' "$link"
[ -n "$expires" ] && say "It expires $expires. Anyone with the link can read it until then."
