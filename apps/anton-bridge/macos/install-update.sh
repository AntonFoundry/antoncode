#!/bin/sh
# Replace the verified app after the native process and its Harness have exited.
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH

old_pid=$1
installed=$2
folder=$3
incoming="$folder/.anton-staging.app"
previous="$folder/previous.app"
status=http://127.0.0.1:3742/bridge/api/status
log_dir="$HOME/Library/Logs"
mkdir -p "$log_dir"
exec >> "$log_dir/Anton-update.log" 2>&1

case "$installed" in */Anton.app) ;; *) exit 1 ;; esac
test -d "$incoming"
count=0
while kill -0 "$old_pid" 2>/dev/null; do
  if test "$count" -ge 30; then
    curl -fsS --max-time 10 -X POST http://127.0.0.1:3742/bridge/api/harness/start >/dev/null || true
    exit 1
  fi
  sleep 1
  count=$((count + 1))
done

# The stage and backup live on the installed volume. Restore the old app if
# either the rename or the new launch fails.
restore() {
  if test -e "$installed"; then mv "$installed" "$incoming"; fi
  if test -d "$previous"; then mv "$previous" "$installed"; fi
  open "$installed" || true
  exit 1
}
mv "$installed" "$previous" || { open "$installed"; exit 1; }
mv "$incoming" "$installed" || restore
open "$installed" || restore

count=0
while test "$count" -lt 60; do
  if curl -fsS --max-time 2 "$status" | grep -q '"running":true'; then
    trash="$HOME/.Trash/Anton-previous-$(date +%Y%m%d-%H%M%S)-$$.app"
    if mv "$previous" "$trash"; then rm -rf "$folder"; fi
    exit 0
  fi
  sleep 1
  count=$((count + 1))
done

# If the new process started, its watchdog handles Harness recovery. Retain
# the previous app while recovery runs. Restore if the new app never started.
if ! pgrep -f 'Anton\.app/Contents/MacOS/Anton$' >/dev/null; then restore; fi
printf '%s\n' "Update installed but the Harness is not ready. Previous app: $previous"
