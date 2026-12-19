import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { clearLock, isPaused, readLock, requestPause, requestStop, stopFileExists, writeLock } from "../src/control.js";
import { parseWorktreeList, renderGc, runGc } from "../src/gc.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const real = (path) => realpathSync(path);
const DEAD_PID = 2_147_483_646;

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), "swirl-gc-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const targetDir = join(base, "target");
  mkdirSync(targetDir);
  git(targetDir, "init", "-q");
  git(targetDir, "config", "user.email", "t@example.com");
  git(targetDir, "config", "user.name", "T");
  writeFileSync(join(targetDir, "README.md"), "x\n");
  git(targetDir, "add", ".");
  git(targetDir, "commit", "-qm", "init");
  const stateDir = join(base, "state");
  const runsDir = join(base, "runs");
  const ledgerFile = join(stateDir, "ledger.json");
  mkdirSync(join(stateDir, "worktrees"), { recursive: true });
  mkdirSync(join(stateDir, "sonar", "work"), { recursive: true });
  mkdirSync(join(stateDir, "coverage"), { recursive: true });
  mkdirSync(join(stateDir, "pr-bodies"), { recursive: true });
  mkdirSync(join(stateDir, "shifts", "s-old"), { recursive: true });
  mkdirSync(join(stateDir, "shifts", "s-active"), { recursive: true });
  writeFileSync(join(stateDir, "sonar", "baseline.json"), "{}");
  writeFileSync(join(stateDir, "sonar", "work", "keep.tmp"), "x");
  writeFileSync(join(stateDir, "coverage", "a.lcov"), "x");
  writeFileSync(join(stateDir, "pr-bodies", "body.md"), "x");
  writeFileSync(join(stateDir, "shifts", "s-old", "checkpoint.json"), "{}");
  writeFileSync(join(stateDir, "shifts", "s-active", "checkpoint.json"), "{}");
  const wtA = join(stateDir, "worktrees", "k1");
  const wtB = join(stateDir, "worktrees", "k2");
  git(targetDir, "worktree", "add", "-q", "--detach", wtA);
  git(targetDir, "worktree", "add", "-q", "--detach", wtB);
  mkdirSync(join(stateDir, "worktrees", "orphan"), { recursive: true });
  writeFileSync(join(stateDir, "worktrees", "orphan", "x"), "x");
  writeFileSync(ledgerFile, JSON.stringify({ shiftId: "s-active", finishedAt: null, queue: [], findings: {} }));
  writeFileSync(join(stateDir, "shift.pid"), JSON.stringify({ pid: DEAD_PID, shiftId: "dead" }));
  requestPause(stateDir);
  requestStop(stateDir);
  const config = loadConfig({ mode: "stub", stateDir, runsDir, ledgerFile, targetDir, effectsFile: join(stateDir, "effects.jsonl") });
  return { base, stateDir, runsDir, ledgerFile, targetDir, wtA, wtB, config };
}

test("parseWorktreeList reads one path per porcelain block", () => {
  const text = "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /state/worktrees/k1\nHEAD def\ndetached\n\nworktree /state/worktrees/k2\nHEAD 123\n";
  assert.deepEqual(parseWorktreeList(text), ["/repo", "/state/worktrees/k1", "/state/worktrees/k2"]);
  assert.deepEqual(parseWorktreeList(""), []);
});

