#!/bin/bash
# ============================================================
# forever.sh - Auto-restart watchdog for wechat-claude-code
#
# Used when systemd --user is not available (containers, WSL, etc.)
# Runs the daemon in a restart loop for permanent connectivity.
# Uses its OWN pid file (WATCHDOG_PID) to avoid conflicts with
# the daemon's service.pid.
# ============================================================
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${HOME}/.wechat-claude-code"
WATCHDOG_PID="${DATA_DIR}/watchdog.pid"
WATCHDOG_LOG="${DATA_DIR}/logs/watchdog.log"
STDOUT_LOG="${DATA_DIR}/logs/stdout.log"
STDERR_LOG="${DATA_DIR}/logs/stderr.log"
RESTART_DELAY=3

mkdir -p "${DATA_DIR}/logs"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$WATCHDOG_LOG"
  echo "$*"
}

cleanup() {
  log "Received shutdown signal, stopping..."
  # Kill the daemon process group
  if [ -n "${CHILD_PID:-}" ]; then
    kill "$CHILD_PID" 2>/dev/null || true
    wait "$CHILD_PID" 2>/dev/null || true
  fi
  rm -f "$WATCHDOG_PID"
  exit 0
}

trap cleanup SIGTERM SIGINT

# Write our PID (the watchdog wrapper's PID)
echo $$ > "$WATCHDOG_PID"
log "Starting wechat-claude-code forever watchdog (PID: $$)"

while true; do
  log "Starting wechat-claude-code..."

  # Run the daemon in background so we can trap signals
  node "${PROJECT_DIR}/dist/main.js" start \
    >> "$STDOUT_LOG" 2>> "$STDERR_LOG" &
  CHILD_PID=$!

  log "Child PID: $CHILD_PID"
  # IMPORTANT: capture exit code before || true because set -e causes
  # bash to exit when wait returns non-zero (e.g., child killed).
  EXIT_CODE=0
  wait $CHILD_PID && EXIT_CODE=$? || EXIT_CODE=$?

  # Check if we were asked to stop during the wait
  if [ ! -f "$WATCHDOG_PID" ]; then
    log "Watchdog pid file removed, exiting"
    exit 0
  fi

  log "Exited (code=$EXIT_CODE), restarting in ${RESTART_DELAY}s..."
  sleep "$RESTART_DELAY"
done
