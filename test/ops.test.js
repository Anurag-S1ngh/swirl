import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../src/config.js";
import {
  RETRY_FILE,
  SKIP_FILE,
  clearPause,
  isPaused,
  pauseReason,
  queueKey,
  requestPause,
  writeLock
} from "../src/control.js";
import { Ledger } from "../src/ledger.js";
import { readJson, readJsonLines } from "../src/store.js";
import { lastShiftEventTs, renderWatchdog, runWatchdogOnce } from "../src/watchdog.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "test/fixtures/findings.json");
const THREE = readJson(FIXTURE).slice(0, 3);
const [A, B, C] = THREE.map((finding) => finding.key);

function makeDirs(t) {
  const base = mkdtempSync(join(tmpdir(), "swirl-ops-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const runsDir = join(base, "runs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  const findingsFile = join(base, "findings.json");
  writeFileSync(findingsFile, JSON.stringify(THREE));
  return { base, stateDir, runsDir, findingsFile, ledgerFile: join(stateDir, "ledger.json"), effectsFile: join(stateDir, "effects.jsonl") };
}

function spawnShift(dirs, env = {}) {
  const child = spawn(process.execPath, ["src/shift.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      SWIRL_MODE: "stub",
      SWIRL_FINDINGS_FILE: dirs.findingsFile,
      SWIRL_STUB_STEP_MS: "15",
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

function newestLog(dirs) {
  const files = readdirSync(dirs.runsDir).filter((name) => name.endsWith(".jsonl")).sort();
  return files.length ? join(dirs.runsDir, files.at(-1)) : null;
}

function logEvents(dirs) {
  const file = newestLog(dirs);
  return file ? readJsonLines(file) : [];
}

async function waitFor(check, label, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startWebhook(t) {
  const received = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        received.push(JSON.parse(body));
      } catch {
        received.push({ content: body, text: body });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  return { url: `http://127.0.0.1:${server.address().port}/hook`, received };
}

function webhookEvents(received) {
  const events = new Set();
  for (const payload of received) {
    const match = /\*\*(?:Swirl|Nit) night shift\*\* · (\w+)/.exec(String(payload?.content ?? ""));
    if (match) events.add(match[1]);
  }
  return events;
}

test("ledger noteOutcome counts failed/reverted streaks and resets on pr_opened", (t) => {
  const dirs = makeDirs(t);
  const ledger = new Ledger(dirs.ledgerFile);
  ledger.start(THREE.map((finding) => ({ key: finding.key, file: finding.file, line: finding.line })));
  assert.equal(ledger.data.consecutiveFailures, 0);
  ledger.noteOutcome("failed");
  ledger.noteOutcome("reverted");
  assert.equal(ledger.data.consecutiveFailures, 2);
  ledger.noteOutcome("skipped");
  assert.equal(ledger.data.consecutiveFailures, 2, "a skipped item leaves the streak unchanged");
  ledger.noteOutcome("pr_opened");
  assert.equal(ledger.data.consecutiveFailures, 0);
  assert.equal(readJson(dirs.ledgerFile).consecutiveFailures, 0);
});

test("circuit breaker pauses after consecutive failures and lifecycle webhooks fire", { timeout: 45_000 }, async (t) => {
  const dirs = makeDirs(t);
  const hook = await startWebhook(t);
  const run = spawnShift(dirs, {
    SWIRL_STUB_REJECT: `${A}:9,${B}:9,${C}:9`,
    SWIRL_MAX_ATTEMPTS: "1",
    SWIRL_MAX_CONSECUTIVE_FAILURES: "2",
    SWIRL_STUB_STEP_MS: "10",
    SWIRL_WEBHOOK_URL: hook.url
  });
  t.after(() => {
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
  });
  await waitFor(() => logEvents(dirs).some((event) => event.event === "circuit.open") && logEvents(dirs).some((event) => event.event === "shift.paused"), "circuit breaker pause");
  const held = readJson(dirs.ledgerFile);
  assert.ok(["failed", "reverted"].includes(held.findings[A].status));
  assert.ok(["failed", "reverted"].includes(held.findings[B].status));
  assert.equal(held.findings[C].status, "ranked", "the third item must not start while the breaker is open");
  assert.equal(held.consecutiveFailures, 0, "the streak resets when the breaker trips");
  assert.equal(held.circuitTrips, 1);
  assert.equal(isPaused(dirs.stateDir), true);
  assert.match(pauseReason(dirs.stateDir), /circuit breaker: 2 consecutive failed (findings|targets)/);
  const open = logEvents(dirs).find((event) => event.event === "circuit.open");
  assert.equal(open.kind, "failures");
  assert.equal(open.streak, 2);
  await waitFor(() => webhookEvents(hook.received).has("alert"), "alert webhook");
  assert.equal(webhookEvents(hook.received).has("started"), true);

  clearPause(dirs.stateDir);
  const done = await run.done;
  assert.equal(done.code, 0, done.stderr + done.stdout);
  const after = readJson(dirs.ledgerFile);
  assert.ok(["failed", "reverted"].includes(after.findings[C].status));
  assert.ok(after.finishedAt);
  assert.equal(after.circuitTrips, 1, "no second trip after the operator unpaused");
  const events = logEvents(dirs);
  assert.equal(events.filter((event) => event.event === "circuit.open").length, 1);
  const pausedAt = events.findIndex((event) => event.event === "shift.paused");
  const unpausedAt = events.findIndex((event) => event.event === "shift.unpaused");
  const startedC = events.findIndex((event) => event.event === "finding.started" && event.key === C);
  assert.ok(pausedAt >= 0 && unpausedAt > pausedAt && startedC > unpausedAt, "paused, then unpaused, then the next item started");
  await waitFor(() => webhookEvents(hook.received).has("finished"), "finished webhook");
  const kinds = webhookEvents(hook.received);
  for (const kind of ["started", "alert", "paused", "resumed", "finished"]) assert.equal(kinds.has(kind), true, `missing ${kind} webhook`);
});

test("budget alert auto-pauses once at the configured percentage and does not re-trip", { timeout: 45_000 }, async (t) => {
  const dirs = makeDirs(t);
  const now = Date.now();
  const ledger = {
    shiftId: "shift-2026-12-20T00-00-00-000Z-bbbbbbbb",
    startedAt: new Date(now - 60_000).toISOString(),
    deadline: new Date(now + 3_600_000).toISOString(),
    dutyUntil: new Date(now - 1000).toISOString(),
    mode: "stub",
    restarts: 0,
    costUsd: 85,
    consecutiveFailures: 0,
    circuitTrips: 0,
    budgetAlertedAt: null,
    budgets: { maxUsdPerShift: 100, maxUsdPerFinding: 2, maxAttempts: 3, maxHours: 1 },
    queue: THREE.map((finding) => ({ ...finding })),
    findings: {
      [A]: { status: "pr_opened", attempts: 1, pr: { url: "https://github.com/acme/fork/pull/1" } },
      [B]: { status: "ranked" },
      [C]: { status: "ranked" }
    }
  };
  writeFileSync(dirs.ledgerFile, JSON.stringify(ledger));
  const run = spawnShift(dirs, { SWIRL_MAX_USD_PER_SHIFT: "100", SWIRL_BUDGET_ALERT_PERCENT: "80", SWIRL_STUB_STEP_MS: "5" });
  t.after(() => {
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
  });
  await waitFor(() => logEvents(dirs).some((event) => event.event === "budget.alert") && logEvents(dirs).some((event) => event.event === "shift.paused"), "budget alert pause");
  const held = readJson(dirs.ledgerFile);
  assert.equal(held.findings[B].status, "ranked", "no work starts while the budget alert pauses the shift");
  assert.ok(Number.isFinite(Date.parse(held.budgetAlertedAt)));
  assert.equal(held.circuitTrips, 1);
  assert.equal(isPaused(dirs.stateDir), true);
  assert.match(pauseReason(dirs.stateDir), /budget alert: \$85\.00 of \$100\.00 cap \(85%\)/);
  const alert = logEvents(dirs).find((event) => event.event === "budget.alert");
  assert.equal(alert.percent, 85);
  assert.equal(alert.budgetUsd, 100);

  clearPause(dirs.stateDir);
  const done = await run.done;
  assert.equal(done.code, 0, done.stderr + done.stdout);
  const after = readJson(dirs.ledgerFile);
  assert.equal(after.findings[B].status, "pr_opened");
  assert.equal(after.findings[C].status, "pr_opened");
  assert.equal(after.costUsd, 85);
  assert.ok(after.finishedAt);
  assert.equal(logEvents(dirs).filter((event) => event.event === "budget.alert").length, 1);
});

test("a paused shift can be told to skip the current key and finishes the rest", { timeout: 30_000 }, async (t) => {
  const dirs = makeDirs(t);
  requestPause(dirs.stateDir, "operator");
  const run = spawnShift(dirs, { SWIRL_STUB_STEP_MS: "5" });
  t.after(() => {
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
  });
  await waitFor(() => logEvents(dirs).some((event) => event.event === "shift.paused"), "initial pause");
  queueKey(dirs.stateDir, SKIP_FILE, A);
  clearPause(dirs.stateDir);
  const done = await run.done;
  assert.equal(done.code, 0, done.stderr + done.stdout);
  const ledger = readJson(dirs.ledgerFile);
  assert.equal(ledger.findings[A].status, "skipped");
  assert.equal(ledger.findings[A].reason, "skipped by operator");
  assert.equal(ledger.findings[B].status, "pr_opened");
  assert.equal(ledger.findings[C].status, "pr_opened");
  const events = logEvents(dirs);
  const skip = events.find((event) => event.event === "finding.skipped" && event.key === A);
  assert.equal(skip.agent, "operator");
  assert.equal(events.some((event) => event.event === "finding.started" && event.key === A), false);
  assert.equal(existsSync(join(dirs.stateDir, SKIP_FILE)), false, "consumed/leftover markers are cleared on close");
});

test("a dashboard RETRY marker resets a failed key in place on the running shift", { timeout: 30_000 }, async (t) => {
  const dirs = makeDirs(t);
  const now = Date.now();
  const ledger = {
    shiftId: "shift-2026-12-20T00-00-00-000Z-cccccccc",
    startedAt: new Date(now - 60_000).toISOString(),
    deadline: new Date(now + 3_600_000).toISOString(),
    dutyUntil: new Date(now - 1000).toISOString(),
    mode: "stub",
    restarts: 0,
    costUsd: 0.4,
    consecutiveFailures: 1,
    circuitTrips: 0,
    budgetAlertedAt: null,
    budgets: { maxUsdPerShift: 40, maxUsdPerFinding: 2, maxAttempts: 3, maxHours: 1 },
    queue: THREE.map((finding) => ({ ...finding })),
    findings: {
      [A]: { status: "failed", attempts: 2, reason: "stale failure", costUsd: 0.4, feedback: "old", rejections: [{ attempt: 2, stage: "sonar", reason: "old" }] },
      [B]: { status: "ranked" },
      [C]: { status: "ranked" }
    }
  };
  writeFileSync(dirs.ledgerFile, JSON.stringify(ledger));
  const cpDir = join(dirs.stateDir, "shifts", ledger.shiftId, "checkpoints");
  const journalDir = join(dirs.stateDir, "shifts", ledger.shiftId, "journal");
  mkdirSync(cpDir, { recursive: true });
  mkdirSync(journalDir, { recursive: true });
  writeFileSync(join(cpDir, `${A}.a1.json`), JSON.stringify({ stale: true }));
  writeFileSync(join(journalDir, `${A}.a1.json`), JSON.stringify({ stale: true }));
  requestPause(dirs.stateDir, "operator");
  const run = spawnShift(dirs, { SWIRL_STUB_STEP_MS: "5" });
  t.after(() => {
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
  });
  await waitFor(() => logEvents(dirs).some((event) => event.event === "shift.paused"), "initial pause");
  queueKey(dirs.stateDir, RETRY_FILE, A);
  clearPause(dirs.stateDir);
  const done = await run.done;
  assert.equal(done.code, 0, done.stderr + done.stdout);
  const after = readJson(dirs.ledgerFile);
  assert.equal(after.findings[A].status, "pr_opened");
  assert.equal(after.findings[A].retryCount, 1);
  assert.equal(after.findings[A].retryHistory.length, 1);
  assert.equal(after.findings[A].retryHistory[0].status, "failed");
  assert.equal(after.findings[A].retryHistory[0].reason, "stale failure");
  assert.ok(["log-and-rethrow", "refactored"].includes(after.findings[A].strategy));
  assert.equal(after.consecutiveFailures, 0);
  assert.equal(after.findings[B].status, "pr_opened");
  assert.equal(after.findings[C].status, "pr_opened");
  assert.ok(after.finishedAt);
  const events = logEvents(dirs);
  const requeued = events.find((event) => event.event === "finding.requeued" && event.key === A);
  assert.ok(requeued);
  assert.equal(requeued.agent, "operator");
  assert.equal(requeued.note, "dashboard");
  assert.equal(requeued.from, "failed");
  assert.ok(events.some((event) => event.event === "finding.done" && event.key === A));
  const isStale = (file) => existsSync(file) && readFileSync(file, "utf8").includes('"stale":true');
  assert.equal(isStale(join(cpDir, `${A}.a1.json`)), false, "the stale checkpoint is cleared before the in-place retry");
  assert.equal(isStale(join(journalDir, `${A}.a1.json`)), false, "the stale journal is cleared before the in-place retry");
  assert.equal(existsSync(join(dirs.stateDir, RETRY_FILE)), false);
});

test("watchdog flags a stalled shift once, recovers on a fresh event, and ignores operator pauses", { timeout: 30_000 }, async (t) => {
  const dirs = makeDirs(t);
  const worker = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
  });
  const now = Date.parse("2026-12-20T12:00:00.000Z");
  const logFile = join(dirs.runsDir, "shift-watch.jsonl");
  writeFileSync(logFile, `${JSON.stringify({ ts: new Date(now - 50 * 60_000).toISOString(), event: "shift.started", total: 3 })}\n`);
  writeLock(dirs.stateDir, { shiftId: "shift-watch" });
  // replace the lock pid with the live worker so activeLock sees a running shift
  writeFileSync(join(dirs.stateDir, "shift.pid"), JSON.stringify({ pid: worker.pid, shiftId: "shift-watch" }));
  const config = loadConfig({
    mode: "stub",
    stateDir: dirs.stateDir,
    runsDir: dirs.runsDir,
    ledgerFile: dirs.ledgerFile,
    sonar: { ...loadConfig().sonar, token: "watch-secret-token-123456" },
    watchdogStallMinutes: 30
  });

  const idleConfig = loadConfig({ ...config, stateDir: join(dirs.base, "empty-state") });
  assert.equal((await runWatchdogOnce(idleConfig, { now })).state, "idle");

  // watchdog's own events do not reset the heartbeat
  appendFileSync(logFile, `${JSON.stringify({ ts: new Date(now - 60_000).toISOString(), event: "watchdog.stall" })}\n`);
  assert.equal(lastShiftEventTs(logFile), new Date(now - 50 * 60_000).toISOString());

  const calls = [];
  const notify = async (...args) => {
    calls.push(args);
    return "delivered";
  };
  const stalled = await runWatchdogOnce(config, { project: "Swirl", now, notify });
  assert.equal(stalled.state, "stalled");
  assert.equal(stalled.ok, false);
  assert.equal(stalled.alreadyAlerted, false);
  assert.equal(stalled.ageMinutes, 50);
  assert.equal(isPaused(dirs.stateDir), true);
  assert.match(pauseReason(dirs.stateDir), /^watchdog: no log event for 50 min/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], "Swirl");
  assert.equal(calls[0][2], "stalled");
  assert.match(calls[0][3], /No shift log event for 50 min/);
  assert.match(renderWatchdog(stalled, "Swirl"), /Swirl watchdog · stalled · last event 50 min ago/);
  const afterStall = readJsonLines(logFile);
  assert.equal(afterStall.filter((event) => event.event === "watchdog.stall").length, 2, "the pre-seeded + newly appended stall events");
  const latestStall = afterStall.at(-1);
  assert.equal(latestStall.agent, "watchdog");
  assert.equal(latestStall.ageMinutes, 50);

  const repeat = await runWatchdogOnce(config, { project: "Swirl", now: now + 30_000, notify });
  assert.equal(repeat.state, "stalled");
  assert.equal(repeat.alreadyAlerted, true);
  assert.equal(calls.length, 1, "the alert is not repeated");
  assert.equal(readJsonLines(logFile).filter((event) => event.event === "watchdog.stall").length, 2);

  if (isPaused(dirs.stateDir)) clearPause(dirs.stateDir);
  requestPause(dirs.stateDir, "operator");
  const paused = await runWatchdogOnce(config, { project: "Swirl", now: now + 60_000, notify });
  assert.equal(paused.state, "paused");
  assert.equal(paused.ok, true);
  assert.match(pauseReason(dirs.stateDir), /^operator$/);
  assert.equal(calls.length, 1);
  clearPause(dirs.stateDir);

  // fresh real shift event -> recovered, watchdog pause released
  const freshTs = new Date(now + 20 * 60_000).toISOString();
  appendFileSync(logFile, `${JSON.stringify({ ts: freshTs, event: "step.done", key: "a", step: "fix" })}\n`);
  const recovered = await runWatchdogOnce(config, { project: "Swirl", now: now + 21 * 60_000, notify });
  assert.equal(recovered.state, "healthy");
  assert.equal(recovered.ok, true);
  assert.equal(afterStall.at(-1).event, "watchdog.stall");
  assert.ok(readJsonLines(logFile).some((event) => event.event === "watchdog.recovered"));
  assert.equal(isPaused(dirs.stateDir), false);
  assert.equal(existsSync(join(dirs.stateDir, "watchdog.json")), false);
});

test("watchdog CLI --once --json exits 1 on a stall and 0 when idle", { timeout: 30_000 }, async (t) => {
  const dirs = makeDirs(t);
  const baseEnv = { ...process.env, SWIRL_STATE_DIR: dirs.stateDir, SWIRL_RUNS_DIR: dirs.runsDir, SWIRL_WATCHDOG_STALL_MIN: "10" };
  const idle = await new Promise((resolveExit) => {
    const child = spawn(process.execPath, ["scripts/watchdog.js", "--once", "--json"], { cwd: ROOT, env: baseEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
    child.once("exit", (code) => resolveExit({ code, out }));
  });
  assert.equal(idle.code, 0, idle.out);
  assert.equal(JSON.parse(idle.out).state, "idle");

  const worker = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
  });
  writeFileSync(join(dirs.stateDir, "shift.pid"), JSON.stringify({ pid: worker.pid, shiftId: "shift-cli-watch" }));
  writeFileSync(join(dirs.runsDir, "shift-cli-watch.jsonl"), `${JSON.stringify({ ts: new Date(Date.now() - 30 * 60_000).toISOString(), event: "shift.started" })}\n`);
  const stalled = await new Promise((resolveExit) => {
    const child = spawn(process.execPath, ["scripts/watchdog.js", "--once", "--json"], { cwd: ROOT, env: baseEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
    child.once("exit", (code) => resolveExit({ code, out }));
  });
  assert.equal(stalled.code, 1, stalled.out);
  const parsed = JSON.parse(stalled.out);
  assert.equal(parsed.state, "stalled");
  assert.equal(isPaused(dirs.stateDir), true);
});
