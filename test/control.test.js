import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  activeLock,
  clearLock,
  clearPause,
  clearStop,
  isPaused,
  pidAlive,
  readLock,
  renderStatus,
  requestPause,
  requestStop,
  shiftStatus,
  stopFileExists,
  writeLock
} from "../src/control.js";
import { runAudit } from "../src/audit.js";
import { loadConfig } from "../src/config.js";
import { readJson, readJsonLines } from "../src/store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = "test/fixtures/findings.json";
const DEAD_PID = 2_147_483_646;

function tempDirs(t, prefix) {
  const base = mkdtempSync(join(tmpdir(), `swirl-${prefix}-`));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, stateDir: join(base, "state"), runsDir: join(base, "runs") };
}

function spawnShift(dirs, env = {}) {
  const child = spawn(process.execPath, ["src/shift.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      SWIRL_MODE: "stub",
      SWIRL_FINDINGS_FILE: FIXTURE,
      SWIRL_STUB_STEP_MS: "80",
      SWIRL_STATE_DIR: dirs.stateDir,
      SWIRL_RUNS_DIR: dirs.runsDir,
      SWIRL_DUTY_HOURS: "0",
      ...env
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const done = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal, stdout, stderr })));
  return { child, done };
}

function logEvents(dirs) {
  if (!existsSync(dirs.runsDir)) return [];
  const files = readdirSync(dirs.runsDir).filter((name) => name.endsWith(".jsonl")).sort();
  const newest = files.at(-1);
  return newest ? readJsonLines(join(dirs.runsDir, newest)) : [];
}

async function waitFor(check, label, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(15);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("lock helpers: live owner is detected, stale locks are ignored, clearLock only removes its own pid", (t) => {
  const dirs = tempDirs(t, "lock");
  writeLock(dirs.stateDir, { shiftId: "s1" });
  const lock = readLock(dirs.stateDir);
  assert.equal(lock.pid, process.pid);
  assert.equal(lock.shiftId, "s1");
  assert.equal(activeLock(dirs.stateDir).pid, process.pid);
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(DEAD_PID), false);
  assert.equal(pidAlive("nope"), false);
  clearLock(dirs.stateDir);
  assert.equal(readLock(dirs.stateDir), null);

  writeFileSync(join(dirs.stateDir, "shift.pid"), JSON.stringify({ pid: DEAD_PID, shiftId: "dead" }));
  assert.equal(activeLock(dirs.stateDir), null, "a lock left by kill -9 is stale");
  clearLock(dirs.stateDir);
  assert.equal(readLock(dirs.stateDir), null, "a stale lock may be cleared");

  const other = spawn("sleep", ["5"], { stdio: "ignore" });
  try {
    writeFileSync(join(dirs.stateDir, "shift.pid"), JSON.stringify({ pid: other.pid, shiftId: "other" }));
    clearLock(dirs.stateDir);
    assert.equal(readLock(dirs.stateDir).shiftId, "other", "a lock owned by a live pid is left alone");
  } finally {
    other.kill("SIGKILL");
  }
});

