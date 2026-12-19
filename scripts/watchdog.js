#!/usr/bin/env node
/**
 * Watchdog sidecar for a running shift:
 *   npm run watchdog            # loop every SWIRL_WATCHDOG_INTERVAL_S, exits when the shift does
 *   npm run watchdog -- --once  # one tick (exit 1 if stalled); handy for cron/systemd timers
 * If a live shift's run log has no real event for SWIRL_WATCHDOG_STALL_MIN minutes, the watchdog
 * sets the PAUSE sentinel, appends watchdog.stall once, pings the webhook, and prints the resume
 * commands. It never kills the shift process.
 */
import { PROJECT } from "../src/agents/scribe.js";
import { loadConfig } from "../src/config.js";
import { renderWatchdog, runWatchdog } from "../src/watchdog.js";

const argv = process.argv.slice(2);
const flags = new Set(argv);
for (const arg of argv) if (!["--once", "--json"].includes(arg)) throw new Error(`unknown flag ${arg}`);
const once = flags.has("--once");
const asJson = flags.has("--json");
if (asJson && !once) throw new Error("--json is only supported with --once");
const config = loadConfig();

if (once) {
  const result = await runWatchdog(config, { project: PROJECT.name, once: true, echo: false });
  console.log(asJson ? JSON.stringify(result, null, 2) : renderWatchdog(result, PROJECT.name));
  if (!result.ok) process.exitCode = 1;
} else {
  await runWatchdog(config, { project: PROJECT.name, once: false, echo: true });
}
