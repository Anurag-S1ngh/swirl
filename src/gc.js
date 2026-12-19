import { execFile } from "node:child_process";
import { existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { activeLock, clearLock, isPaused, readLock, stopFileExists } from "./control.js";
import { readJson } from "./store.js";

const execFileAsync = promisify(execFile);
const CACHE_DIRS = ["sonar/work", "coverage", "pr-bodies"];

async function defaultGit(cwd, args) {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["-C", cwd, ...args], { maxBuffer: 8 * 1024 * 1024, timeout: 60_000 });
    return { ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    return { ok: false, stdout: String(error?.stdout ?? ""), stderr: String(error?.stderr ?? error?.message ?? error) };
  }
}

/** Paths from `git worktree list --porcelain` (one "worktree <path>" line per block). */
export function parseWorktreeList(text) {
  return String(text ?? "")
    .split("\n\n")
    .map((block) => /^worktree (.+)$/m.exec(block)?.[1])
    .filter(Boolean);
}

function subdirs(dir) {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Canonical path (symlinks resolved when it exists), so git's /private/var/... matches our state dir. */
function canonical(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isInside(parent, child) {
  const rel = relative(canonical(parent), canonical(child));
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

/** What gc would remove; none of it is committed (worktrees, caches, old shift checkpoints, stale lock). */
export async function planGc(config, { gitRun = defaultGit } = {}) {
  const worktreesDir = join(config.stateDir, "worktrees");
  const listed = await gitRun(config.targetDir, ["worktree", "list", "--porcelain"]);
  const paths = listed.ok ? parseWorktreeList(listed.stdout) : [];
  const worktrees = paths.filter((path) => canonical(path) !== canonical(config.targetDir) && isInside(worktreesDir, path));
  const registered = new Set(worktrees.map((path) => canonical(path)));
  const orphanDirs = subdirs(worktreesDir)
    .map((name) => join(worktreesDir, name))
    .filter((dir) => !registered.has(canonical(dir)));
  const caches = CACHE_DIRS.map((rel) => join(config.stateDir, rel)).filter((dir) => existsSync(dir));
  const ledger = readJson(config.ledgerFile);
  const activeShift = ledger?.shiftId && !ledger.finishedAt ? ledger.shiftId : null;
  const shiftsDir = join(config.stateDir, "shifts");
  const shiftStates = subdirs(shiftsDir)
    .filter((name) => name !== activeShift)
    .map((name) => join(shiftsDir, name));
  const lock = activeLock(config.stateDir);
  const lockRecord = readLock(config.stateDir);
  return {
    targetDir: config.targetDir,
    worktreesDir,
    worktrees,
    orphanDirs,
    caches,
    shiftStates,
    activeShift,
    lock,
    staleLock: lockRecord && !lock ? lockRecord : null
  };
}

const defaultRemove = (path) => rmSync(path, { recursive: true, force: true });

/** Apply a gc plan. Removes only state-directory artifacts and our worktrees; sentinels and logs stay. */
export async function executeGc(config, plan, { gitRun = defaultGit, remove = defaultRemove } = {}) {
  if (plan.lock) throw new Error(`a shift is running (pid ${plan.lock.pid}); stop it before gc`);
  const result = { removedWorktrees: [], removedDirs: [], removedShiftStates: [], removedStaleLock: false, errors: [] };
  for (const path of plan.worktrees) {
    const res = await gitRun(config.targetDir, ["worktree", "remove", "--force", path]);
    try {
      if (!res.ok) remove(path);
      result.removedWorktrees.push(path);
    } catch (error) {
      result.errors.push(`${path}: ${error?.message ?? error}`);
    }
  }
  if (plan.worktrees.length || plan.orphanDirs.length) await gitRun(config.targetDir, ["worktree", "prune"]);
  for (const group of [["orphanDirs", "removedDirs"], ["caches", "removedDirs"], ["shiftStates", "removedShiftStates"]]) {
    for (const path of plan[group[0]]) {
      try {
        remove(path);
        result[group[1]].push(path);
      } catch (error) {
        result.errors.push(`${path}: ${error?.message ?? error}`);
      }
    }
  }
  if (plan.staleLock) {
    clearLock(config.stateDir);
    result.removedStaleLock = true;
  }
  return result;
}

export async function runGc(config, { dryRun = false, gitRun, remove } = {}) {
  const plan = await planGc(config, { gitRun });
  if (plan.lock) throw new Error(`a shift is running (pid ${plan.lock.pid}); stop it before gc`);
  if (dryRun) return { dryRun: true, plan, result: null, kept: { baseline: existsSync(join(config.stateDir, "sonar", "baseline.json")), paused: isPaused(config.stateDir), stopRequested: stopFileExists(config.stateDir) } };
  const result = await executeGc(config, plan, { gitRun, remove });
  return { dryRun: false, plan, result, kept: { baseline: existsSync(join(config.stateDir, "sonar", "baseline.json")), paused: isPaused(config.stateDir), stopRequested: stopFileExists(config.stateDir) } };
}

export function renderGc(out, projectName = "Shift") {
  const plan = out.plan;
  const verb = out.dryRun ? "would remove" : "removed";
  const lines = [`${projectName} gc${out.dryRun ? " (dry run)" : ""}`];
  const emit = (kind, items) => {
    for (const path of items) lines.push(`  ${verb} ${kind.padEnd(11)} ${path}`);
  };
  if (out.result) {
    emit("worktree", out.result.removedWorktrees);
    emit("dir", out.result.removedDirs);
    emit("shift state", out.result.removedShiftStates);
    if (out.result.removedStaleLock) lines.push("  removed stale lock      .state/shift.pid");
    for (const error of out.result.errors) lines.push(`  ! error                 ${error}`);
  } else {
    emit("worktree", plan.worktrees);
    emit("leftover dir", plan.orphanDirs);
    emit("cache dir", plan.caches);
    emit("shift state", plan.shiftStates);
    if (plan.staleLock) lines.push("  would remove stale lock .state/shift.pid");
  }
  const counts = out.result
    ? [out.result.removedWorktrees.length + out.result.removedDirs.length + out.result.removedShiftStates.length + (out.result.removedStaleLock ? 1 : 0)]
    : [plan.worktrees.length + plan.orphanDirs.length + plan.caches.length + plan.shiftStates.length + (plan.staleLock ? 1 : 0)];
  if (counts[0] === 0) lines.push("Nothing to clean.");
  else lines.push(`${counts[0]} item${counts[0] === 1 ? "" : "s"} ${out.dryRun ? "would be removed (dry run, nothing deleted)" : "removed"}.`);
  const pausedPart = out.kept?.paused ? ", PAUSE sentinel" : "";
  const stopPart = out.kept?.stopRequested ? ", STOP sentinel" : "";
  const activePart = plan.activeShift ? `, active shift state (${plan.activeShift})` : "";
  lines.push(`Kept: ledger, run logs/reports, SonarQube baseline${pausedPart}${stopPart}${activePart}.`);
  return lines.join("\n");
}
