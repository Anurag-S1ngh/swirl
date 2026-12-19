import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./store.js";

/** Sentinel files the running shift watches between steps; a lock file names the live process. */
export const PAUSE_FILE = "PAUSE";
export const STOP_FILE = "STOP";
export const LOCK_FILE = "shift.pid";
/** Per-key operator requests read by the running shift: retry a finished miss, or skip a pending item. */
export const RETRY_FILE = "RETRY";
export const SKIP_FILE = "SKIP";

export const controlPath = (stateDir, name) => join(stateDir, name);

export function readLock(stateDir) {
  const file = controlPath(stateDir, LOCK_FILE);
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/** True when the pid exists and can be signalled (EPERM still means the process is alive). */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function writeLock(stateDir, info = {}) {
  mkdirSync(stateDir, { recursive: true });
  writeJsonAtomic(controlPath(stateDir, LOCK_FILE), { ...info, pid: process.pid });
}

/** Remove the lock when this process owns it, or when the recorded owner is gone (stale). */
export function clearLock(stateDir) {
  const lock = readLock(stateDir);
  if (lock && lock.pid !== process.pid && pidAlive(lock.pid)) return;
  rmSync(controlPath(stateDir, LOCK_FILE), { force: true });
}

/** The lock whose owner is still alive, or null (no lock, or a stale one left by kill -9). */
export function activeLock(stateDir) {
  const lock = readLock(stateDir);
  return lock && pidAlive(lock.pid) ? lock : null;
}

export const isPaused = (stateDir) => existsSync(controlPath(stateDir, PAUSE_FILE));
export const stopFileExists = (stateDir) => existsSync(controlPath(stateDir, STOP_FILE));

export function requestPause(stateDir, reason = "operator") {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(controlPath(stateDir, PAUSE_FILE), `${new Date().toISOString()} ${reason}\n`);
}

export const clearPause = (stateDir) => rmSync(controlPath(stateDir, PAUSE_FILE), { force: true });
export const clearStop = (stateDir) => rmSync(controlPath(stateDir, STOP_FILE), { force: true });

/** The human-readable reason stored after the timestamp in the PAUSE sentinel, or "". */
export function pauseReason(stateDir) {
  const file = controlPath(stateDir, PAUSE_FILE);
  if (!existsSync(file)) return "";
  try {
    return readFileSync(file, "utf8").trim().replace(/^\S+\s*/, "");
  } catch {
    return "";
  }
}

/** Keys queued in a control file (RETRY or SKIP), tolerant of a missing or malformed file. */
export function readQueuedKeys(stateDir, name = RETRY_FILE) {
  const file = controlPath(stateDir, name);
  if (!existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(data) ? data.filter((key) => typeof key === "string" && key) : [];
  } catch {
    return [];
  }
}

/** Add a key to RETRY/SKIP once (idempotent), so repeated dashboard clicks cannot duplicate work. */
export function queueKey(stateDir, name, key) {
  if (!key) return [];
  const keys = readQueuedKeys(stateDir, name);
  if (!keys.includes(key)) keys.push(key);
  mkdirSync(stateDir, { recursive: true });
  writeJsonAtomic(controlPath(stateDir, name), keys);
  return keys;
}

/** Remove one key from RETRY/SKIP; deletes the file when empty. */
export function dequeueKey(stateDir, name, key) {
  const file = controlPath(stateDir, name);
  const keys = readQueuedKeys(stateDir, name).filter((item) => item !== key);
  if (!keys.length) rmSync(file, { force: true });
  else writeJsonAtomic(file, keys);
  return keys;
}

export const clearQueuedKeys = (stateDir) => {
  rmSync(controlPath(stateDir, RETRY_FILE), { force: true });
  rmSync(controlPath(stateDir, SKIP_FILE), { force: true });
};

export function requestStop(stateDir, reason = "operator") {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(controlPath(stateDir, STOP_FILE), `${new Date().toISOString()} ${reason}\n`);
}

const FINAL = new Set(["pr_opened", "skipped", "failed", "reverted"]);

/** Compact, serialisable view of the shift in stateDir: progress, spend, current item, flags. */
export function shiftStatus(stateDir, ledger) {
  const queue = Array.isArray(ledger?.queue) ? ledger.queue : [];
  const findings = ledger?.findings ?? {};
  const counts = {};
  let current = null;
  let done = 0;
  for (const item of queue) {
    const entry = findings[item.key] ?? {};
    const status = typeof entry.status === "string" ? entry.status : "ranked";
    counts[status] = (counts[status] ?? 0) + 1;
    if (FINAL.has(status)) {
      done += 1;
      continue;
    }
    if (!current) {
      current = {
        key: item.key,
        file: item.file ?? "",
        line: item.line ?? null,
        status,
        attempts: entry.attempts ?? 1,
        lastStep: entry.lastStep ?? "",
        costUsd: Number(entry.costUsd) || 0
      };
    }
  }
  const lock = readLock(stateDir);
  return {
    hasLedger: Boolean(ledger),
    shiftId: ledger?.shiftId ?? "",
    mode: ledger?.mode ?? "",
    startedAt: ledger?.startedAt ?? "",
    deadline: ledger?.deadline ?? "",
    dutyUntil: ledger?.dutyUntil ?? "",
    finishedAt: ledger?.finishedAt ?? null,
    stoppedReason: ledger?.stoppedReason ?? null,
    total: queue.length,
    done,
    waiting: queue.length - done,
    counts,
    costUsd: Number(ledger?.costUsd) || 0,
    budgetUsd: Number(ledger?.budgets?.maxUsdPerShift) || 0,
    restarts: ledger?.restarts ?? 0,
    current,
    lock,
    running: Boolean(lock && pidAlive(lock.pid)),
    paused: isPaused(stateDir),
    stopRequested: stopFileExists(stateDir)
  };
}

/** What the shift is doing right now, as one word. */
export function stateLabel(status) {
  if (!status.hasLedger) return "empty";
  if (status.finishedAt) return "finished";
  if (status.stopRequested && status.running) return "stopping";
  if (status.paused) return "paused";
  if (status.running) return "running";
  if (status.stopRequested) return "stopped (resumable)";
  return "not running (resumable)";
}

function progressLine(status) {
  const budget = status.budgetUsd ? ` of $${status.budgetUsd} cap` : "";
  const waiting = status.waiting ? `, ${status.waiting} waiting` : "";
  const restarts = `${status.restarts} restart${status.restarts === 1 ? "" : "s"}`;
  return `Progress: ${status.done}/${status.total} done${waiting} · $${status.costUsd.toFixed(2)}${budget} · ${restarts}`;
}

function currentLine(current) {
  const linePart = current.line != null ? `:${current.line}` : "";
  const where = `${current.file}${linePart} (${current.key})`;
  const step = current.lastStep ? ` · last step=${current.lastStep}` : "";
  return `Current: ${where} · status=${current.status} · attempt ${current.attempts}${step}`;
}

function startedLine(status) {
  if (!status.startedAt) return null;
  const deadline = status.deadline ? ` · deadline ${status.deadline}` : "";
  return `Started: ${status.startedAt}${deadline}`;
}

function processLine(status) {
  const suffix = status.running ? "" : " (not running — resumable)";
  return `Process: pid ${status.lock.pid}${suffix}`;
}

function statusFlags(status) {
  const lines = [];
  if (status.paused) lines.push("Paused: PAUSE sentinel present — the shift holds before its next finding/attempt.");
  if (status.stopRequested && status.running) lines.push("Stop requested: the shift finishes the in-flight step, writes the report and exits.");
  if (!status.running && !status.finishedAt && !status.paused) lines.push("Resume with `npm run start` / `npm run night-shift` (or `npm run stop` to finish the ledger's unfinished work later).");
  return lines;
}

export function renderStatus(status) {
  if (!status.hasLedger) return "No shift in state yet. Start one with `npm run start:live` or `npm run night-shift`.";
  const lines = [`${status.shiftId} · ${status.mode || "mode ?"} · ${stateLabel(status)}`, progressLine(status)];
  if (status.current) lines.push(currentLine(status.current));
  const started = startedLine(status);
  if (started) lines.push(started);
  if (status.finishedAt) lines.push(`Finished: ${status.finishedAt}`);
  if (status.stoppedReason) lines.push(`Stopped: ${status.stoppedReason}`);
  if (status.lock) lines.push(processLine(status));
  lines.push(...statusFlags(status));
  return lines.join("\n");
}
