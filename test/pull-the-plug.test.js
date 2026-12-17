import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { readJson, readJsonLines } from "../src/store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = "test/fixtures/findings.json";
const TOOLS = ["fix_finding", "run_tests", "sonar_check", "open_pr"];
const TEST_TIMEOUT_MS = 120_000;

function makeDirs(t) {
  const base = mkdtempSync(join(tmpdir(), "swirl-pull-the-plug-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return {
    base,
    stateDir: join(base, "state"),
    runsDir: join(base, "runs"),
    effectsFile: join(base, "state", "effects.jsonl"),
    ledgerFile: join(base, "state", "ledger.json")
  };
}

function shiftEnv(dirs, stepMs) {
  return {
    ...process.env,
    SWIRL_MODE: "stub",
    SWIRL_FINDINGS_FILE: FIXTURE,
    SWIRL_STUB_STEP_MS: String(stepMs),
    SWIRL_STATE_DIR: dirs.stateDir,
    SWIRL_RUNS_DIR: dirs.runsDir
  };
}

function spawnShift(dirs, stepMs) {
  const child = spawn(process.execPath, ["src/shift.js"], {
    cwd: ROOT,
    env: shiftEnv(dirs, stepMs),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const done = new Promise((resolveDone) => {
    child.once("exit", (code, signal) => resolveDone({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

/** Read effects, tolerating a half-written trailing line while another process is appending. */
function readEffects(file) {
  try {
    return existsSync(file) ? readJsonLines(file) : [];
  } catch {
    return [];
  }
}

function allRunLogs(runsDir) {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .flatMap((name) => readJsonLines(join(runsDir, name)));
}

test("kill -9 mid-step, restart resumes without repeating a completed side effect", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const dirs = makeDirs(t);
  const findings = readJson(join(ROOT, FIXTURE));
  assert.equal(findings.length, 6, "fixture must contain 6 findings");
  const totalEnds = findings.length * TOOLS.length;

  // --- Run 1: kill while a step is in flight, after finding 2 has started. ---
  const first = spawnShift(dirs, 300);
  t.after(() => {
    if (first.child.exitCode === null && first.child.signalCode === null) first.child.kill("SIGKILL");
  });

  const deadline = Date.now() + 60_000;
  let endsAtKill = 0;
  for (;;) {
    const effects = readEffects(dirs.effectsFile);
    let lastEnd = -1;
    let endCount = 0;
    for (let i = 0; i < effects.length; i += 1) {
      if (effects[i].phase === "end") {
        lastEnd = i;
        endCount += 1;
      }
    }
    const startInFlight = lastEnd >= 0 && effects.slice(lastEnd + 1).some((e) => e.phase === "start");
    if (endCount >= 7 && startInFlight) {
      endsAtKill = endCount;
      break;
    }
    if (Date.now() > deadline) {
      first.child.kill("SIGKILL");
      const partial = await first.done;
      assert.fail(`timed out waiting for a kill window (ends=${endCount})\nstdout:\n${partial.stdout}\nstderr:\n${partial.stderr}`);
    }
    await sleep(10);
  }

  first.child.kill("SIGKILL");
  const killed = await first.done;
  assert.equal(killed.signal, "SIGKILL", `first run should die by SIGKILL\nstdout:\n${killed.stdout}\nstderr:\n${killed.stderr}`);
  assert.ok(endsAtKill >= 7, `expected at least 7 completed effects before kill, saw ${endsAtKill}`);
  assert.ok(endsAtKill < totalEnds, `kill must land before the shift completes (saw ${endsAtKill}/${totalEnds} ends)`);
  assert.equal(existsSync(join(dirs.runsDir, `${readJson(dirs.ledgerFile).shiftId}.jsonl`)), true, "first run should have written its run log");
  assert.equal(readJson(dirs.ledgerFile).finishedAt, undefined, "killed shift must not be marked finished");

  // --- Run 2: same state/run dirs, must resume and finish. ---
  const second = spawnShift(dirs, 300);
  t.after(() => {
    if (second.child.exitCode === null && second.child.signalCode === null) second.child.kill("SIGKILL");
  });
  const finished = await second.done;
  assert.equal(
    finished.code,
    0,
    `second run should exit 0 (code=${finished.code}, signal=${finished.signal})\nstdout:\n${finished.stdout}\nstderr:\n${finished.stderr}`
  );

  // Ledger: every finding pr_opened, exactly one restart recorded.
  const ledger = readJson(dirs.ledgerFile);
  assert.equal(ledger.restarts, 1);
  assert.equal(ledger.queue.length, 6);
  for (const finding of findings) {
    assert.equal(ledger.findings[finding.key]?.status, "pr_opened", `finding ${finding.key} should be pr_opened`);
  }
  assert.ok(typeof ledger.finishedAt === "string" && ledger.finishedAt.length > 0, "finished shift should be stamped");

  // Effects across both runs: each (tool, key) completed exactly once.
  const effects = readJsonLines(dirs.effectsFile);
  const ends = effects.filter((e) => e.phase === "end");
  const endCounts = new Map();
  for (const effect of ends) {
    const pair = `${effect.tool}::${effect.key}`;
    endCounts.set(pair, (endCounts.get(pair) ?? 0) + 1);
  }
  const expectedPairs = findings.flatMap((f) => TOOLS.map((tool) => `${tool}::${f.key}`));
  assert.equal(ends.length, totalEnds, "expected one completed effect per (tool, finding)");
  assert.equal(endCounts.size, expectedPairs.length, "unexpected (tool, key) pair in effects");
  for (const pair of expectedPairs) {
    assert.equal(endCounts.get(pair), 1, `expected exactly one completed effect for ${pair}`);
  }

  // Every open_pr effect (start and end) is idempotent per finding, and the six completed PRs cover all findings.
  const openPrEffects = effects.filter((e) => e.tool === "open_pr");
  for (const effect of openPrEffects) {
    assert.equal(effect.idempotencyKey, `swirl/${effect.key}`, "open_pr effects must carry the branch idempotency key");
  }
  const openedKeys = openPrEffects
    .filter((e) => e.phase === "end")
    .map((e) => e.key)
    .sort();
  assert.deepEqual(openedKeys, findings.map((f) => f.key).sort(), "each finding's PR must be opened exactly once");

  // Run log: the resumed shift logged a shift.resumed event pointing at a finding n/6.
  const shiftLogFile = join(dirs.runsDir, `${ledger.shiftId}.jsonl`);
  assert.equal(existsSync(shiftLogFile), true, `expected run log ${shiftLogFile}`);
  const logs = allRunLogs(dirs.runsDir);
  const resumed = logs.filter((entry) => entry.event === "shift.resumed");
  assert.equal(resumed.length, 1, "expected exactly one shift.resumed event");
  assert.match(resumed[0].message, /Resumed at finding \d+\/6/);
  assert.equal(resumed[0].restarts, 1);
  assert.equal(resumed[0].pid, second.child.pid);
  assert.ok(
    logs.some((entry) => entry.event === "shift.resumed" && entry.message.startsWith("Resumed at finding ")),
    "shift.resumed must describe where the shift picked up"
  );
});

test("running shift.js after a completed shift starts a new shift with a new shiftId", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const dirs = makeDirs(t);
  const findings = readJson(join(ROOT, FIXTURE));

  // First shift runs to completion.
  const first = spawnShift(dirs, 10);
  t.after(() => {
    if (first.child.exitCode === null && first.child.signalCode === null) first.child.kill("SIGKILL");
  });
  const firstExit = await first.done;
  assert.equal(
    firstExit.code,
    0,
    `first run should exit 0\nstdout:\n${firstExit.stdout}\nstderr:\n${firstExit.stderr}`
  );

  const ledgerAfterFirst = readJson(dirs.ledgerFile);
  assert.equal(typeof ledgerAfterFirst.finishedAt, "string", "first shift must be marked finished");
  assert.equal(ledgerAfterFirst.restarts, 0);
  for (const finding of findings) {
    assert.equal(ledgerAfterFirst.findings[finding.key].status, "pr_opened");
  }
  const firstLogFile = join(dirs.runsDir, `${ledgerAfterFirst.shiftId}.jsonl`);
  assert.equal(existsSync(firstLogFile), true);
  assert.ok(readJsonLines(firstLogFile).some((e) => e.event === "shift.finished"));

  // Second invocation: ledger exists and is finished, so shift.js takes the "new shift" branch.
  const second = spawnShift(dirs, 10);
  t.after(() => {
    if (second.child.exitCode === null && second.child.signalCode === null) second.child.kill("SIGKILL");
  });
  const secondExit = await second.done;
  assert.equal(
    secondExit.code,
    0,
    `second run should exit 0\nstdout:\n${secondExit.stdout}\nstderr:\n${secondExit.stderr}`
  );

  const ledgerAfterSecond = readJson(dirs.ledgerFile);
  assert.notEqual(ledgerAfterSecond.shiftId, ledgerAfterFirst.shiftId, "rerun after a finished shift must mint a new shiftId");
  assert.match(ledgerAfterSecond.shiftId, /^shift-/);
  assert.equal(ledgerAfterSecond.restarts, 0, "a brand new shift starts with zero restarts");
  assert.equal(typeof ledgerAfterSecond.finishedAt, "string");
  assert.ok(ledgerAfterSecond.startedAt >= ledgerAfterFirst.finishedAt, "new shift starts after the old one finished");
  assert.deepEqual(ledgerAfterSecond.queue.map((f) => f.key), findings.map((f) => f.key));
  for (const finding of findings) {
    assert.equal(ledgerAfterSecond.findings[finding.key].status, "pr_opened");
  }

  // Both shifts have their own run log; the second is a fresh start, not a resume.
  const runFiles = readdirSync(dirs.runsDir).filter((name) => name.endsWith(".jsonl")).sort();
  assert.deepEqual(runFiles, [`${ledgerAfterFirst.shiftId}.jsonl`, `${ledgerAfterSecond.shiftId}.jsonl`].sort());
  const secondLog = readJsonLines(join(dirs.runsDir, `${ledgerAfterSecond.shiftId}.jsonl`));
  assert.ok(secondLog.some((e) => e.event === "shift.started"), "new shift should log shift.started");
  assert.ok(secondLog.some((e) => e.event === "shift.finished"), "new shift should log shift.finished");
  assert.equal(secondLog.some((e) => e.event === "shift.resumed"), false, "new shift must not log shift.resumed");
  // The new shift must really do the work: its checkpoints and journal are its own, not the old shift's.
  const secondShiftEnds = readJsonLines(dirs.effectsFile).filter((e) => e.phase === "end" && e.ts >= ledgerAfterSecond.startedAt);
  assert.equal(secondShiftEnds.length, ledgerAfterSecond.queue.length * 4, "every finding's 4 steps must run again in the new shift");
  assert.equal(allRunLogs(dirs.runsDir).some((e) => e.event === "shift.resumed"), false, "neither run should log shift.resumed");
});