test("dry run lists worktrees, leftover dirs, caches, old shift state and a stale lock without deleting", async (t) => {
  const s = setup(t);
  const dry = await runGc(s.config, { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.result, null);
  assert.deepEqual(dry.plan.worktrees.map((p) => basename(p)).sort(), ["k1", "k2"]);
  assert.deepEqual(dry.plan.orphanDirs, [join(s.stateDir, "worktrees", "orphan")]);
  assert.deepEqual(dry.plan.caches.sort(), [join(s.stateDir, "coverage"), join(s.stateDir, "pr-bodies"), join(s.stateDir, "sonar", "work")].sort());
  assert.deepEqual(dry.plan.shiftStates, [join(s.stateDir, "shifts", "s-old")]);
  assert.equal(dry.plan.staleLock.pid, DEAD_PID);
  assert.equal(dry.plan.activeShift, "s-active");
  assert.equal(dry.plan.lock, null);
  assert.equal(existsSync(s.wtA), true);
  assert.equal(existsSync(join(s.stateDir, "coverage")), true);
  assert.equal(readLock(s.stateDir).pid, DEAD_PID, "dry run keeps the stale lock");
  const text = renderGc(dry, "Demo");
  assert.match(text, /^Demo gc \(dry run\)/);
  assert.match(text, /would remove worktree\s+.*\/k1/);
  assert.match(text, /dry run, nothing deleted/);
  assert.match(text, /PAUSE sentinel/);
  assert.match(text, /STOP sentinel/);
  assert.match(text, /active shift state \(s-active\)/);
});

test("gc removes worktrees, leftovers, caches, old shift state and the stale lock, keeping baselines and sentinels", async (t) => {
  const s = setup(t);
  const out = await runGc(s.config);
  assert.equal(out.result.errors.length, 0);
  assert.equal(out.result.removedWorktrees.length, 2);
  assert.equal(out.result.removedDirs.length, 4);
  assert.deepEqual(out.result.removedShiftStates, [join(s.stateDir, "shifts", "s-old")]);
  assert.equal(out.result.removedStaleLock, true);
  assert.equal(existsSync(s.wtA), false);
  assert.equal(existsSync(s.wtB), false);
  assert.equal(existsSync(join(s.stateDir, "worktrees", "orphan")), false);
  assert.equal(existsSync(join(s.stateDir, "coverage")), false);
  assert.equal(existsSync(join(s.stateDir, "pr-bodies")), false);
  assert.equal(existsSync(join(s.stateDir, "sonar", "work")), false);
  assert.equal(existsSync(join(s.stateDir, "sonar", "baseline.json")), true);
  assert.equal(existsSync(join(s.stateDir, "shifts", "s-old")), false);
  assert.equal(existsSync(join(s.stateDir, "shifts", "s-active")), true);
  assert.equal(readLock(s.stateDir), null);
  assert.equal(isPaused(s.stateDir), true);
  assert.equal(stopFileExists(s.stateDir), true);
  assert.deepEqual(parseWorktreeList(git(s.targetDir, "worktree", "list", "--porcelain")).map(real), [real(s.targetDir)]);
  assert.match(renderGc(out, "Demo"), /8 items removed\./);

  writeFileSync(s.ledgerFile, JSON.stringify({ shiftId: "s-active", finishedAt: "2026-12-20T00:00:00.000Z", queue: [], findings: {} }));
  const second = await runGc(s.config);
  assert.deepEqual(second.result.removedShiftStates, [join(s.stateDir, "shifts", "s-active")]);
  assert.equal(existsSync(join(s.stateDir, "shifts", "s-active")), false);

  const third = await runGc(s.config);
  assert.equal(third.result.removedWorktrees.length + third.result.removedDirs.length + third.result.removedShiftStates.length, 0);
  assert.match(renderGc(third, "Demo"), /Nothing to clean\./);
});

test("gc refuses to touch anything while a shift holds the lock", async (t) => {
  const s = setup(t);
  writeLock(s.stateDir, { shiftId: "live" });
  await assert.rejects(() => runGc(s.config), /a shift is running/);
  await assert.rejects(() => runGc(s.config, { dryRun: true }), /a shift is running/);
  assert.equal(existsSync(s.wtA), true);
  clearLock(s.stateDir);
});

test("scripts/gc.js --dry-run --json reports the plan without deleting", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  const child = spawn(process.execPath, ["scripts/gc.js", "--dry-run", "--json"], {
    cwd: ROOT,
    env: {
      ...process.env,
      SWIRL_MODE: "stub",
      SWIRL_STATE_DIR: s.stateDir,
      SWIRL_RUNS_DIR: s.runsDir,
      SWIRL_TARGET_DIR: s.targetDir
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolveExit) => child.once("exit", resolveExit));
  assert.equal(code, 0, stderr);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.plan.worktrees.length, 2);
  assert.equal(existsSync(s.wtA), true, "dry run leaves worktrees alone");
});