test("sentinel files and shiftStatus describe pause, stop and current work", (t) => {
  const dirs = tempDirs(t, "status");
  const ledger = {
    shiftId: "shift-test",
    mode: "live",
    startedAt: "2026-12-17T22:00:00.000Z",
    deadline: "2026-12-18T08:00:00.000Z",
    budgets: { maxUsdPerShift: 40 },
    costUsd: 1.5,
    restarts: 2,
    queue: [
      { key: "a", file: "a.js", line: 1 },
      { key: "b", file: "b.js", line: 2 },
      { key: "c", file: "c.js", line: 3 }
    ],
    findings: {
      a: { status: "pr_opened" },
      b: { status: "fixing", attempts: 2, lastStep: "fix", costUsd: 0.4 },
      c: { status: "ranked" }
    }
  };
  let status = shiftStatus(dirs.stateDir, ledger);
  assert.equal(status.hasLedger, true);
  assert.equal(status.done, 1);
  assert.equal(status.waiting, 2);
  assert.equal(status.total, 3);
  assert.equal(status.current.key, "b");
  assert.equal(status.current.attempts, 2);
  assert.equal(status.current.lastStep, "fix");
  assert.equal(status.running, false);
  assert.equal(status.paused, false);
  assert.equal(status.stopRequested, false);
  const idleText = renderStatus(status);
  assert.match(idleText, /shift-test · live · not running \(resumable\)/);
  assert.match(idleText, /Progress: 1\/3 done, 2 waiting · \$1\.50 of \$40 cap · 2 restarts/);
  assert.match(idleText, /Current: b\.js:2 \(b\) · status=fixing · attempt 2 · last step=fix/);

  requestPause(dirs.stateDir);
  assert.equal(isPaused(dirs.stateDir), true);
  status = shiftStatus(dirs.stateDir, ledger);
  assert.equal(status.paused, true);
  assert.match(renderStatus(status), /paused/);
  clearPause(dirs.stateDir);

  requestStop(dirs.stateDir, "test");
  assert.equal(stopFileExists(dirs.stateDir), true);
  status = shiftStatus(dirs.stateDir, ledger);
  assert.equal(status.stopRequested, true);
  assert.match(renderStatus(status), /stopped \(resumable\)/);
  clearStop(dirs.stateDir);
  assert.equal(stopFileExists(dirs.stateDir), false);
  assert.match(renderStatus(shiftStatus(dirs.stateDir, null)), /No shift in state/);

  const finished = {
    ...ledger,
    finishedAt: "2026-12-18T01:00:00.000Z",
    stoppedReason: "stopped by operator (SIGTERM)",
    findings: { a: { status: "pr_opened" }, b: { status: "skipped" }, c: { status: "failed" } }
  };
  status = shiftStatus(dirs.stateDir, finished);
  assert.equal(status.done, 3);
  assert.equal(status.current, null);
  const doneText = renderStatus(status);
  assert.match(doneText, /finished/);
  assert.match(doneText, /Stopped: stopped by operator/);
});

test("pause holds the shift before any work and clearing PAUSE lets it continue", { timeout: 30_000 }, async (t) => {
  const dirs = tempDirs(t, "pause");
  requestPause(dirs.stateDir, "test");
  const run = spawnShift(dirs, { SWIRL_STUB_STEP_MS: "15" });
  t.after(() => {
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
  });
  await waitFor(() => logEvents(dirs).some((e) => e.event === "shift.paused"), "shift.paused event");
  assert.equal(existsSync(join(dirs.stateDir, "effects.jsonl")), false, "no side effect while paused");
  const held = readJson(join(dirs.stateDir, "ledger.json"));
  assert.equal(held.findings[held.queue[0].key].status, "ranked");
  clearPause(dirs.stateDir);
  const result = await run.done;
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const ledger = readJson(join(dirs.stateDir, "ledger.json"));
  assert.ok(ledger.finishedAt);
  assert.ok(ledger.queue.every((f) => ledger.findings[f.key].status === "pr_opened"));
  const events = logEvents(dirs);
  const pausedAt = events.findIndex((e) => e.event === "shift.paused");
  const startedAt = events.findIndex((e) => e.event === "finding.started");
  const unpausedAt = events.findIndex((e) => e.event === "shift.unpaused");
  assert.ok(pausedAt >= 0 && startedAt > pausedAt && unpausedAt > pausedAt, "paused, then unpaused, then work started");
  assert.equal(events.filter((e) => e.event === "shift.paused").length, 1);
});

