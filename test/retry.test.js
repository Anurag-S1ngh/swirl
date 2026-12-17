import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { readJson, readJsonLines } from "../src/store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FINDINGS = readJson(join(ROOT, "test/fixtures/findings.json")).slice(0, 3);
const [A, B, C] = FINDINGS.map((f) => f.key);

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), "swirl-retry-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const findingsFile = join(base, "findings.json");
  writeFileSync(findingsFile, JSON.stringify(FINDINGS));
  return { base, stateDir: join(base, "state"), runsDir: join(base, "runs"), findingsFile };
}

function shift(dirs, env) {
  const child = spawn(process.execPath, ["src/shift.js"], {
    cwd: ROOT,
    env: { ...process.env, SWIRL_MODE: "stub", SWIRL_STATE_DIR: dirs.stateDir, SWIRL_RUNS_DIR: dirs.runsDir, SWIRL_FINDINGS_FILE: dirs.findingsFile, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", (c) => (output += c));
  child.stderr.on("data", (c) => (output += c));
  return { child, done: new Promise((r) => child.once("exit", (code, signal) => r({ code, signal, output }))) };
}

const events = (dirs) =>
  existsSync(dirs.runsDir)
    ? readdirSync(dirs.runsDir)
        .filter((n) => n.endsWith(".jsonl"))
        .flatMap((n) => readJsonLines(join(dirs.runsDir, n)))
    : [];

test("Gatekeeper rejections go back to the Fixer; max attempts ends in failed", { timeout: 60_000 }, async (t) => {
  const dirs = setup(t);
  // A: rejected twice, passes on attempt 3. B: rejected every time. C: clean.
  const { code, output } = await shift(dirs, { SWIRL_STUB_STEP_MS: "20", SWIRL_STUB_REJECT: `${A}:2,${B}:9` }).done;
  assert.equal(code, 0, output);

  const ledger = readJson(join(dirs.stateDir, "ledger.json"));
  assert.equal(ledger.findings[A].status, "pr_opened");
  assert.equal(ledger.findings[A].attempts, 3);
  assert.equal(ledger.findings[A].rejections.length, 2);
  assert.equal(ledger.findings[B].status, "failed");
  assert.match(ledger.findings[B].reason, /^rejected 3 times/);
  assert.equal(ledger.findings[C].status, "pr_opened");
  assert.equal(ledger.findings[C].attempts, 1);

  const effects = readJsonLines(join(dirs.stateDir, "effects.jsonl")).filter((e) => e.phase === "end");
  const fixesOfA = effects.filter((e) => e.key === A && e.tool === "fix_finding");
  assert.deepEqual(fixesOfA.map((e) => e.attempt ?? 1), [1, 2, 3], "one fix per attempt");
  assert.equal(effects.filter((e) => e.key === B && e.tool === "open_pr").length, 0, "a rejected finding never gets a PR");

  const log = events(dirs);
  assert.equal(log.filter((e) => e.event === "gate.rejected").length, 2 + 3);
  assert.equal(log.filter((e) => e.event === "finding.retry").length, 2 + 2);
  assert.ok(existsSync(join(dirs.runsDir, `${ledger.shiftId}.report.md`)), "morning report written");
  assert.ok(existsSync(join(dirs.runsDir, `${ledger.shiftId}.report.html`)));
});

test("kill -9 during a retry resumes the same attempt, not attempt 1", { timeout: 60_000 }, async (t) => {
  const dirs = setup(t);
  const env = { SWIRL_STUB_STEP_MS: "250", SWIRL_STUB_REJECT: `${A}:1` };
  const first = shift(dirs, env);
  // Pull the plug while attempt 2's fix is in flight (started, not yet finished).
  for (let i = 0; i < 3000; i += 1) {
    const effects = existsSync(join(dirs.stateDir, "effects.jsonl")) ? readJsonLines(join(dirs.stateDir, "effects.jsonl")) : [];
    const mine = effects.filter((e) => e.key === A && e.tool === "fix_finding" && e.attempt === 2);
    if (mine.some((e) => e.phase === "start") && !mine.some((e) => e.phase === "end")) break;
    await sleep(10);
  }
  first.child.kill("SIGKILL");
  await first.done;

  const second = await shift(dirs, env).done;
  assert.equal(second.code, 0, second.output);
  const ledger = readJson(join(dirs.stateDir, "ledger.json"));
  assert.equal(ledger.restarts, 1);
  assert.equal(ledger.findings[A].status, "pr_opened");
  assert.equal(ledger.findings[A].attempts, 2);
  const resumed = events(dirs).find((e) => e.event === "shift.resumed");
  assert.match(resumed.message, /attempt 2/);
  const fixEnds = readJsonLines(join(dirs.stateDir, "effects.jsonl")).filter((e) => e.key === A && e.tool === "fix_finding" && e.phase === "end");
  assert.deepEqual(fixEnds.map((e) => e.attempt ?? 1), [1, 2], "attempt 1 is not redone; the in-flight attempt 2 finishes exactly once");
});

test("shift budget: when the time limit is hit, remaining findings are skipped honestly", { timeout: 60_000 }, async (t) => {
  const dirs = setup(t);
  const { code, output } = await shift(dirs, { SWIRL_STUB_STEP_MS: "10", SWIRL_MAX_HOURS: "0" }).done;
  assert.equal(code, 0, output);
  const ledger = readJson(join(dirs.stateDir, "ledger.json"));
  for (const key of [A, B, C]) {
    assert.equal(ledger.findings[key].status, "skipped");
    assert.match(ledger.findings[key].reason, /time limit/);
  }
});
