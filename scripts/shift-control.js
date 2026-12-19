#!/usr/bin/env node
/**
 * Operator controls for a night shift (state in .state):
 *   status [--json]  what the shift is doing, progress, spend, current item
 *   pause            hold before the next finding/attempt (resumable in-place, PAUSE sentinel)
 *   unpause          release a pause
 *   stop             graceful stop: finishes the in-flight step, writes the report, exits 0
 *                    and leaves the shift resumable (STOP sentinel + SIGTERM to the live pid)
 */
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { activeLock, clearPause, isPaused, renderStatus, requestPause, requestStop, shiftStatus } from "../src/control.js";
import { readJson } from "../src/store.js";

function showStatus(config, asJson) {
  const ledger = readJson(join(config.stateDir, "ledger.json"));
  const status = shiftStatus(config.stateDir, ledger);
  if (asJson) console.log(JSON.stringify(status, null, 2));
  else console.log(renderStatus(status));
}

function pause(config) {
  requestPause(config.stateDir, "operator");
  console.log("Pause requested — the shift holds before its next finding/attempt. Release with `npm run unpause`.");
}

function unpause(config) {
  const wasPaused = isPaused(config.stateDir);
  clearPause(config.stateDir);
  console.log(wasPaused ? "Unpaused — the shift continues where it held." : "Not paused; nothing to release.");
}

function stop(config) {
  requestStop(config.stateDir, "operator");
  const lock = activeLock(config.stateDir);
  if (!lock) {
    console.log("Stop requested (no live shift process found). The next start clears the sentinel.");
    return;
  }
  try {
    process.kill(lock.pid, "SIGTERM");
    console.log(`Stop requested of pid ${lock.pid} — it finishes the in-flight step, writes the report and exits 0. The shift stays resumable.`);
  } catch (error) {
    console.log(`Stop sentinel written, but signalling pid ${lock.pid} failed: ${error.message}`);
  }
}

const action = process.argv[2] ?? "status";
const asJson = process.argv.includes("--json");
const config = loadConfig();
const actions = {
  status: () => showStatus(config, asJson),
  pause: () => pause(config),
  unpause: () => unpause(config),
  stop: () => stop(config)
};
if (!Object.hasOwn(actions, action)) {
  console.error(`Unknown action "${action}". Use: status | pause | unpause | stop`);
  process.exitCode = 2;
} else {
  actions[action]();
}
