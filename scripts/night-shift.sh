#!/usr/bin/env bash
# Night shift supervisor: runs the shift and, if the process dies (crash, OOM, kill -9), starts it
# again. Every restart resumes from the ledger and checkpoints, so nothing finished is redone.
# It stops when the ledger says the shift is finished, after too many restarts in a row, or when
# an operator requests a graceful stop (`npm run stop`: STOP sentinel + SIGTERM; the shift finishes
# its in-flight step, writes the report and exits 0 without being restarted here).
#
#   SWIRL_MODE=live SWIRL_DUTY_HOURS=6.5 scripts/night-shift.sh
#
set -u
cd "$(dirname "$0")/.."

STATE_DIR="${SWIRL_STATE_DIR:-.state}"
MAX_RESTARTS="${SWIRL_MAX_RESTARTS:-25}"
RESTART_DELAY="${SWIRL_RESTART_DELAY_S:-20}"
restarts=0

finished() {
  node -e '
    const fs = require("node:fs");
    const file = require("node:path").resolve(process.argv[1], "ledger.json");
    const ledger = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    process.exit(ledger && ledger.finishedAt ? 0 : 1);
  ' "$STATE_DIR"
}

# A finished ledger from an earlier night means this run starts a new shift: that is the shift's job.
while true; do
  node src/shift.js
  code=$?
  if [[ -f "$STATE_DIR/STOP" ]]; then
    echo "night-shift: stopped gracefully on request (STOP sentinel present)"
    exit 0
  fi
  if [[ "$code" -eq 0 ]] && finished; then
    echo "night-shift: shift finished"
    exit 0
  fi
  restarts=$((restarts + 1))
  if [[ "$restarts" -gt "$MAX_RESTARTS" ]]; then
    echo "night-shift: giving up after $MAX_RESTARTS restarts (last exit $code)" >&2
    exit 1
  fi
  echo "night-shift: shift exited with $code; restart $restarts in ${RESTART_DELAY}s" >&2
  sleep "$RESTART_DELAY"
done
