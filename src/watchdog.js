import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { activeLock, clearPause, isPaused, pauseReason, requestPause } from "./control.js";
import { notifyLifecycle } from "./notify.js";
import { createRunLog } from "./runlog.js";

/** Newest run log in runsDir (shift ids sort chronologically), or null. */
function latestLog(runsDir) {
  if (!existsSync(runsDir)) return null;
  const newest = readdirSync(runsDir).filter((name) => name.endsWith(".jsonl")).sort().at(-1);
  if (!newest) return null;
  const shiftId = newest.slice(0, -".jsonl".length);
  return { shiftId, file: join(runsDir, newest) };
}

/** Timestamp of the last real shift event in the log (watchdog's own events do not count). */
export function lastShiftEventTs(file) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (typeof event?.event !== "string" || event.event.startsWith("watchdog.")) continue;
      if (typeof event.ts === "string" && Number.isFinite(Date.parse(event.ts))) return event.ts;
    } catch {
      continue;
    }
  }
  return null;
}

function watchdogStateFile(stateDir) {
  return join(stateDir, "watchdog.json");
}

function readWatchdogState(stateDir) {
  const file = watchdogStateFile(stateDir);
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function isOperatorPaused(config) {
  return isPaused(config.stateDir) && !pauseReason(config.stateDir).startsWith("watchdog");
}

function watchdogLog(config, shiftId, event, data) {
  const log = createRunLog(config.runsDir, shiftId, { echo: false, secrets: [config.sonar?.token] });
  log.log(event, { agent: "watchdog", ...data });
}

/** Fresh heartbeat: clear any stall memory, log recovery and release the watchdog's own pause. */
function finishHealthy(config, { lock, latest, ageMinutes }) {
  const stateFile = watchdogStateFile(config.stateDir);
  if (existsSync(stateFile)) {
    rmSync(stateFile, { force: true });
    watchdogLog(config, latest.shiftId, "watchdog.recovered", { minutes: ageMinutes, message: `log heartbeat resumed (last shift event ${ageMinutes} min ago)` });
    if (isPaused(config.stateDir) && pauseReason(config.stateDir).startsWith("watchdog")) clearPause(config.stateDir);
  }
  return { state: "healthy", ok: true, ageMinutes, pid: lock.pid, logFile: latest.shiftId, message: `log heartbeat ${ageMinutes} min old` };
}

/** Stalled heartbeat: alert once, pause, and remember the stalled event so ticks do not spam. */
async function handleStall(config, { project, now, notify, lock, latest, lastTs, ageMinutes }) {
  const previous = readWatchdogState(config.stateDir);
  if (previous?.since === lastTs && previous?.logFile === latest.shiftId) {
    if (!isPaused(config.stateDir)) requestPause(config.stateDir, "watchdog: no log heartbeat");
    return { state: "stalled", ok: false, alreadyAlerted: true, ageMinutes, pid: lock.pid, logFile: latest.shiftId, message: `still stalled (no shift event for ${ageMinutes} min)` };
  }
  if (!isPaused(config.stateDir)) requestPause(config.stateDir, `watchdog: no log event for ${ageMinutes} min (pid ${lock.pid})`);
  watchdogLog(config, latest.shiftId, "watchdog.stall", {
    pid: lock.pid,
    ageMinutes,
    since: lastTs,
    thresholdMin: Number(config.watchdogStallMinutes) || 0,
    message: `no shift event for ${ageMinutes} min — paused and alerted`
  });
  writeFileSync(watchdogStateFile(config.stateDir), JSON.stringify({ since: lastTs, logFile: latest.shiftId, alertedAt: new Date(now).toISOString(), ageMinutes }, null, 2));
  const message = `No shift log event for ${ageMinutes} min (pid ${lock.pid}, last ${lastTs}). PAUSE sentinel set — check the process, then \`npm run unpause\` to continue or \`npm run stop\` to finish gracefully.`;
  const webhook = await notify(config.webhookUrl, project, "stalled", message);
  return { state: "stalled", ok: false, alreadyAlerted: false, ageMinutes, pid: lock.pid, logFile: latest.shiftId, webhook, message };
}

/**
 * One watchdog tick: if a shift holds the lock and its newest non-watchdog log event is older
 * than watchdogStallMinutes, set the PAUSE sentinel, append watchdog.stall once, ping the
 * webhook, and remember the stalled event so the alert is not repeated. A fresh log event clears
 * the state (logging watchdog.recovered if it had stalled). Never kills the shift process.
 */
export async function runWatchdogOnce(config, { project = "Shift", now = Date.now(), notify = notifyLifecycle } = {}) {
  const lock = activeLock(config.stateDir);
  if (!lock) return { state: "idle", ok: true, message: "no running shift (no live lock)" };
  if (isOperatorPaused(config)) {
    return { state: "paused", ok: true, pid: lock.pid, message: "shift is paused (PAUSE sentinel set); not counted as a stall" };
  }
  const latest = latestLog(config.runsDir);
  if (!latest) return { state: "healthy", ok: true, pid: lock.pid, message: "shift is running; no run log yet" };
  const lastTs = lastShiftEventTs(latest.file);
  const lastMs = lastTs ? Date.parse(lastTs) : Number.NaN;
  if (!Number.isFinite(lastMs)) return { state: "healthy", ok: true, pid: lock.pid, logFile: latest.shiftId, message: "no readable shift events yet" };
  const stallMs = Math.max(0, Number(config.watchdogStallMinutes) || 0) * 60_000;
  const ageMs = Math.max(0, now - lastMs);
  const ageMinutes = Math.round(ageMs / 60_000);
  if (stallMs <= 0 || ageMs < stallMs) return finishHealthy(config, { lock, latest, ageMinutes });
  return handleStall(config, { project, now, notify, lock, latest, lastTs, ageMinutes });
}

export function renderWatchdog(result, project = "Shift") {
  if (result.state === "idle" || result.state === "paused") return `${project} watchdog · ${result.state} — ${result.message}`;
  const age = result.ageMinutes != null ? ` · last event ${result.ageMinutes} min ago` : "";
  const webhook = result.webhook && result.webhook !== "no webhook configured" ? ` · webhook ${result.webhook}` : "";
  return `${project} watchdog · ${result.state}${age}${webhook} — ${result.message}`;
}

/** Loop until the shift exits, or run a single tick with `once: true`. */
export async function runWatchdog(config, { project = "Shift", once = false, now = Date.now, sleepFn = sleep, notify, echo = true } = {}) {
  for (;;) {
    const result = await runWatchdogOnce(config, { project, now: now(), notify });
    if (echo) console.log(renderWatchdog(result, project));
    if (once || result.state === "idle") return result;
    await sleepFn(Math.max(1, Number(config.watchdogIntervalSeconds) || 30) * 1000);
  }
}
