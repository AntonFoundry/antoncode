#!/bin/sh
# Swap a staged Anton.app into place and bring the app back up.
#
# This runs in its own session, detached from whoever started it. That is the
# point: the usual caller is an agent running inside the Harness, which runs
# inside the Anton.app being replaced. If this work were a child of that tree,
# quitting the app would kill the installer before it could relaunch anything.
#
# Inputs (environment, never argv, so no command line matches the
# `Anton.app/Contents/` pattern used to find running app processes):
#   ANTON_STAGING    staged bundle to install (…/.anton-staging.app)
#   ANTON_INSTALLED  destination bundle (/Applications/Anton.app)
#   ANTON_RESULT     JSON status file, written at every stage
#   ANTON_IN_PLACE   "1": swap only; leave the running app alone and do not launch
#   ANTON_STARTUP_DELAY  seconds to wait before touching anything (default 3),
#                    so the invoking tool call can return its result first
#
# The old bundle goes to the user's Trash, never deleted.

set -u

STAGING=${ANTON_STAGING:?ANTON_STAGING is required}
INSTALLED=${ANTON_INSTALLED:?ANTON_INSTALLED is required}
RESULT=${ANTON_RESULT:-/tmp/anton-install-result.json}
IN_PLACE=${ANTON_IN_PLACE:-0}
DELAY=${ANTON_STARTUP_DELAY:-3}
BRIDGE_STATUS=http://127.0.0.1:3742/bridge/api/status
PATTERN='Anton\.app/Contents/'

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

record() {
  mkdir -p "$(dirname "$RESULT")"
  printf '{"status":"%s","detail":"%s","at":"%s"}\n' "$1" "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$RESULT.tmp" \
    && mv "$RESULT.tmp" "$RESULT"
}

fail() {
  log "FAILED: $1"
  record failed "$1"
  osascript -e "display notification \"$1\" with title \"Anton install failed\"" >/dev/null 2>&1 || true
  exit 1
}

running() { pgrep -f "$PATTERN" >/dev/null 2>&1; }
bridge_up() { curl --fail --silent --max-time 2 "$BRIDGE_STATUS" >/dev/null 2>&1; }

# wait_until <seconds> <command...>: poll once a second.
wait_until() {
  limit=$1; shift
  n=0
  while [ "$n" -lt "$limit" ]; do
    if "$@"; then return 0; fi
    sleep 1
    n=$((n + 1))
  done
  "$@"
}
not_running() { ! running; }
bridge_down() { ! bridge_up; }

[ -d "$STAGING" ] || fail "staged bundle is missing: $STAGING"
case "$STAGING" in *.anton-staging.app) ;; *) fail "refusing unexpected staging path: $STAGING" ;; esac

log "installer started (in-place=$IN_PLACE); waiting ${DELAY}s"
record starting "waiting for the invoking tool call to return"
sleep "$DELAY"

if [ "$IN_PLACE" != "1" ] && running; then
  log "quitting running Anton"
  record quitting "asking Anton to quit"
  osascript -e 'quit app "Anton"' >/dev/null 2>&1 || true
  wait_until 20 not_running || {
    log "graceful quit timed out; terminating"
    pkill -TERM -f "$PATTERN" 2>/dev/null || true
    wait_until 8 not_running || {
      log "terminate timed out; killing"
      pkill -KILL -f "$PATTERN" 2>/dev/null || true
      wait_until 8 not_running || fail "Anton processes would not stop"
    }
  }
  # The process list clears slightly before the bridge releases its port.
  wait_until 15 bridge_down || fail "bridge is still listening after Anton stopped"
fi

record swapping "moving the old bundle to the Trash and installing the new one"
stamp=$(date +%Y%m%d-%H%M%S)
for old in "$(dirname "$INSTALLED")/Anton.previous.app" "$INSTALLED"; do
  if [ -e "$old" ]; then
    dest="$HOME/.Trash/$(basename "$old" .app)-$stamp.app"
    log "moving $old to $dest"
    mv "$old" "$dest" 2>/dev/null || {
      # Different volume: copy preserving symlinks, then remove only after the copy succeeded.
      ditto "$old" "$dest" && rm -rf -- "$old" || fail "could not move $old to the Trash"
    }
  fi
done

if ! mv "$STAGING" "$INSTALLED" 2>/dev/null; then
  log "rename failed; copying across volumes"
  ditto "$STAGING" "$INSTALLED" || fail "could not install the staged bundle"
  rm -rf -- "$STAGING"
fi
log "installed $INSTALLED"

if [ "$IN_PLACE" = "1" ]; then
  record ok "swapped in place; restart the harness to activate it"
  log "done (in place)"
  exit 0
fi

# Launching can lose a race with the dying instance: the app exits immediately
# when it sees another instance. So launch, then require BOTH the app process
# and a responsive bridge, and retry with backoff instead of trusting `open`.
record launching "starting Anton"
attempt=1
while [ "$attempt" -le 6 ]; do
  log "launch attempt $attempt"
  if [ "$attempt" -le 3 ]; then
    open "$INSTALLED" >/dev/null 2>&1 || log "open returned non-zero"
  else
    # LaunchServices refused or lost the request; start the executable directly.
    nohup "$INSTALLED/Contents/MacOS/Anton" >/dev/null 2>&1 &
  fi
  if wait_until 45 bridge_up; then
    log "bridge is answering"
    record ok "Anton is running"
    # Harness readiness is informational: it can take a while on a cold start.
    if wait_until 90 sh -c "curl --fail --silent --max-time 2 $BRIDGE_STATUS | grep -q '\"running\":true'"; then
      log "harness is running"
    else
      log "harness not reporting running yet (bridge is up)"
    fi
    log "done"
    exit 0
  fi
  log "bridge not ready after attempt $attempt"
  attempt=$((attempt + 1))
  sleep $((attempt * 2))
done

fail "Anton was installed but did not start; open it manually"
