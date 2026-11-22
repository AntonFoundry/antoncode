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
#   ANTON_CALLER_SESSION  session that invoked the install; its own turn is not "busy work"
#   ANTON_FORCE      "1": do not wait for running work, quit immediately
#   ANTON_BUSY_WAIT  seconds to wait for running work before giving up (default 1800)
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
BUSY_URL=http://127.0.0.1:3742/bridge/api/busy
FORCE=${ANTON_FORCE:-0}
BUSY_WAIT=${ANTON_BUSY_WAIT:-1800}
CALLER=${ANTON_CALLER_SESSION:-}
# The MAIN app process only. The old broad pattern `Anton\.app/Contents/`
# also matched the c0ntext-engine and bridge children (their argv contains the
# bundle path), so `not_running` never became true while any child lived and
# every install escalated to SIGKILL — orphaning children that never received
# applicationWillTerminate. Match the main executable path exactly instead.
PATTERN='Anton\.app/Contents/MacOS/Anton$'
# Engine children are cleaned up explicitly after the main app is gone.
ENGINE_PATTERN='c0ntext-engine'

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
# True while the harness reports a turn, subagent or background job in any
# workspace. An unreachable bridge or an unparseable answer is "not busy": a
# dead bridge has nothing running to protect.
busy_report() { curl --silent --max-time 3 "$BUSY_URL${CALLER:+?caller=$CALLER}" 2>/dev/null; }
is_busy() { busy_report | grep -q '"busy":true'; }
not_busy() { ! is_busy; }
not_running() { ! running; }
bridge_down() { ! bridge_up; }

engine_running() { pgrep -f "$ENGINE_PATTERN" >/dev/null 2>&1; }
not_engine_running() { ! engine_running; }

# Stop every c0ntext-engine by PID. A graceful SIGTERM first (it releases the
# listener and flushes the store), then SIGKILL for any that are wedged in the
# shutdown drain. Doing this explicitly means no engine is reparented to
# launchd and left holding the event-log flock across a bundle swap.
stop_engines() {
  if ! engine_running; then return 0; fi
  log "stopping c0ntext-engine children"
  pkill -TERM -f "$ENGINE_PATTERN" 2>/dev/null || true
  if wait_until 8 not_engine_running; then return 0; fi
  log "engine did not stop on SIGTERM; killing"
  pkill -KILL -f "$ENGINE_PATTERN" 2>/dev/null || true
  wait_until 5 not_engine_running || { log "an engine process is still running"; return 1; }
}

[ -d "$STAGING" ] || fail "staged bundle is missing: $STAGING"
case "$STAGING" in *.anton-staging.app) ;; *) fail "refusing unexpected staging path: $STAGING" ;; esac

log "installer started (in-place=$IN_PLACE); waiting ${DELAY}s"
record starting "waiting for the invoking tool call to return"
sleep "$DELAY"

if [ "$IN_PLACE" != "1" ] && running && [ "$FORCE" != "1" ] && is_busy; then
  log "work is running in other workspaces; waiting up to ${BUSY_WAIT}s instead of interrupting it"
  record waiting "waiting for running turns, subagents and background jobs to finish"
  wait_until "$BUSY_WAIT" not_busy || fail "still busy after ${BUSY_WAIT}s: $(busy_report | cut -c1-300); rerun with ANTON_FORCE=1 to override"
  log "no running work; continuing"
fi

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

# The main app may have been force-quit (or died), so it cannot be relied on
# to tear down its engine children. Stop them before swapping the bundle so no
# old-binary engine survives into the new install holding the store lock.
if [ "$IN_PLACE" != "1" ]; then
  stop_engines || fail "could not stop all c0ntext-engine processes"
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