test("SIGTERM stops gracefully after the in-flight attempt, writes the report and leaves the shift resumable", { timeout: 60_000 }, async (t) => {
  const dirs = tempDirs(t, "stop");
  const run = spawnShift(dirs, { SWIRL_STUB_STEP_MS: "60" });
  t.after(() => {
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
  });
  await waitFor(() => logEvents(dirs).some((e) => e.event === "finding.done"), "first finding.done");
  run.child.kill("SIGTERM");
  const stopped = await run.done;
  assert.equal(stopped.code, 0, stopped.stderr + stopped.stdout);

  const partial = readJson(join(dirs.stateDir, "ledger.json"));
  assert.equal(partial.finishedAt, undefined, "graceful stop must not mark the shift finished");
  assert.match(partial.stoppedReason, /^stopped by operator \(SIGTERM\)$/);
  const isFinal = (key) => ["pr_opened", "skipped", "failed", "reverted"].includes(partial.findings[key].status);
  const finals = partial.queue.filter((f) => isFinal(f.key));
  assert.ok(finals.length >= 1 && finals.length < partial.queue.length, `expected a partial shift, got ${finals.length}/${partial.queue.length}`);
  const events = logEvents(dirs);
  assert.ok(events.some((e) => e.event === "shift.stopped"));
  assert.ok(!events.some((e) => e.event === "shift.finished"));
  const htmlFile = join(dirs.runsDir, `${partial.shiftId}.report.html`);
  assert.equal(existsSync(join(dirs.runsDir, `${partial.shiftId}.report.md`)), true, "stopped shift still writes the markdown report");
  assert.equal(existsSync(htmlFile), true, "stopped shift still writes the HTML report");
  assert.ok(readFileSync(htmlFile, "utf8").includes("Stopped: stopped by operator (SIGTERM)"));
  assert.equal(readLock(dirs.stateDir), null, "lock released");

  const resumed = await spawnShift(dirs, { SWIRL_STUB_STEP_MS: "15" }).done;
  assert.equal(resumed.code, 0, resumed.stderr + resumed.stdout);
  const done = readJson(join(dirs.stateDir, "ledger.json"));
  assert.ok(done.finishedAt, "resumed shift finishes");
  assert.equal(done.stoppedReason, null);
  assert.ok(done.queue.every((f) => done.findings[f.key].status === "pr_opened"));
  assert.equal(done.restarts, 1);
  assert.ok(logEvents(dirs).some((e) => e.event === "shift.resumed"));
  const auditConfig = loadConfig({
    mode: "stub",
    stateDir: dirs.stateDir,
    runsDir: dirs.runsDir,
    ledgerFile: join(dirs.stateDir, "ledger.json"),
    effectsFile: join(dirs.stateDir, "effects.jsonl"),
    findingsFile: FIXTURE
  });
  const audit = await runAudit(auditConfig, { offline: true });
  assert.equal(audit.ok, true, `resumed shift should pass audit: ${JSON.stringify(audit.checks.filter((c) => c.status === "fail"))}`);
});

test("a second shift refuses to start while another holds the lock", { timeout: 30_000 }, async (t) => {
  const dirs = tempDirs(t, "lockrun");
  requestPause(dirs.stateDir, "test");
  const first = spawnShift(dirs, { SWIRL_STUB_STEP_MS: "10" });
  t.after(() => {
    if (first.child.exitCode === null && first.child.signalCode === null) first.child.kill("SIGKILL");
  });
  await waitFor(() => logEvents(dirs).some((e) => e.event === "shift.paused"), "first shift paused");
  const lock = activeLock(dirs.stateDir);
  assert.ok(lock && lock.pid === first.child.pid, "lock names the running shift's pid");
  const second = await spawnShift(dirs, { SWIRL_STUB_STEP_MS: "10" }).done;
  assert.notEqual(second.code, 0);
  assert.match(second.stderr + second.stdout, /another shift is already running/);
  clearPause(dirs.stateDir);
  const firstDone = await first.done;
  assert.equal(firstDone.code, 0, firstDone.stderr + firstDone.stdout);
  assert.equal(activeLock(dirs.stateDir), null);
  assert.ok(readJson(join(dirs.stateDir, "ledger.json")).finishedAt);
});
