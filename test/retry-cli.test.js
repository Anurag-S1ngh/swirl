import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAudit } from "../src/audit.js";
import { loadConfig } from "../src/config.js";
import { clearLock, writeLock } from "../src/control.js";
import { cancelFinding, parseCancelArgs } from "../src/cancel.js";
import { parseRetryArgs, renderRetryResult, requeueForRetry } from "../src/retry.js";
import { readJson, readJsonLines } from "../src/store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "test/fixtures/findings.json");
const THREE = readJson(FIXTURE).slice(0, 3);
const [A, B, C] = THREE.map((f) => f.key);
const NOW = new Date("2026-12-20T00:00:00.000Z");

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), "swirl-retry-cli-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const runsDir = join(base, "runs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  const findingsFile = join(base, "findings.json");
  writeFileSync(findingsFile, JSON.stringify(THREE));
  const ledgerFile = join(stateDir, "ledger.json");
  const baseConfig = loadConfig();
  const config = loadConfig({
    mode: "stub",
    stateDir,
    runsDir,
    ledgerFile,
    findingsFile,
    effectsFile: join(stateDir, "effects.jsonl"),
    dutyHours: 0,
    stubStepMs: 5,
    maxHours: 10,
    sonar: { ...baseConfig.sonar, token: "test-secret-token-123456" }
  });
  return { base, stateDir, runsDir, findingsFile, ledgerFile, config };
}

function runNode(dirs, args, extraEnv = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      SWIRL_MODE: "stub",
      SWIRL_FINDINGS_FILE: dirs.findingsFile,
      SWIRL_STUB_STEP_MS: "5",
      SWIRL_STATE_DIR: dirs.stateDir,
      SWIRL_RUNS_DIR: dirs.runsDir,
      SWIRL_DUTY_HOURS: "0",
      ...extraEnv
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit({ code, stdout, stderr })));
}

test("parseRetryArgs reads keys, selectors and overrides, and rejects bad input", () => {
  const empty = { attempts: null, maxLines: null, budget: null, note: "", strategy: "", failed: false, skipped: false, reverted: false };
  assert.deepEqual(parseRetryArgs(["k1"]), { ...empty, keys: ["k1"] });
  assert.deepEqual(parseRetryArgs(["--attempts", "5", "k1", "--max-lines", "800", "--budget", "4.5", "--note", "flaky run"]), {
    ...empty,
    keys: ["k1"],
    attempts: 5,
    maxLines: 800,
    budget: 4.5,
    note: "flaky run"
  });
  const batch = parseRetryArgs(["--failed", "--reverted", "--strategy", "log-and-continue", "--key", "a,b", "c"]);
  assert.deepEqual(batch.keys, ["a", "b", "c"]);
  assert.equal(batch.failed, true);
  assert.equal(batch.reverted, true);
  assert.equal(batch.skipped, false);
  assert.equal(batch.strategy, "log-and-continue");
  assert.deepEqual(parseRetryArgs(["k1", "k2", "k1"]).keys, ["k1", "k2"], "duplicate keys are dropped");
  assert.throws(() => parseRetryArgs([]), /usage/);
  assert.throws(() => parseRetryArgs(["k1", "--attempts", "0"]), /positive number/);
  assert.throws(() => parseRetryArgs(["k1", "--attempts"]), /needs a value/);
  assert.throws(() => parseRetryArgs(["k1", "--bogus"]), /unknown flag/);
  assert.throws(() => parseRetryArgs(["--strategy", "Bad Slug", "k1"]), /lowercase slug/);
});

test("requeueForRetry resets one terminal entry, keeps its history, logs the requeue and reopens the shift", (t) => {
  const { stateDir, runsDir, ledgerFile, config } = setup(t);
  const ledger = {
    shiftId: "shift-2026-12-19T00-00-00-000Z-aaaaaaaa",
    finishedAt: "2026-12-19T02:00:00.000Z",
    stoppedReason: "old stop",
    deadline: "2026-12-19T10:00:00.000Z",
    dutyUntil: "2026-12-19T02:00:00.000Z",
    costUsd: 9,
    queue: THREE.map((f) => ({ key: f.key, file: f.file, line: f.line })),
    findings: {
      [A]: { status: "pr_opened", attempts: 1, costUsd: 1, pr: { url: "https://github.com/acme/fork/pull/1" } },
      [B]: {
        status: "reverted",
        attempts: 3,
        costUsd: 2.5,
        reason: "rejected 3 times; last: too big",
        rejections: [{ attempt: 1, stage: "sonar", reason: "gate ERROR" }],
        lastRejection: { attempt: 3, stage: "guard", reason: "too big" },
        feedback: "make it smaller",
        evidence: { diff: "diff" },
        tests: { suite: [] },
        sonar: { passed: false },
        pinsCommit: "abc",
        refactorCommits: { "2": "def" },
        pinnerSessionId: "p1",
        surgeonSessionId: "s1",
        lastCommit: "def",
        strategy: "refactored",
        summary: "tried",
        finishedAt: "2026-12-19T01:00:00.000Z"
      },
      [C]: { status: "failed", attempts: 1, costUsd: 0.5, reason: "error" }
    }
  };
  writeFileSync(ledgerFile, JSON.stringify(ledger));
  const staleReport = join(runsDir, `${ledger.shiftId}.report.html`);
  writeFileSync(staleReport, `<footer><p class="audit-seal" id="audit-seal"><span class="seal-badge seal-ok">✓ Audited</span> · <span>PASS — 5 passed</span></p></footer>`);
  writeFileSync(join(runsDir, `${ledger.shiftId}.audit.json`), JSON.stringify({ ok: true }));

  const result = requeueForRetry(config, B, { note: "try wider cap" }, { now: NOW });
  assert.equal(result.position, 2);
  assert.equal(result.reopenedShift, true);
  assert.equal(result.previous.status, "reverted");
  assert.equal(result.previous.attempts, 3);
  assert.equal(result.previous.costUsd, 2.5);
  assert.equal(result.previous.note, "try wider cap");

  const after = readJson(ledgerFile);
  assert.equal(after.finishedAt, null);
  assert.equal(after.stoppedReason, undefined);
  assert.equal(after.costUsd, 9, "the shift's cumulative spend is kept");
  assert.equal(after.deadline, new Date(NOW.getTime() + 10 * 3_600_000).toISOString());
  assert.equal(after.dutyUntil, NOW.toISOString());
  assert.equal(after.findings[A].status, "pr_opened");
  assert.equal(after.findings[C].status, "failed");
  const b = after.findings[B];
  assert.equal(b.status, "ranked");
  assert.equal(b.attempts, 1);
  assert.equal(b.costUsd, 0);
  assert.equal(b.retryCount, 1);
  assert.equal(b.requeuedAt, NOW.toISOString());
  assert.equal(b.retryHistory.length, 1);
  assert.equal(b.retryHistory[0].status, "reverted");
  assert.equal(b.retryHistory[0].attempts, 3);
  assert.equal(b.retryHistory[0].rejections.length, 1);
  assert.equal(b.retryHistory[0].note, "try wider cap");
  for (const field of ["reason", "rejections", "lastRejection", "feedback", "evidence", "tests", "sonar", "pinsCommit", "refactorCommits", "pinnerSessionId", "surgeonSessionId", "lastCommit", "strategy", "summary", "finishedAt"]) {
    assert.equal(Object.hasOwn(b, field), false, `${field} should be cleared for the fresh retry`);
  }

  const events = readJsonLines(join(runsDir, `${after.shiftId}.jsonl`));
  const requeued = events.find((event) => event.event === "finding.requeued");
  assert.equal(requeued.agent, "operator");
  assert.equal(requeued.key, B);
  assert.equal(requeued.from, "reverted");
  assert.equal(requeued.note, "try wider cap");
  assert.equal(requeued.position, 2);

  assert.equal(existsSync(join(runsDir, `${ledger.shiftId}.audit.json`)), false, "requeue drops the stale attestation");
  const unsealed = readFileSync(staleReport, "utf8");
  assert.ok(!unsealed.includes("seal-badge seal-ok"), "requeue removes the old verified seal from the report");
  assert.ok(unsealed.includes("Audit: not run yet"));

  assert.throws(() => requeueForRetry(config, A), /already has a draft PR/);
  assert.throws(() => requeueForRetry(config, "missing"), /unknown key/);
  writeLock(stateDir, { shiftId: "live" });
  assert.throws(() => requeueForRetry(config, C), /already running/);
  clearLock(stateDir);
});

test("CLI retries a failed/reverted finding in place with overrides, resumes the shift and rewrites the report", { timeout: 60_000 }, async (t) => {
  const dirs = setup(t);
  const first = await runNode(dirs, ["src/shift.js"], { SWIRL_STUB_REJECT: `${B}:9`, SWIRL_MAX_ATTEMPTS: "1" });
  assert.equal(first.code, 0, first.stderr + first.stdout);
  const before = readJson(dirs.ledgerFile);
  assert.ok(["failed", "reverted"].includes(before.findings[B].status));
  assert.equal(before.findings[A].status, "pr_opened");
  assert.equal(before.findings[C].status, "pr_opened");
  const priorStatus = before.findings[B].status;
  assert.ok(before.finishedAt);

  const cpDir = join(dirs.stateDir, "shifts", before.shiftId, "checkpoints");
  const journalDir = join(dirs.stateDir, "shifts", before.shiftId, "journal");
  mkdirSync(cpDir, { recursive: true });
  mkdirSync(journalDir, { recursive: true });
  writeFileSync(join(cpDir, `${B}.a1.json`), "{\"stale\":true}");
  writeFileSync(join(journalDir, `${B}.a1.json`), "{\"stale\":true}");
  writeFileSync(join(cpDir, `${A}.a1.json`), "{\"stale\":true}");
  const staleAudit = join(dirs.runsDir, `${before.shiftId}.audit.json`);
  writeFileSync(staleAudit, JSON.stringify({ ok: true, shiftId: before.shiftId }));
  const retry = await runNode(dirs, ["scripts/retry.js", B, "--attempts", "2", "--max-lines", "123", "--budget", "1.5", "--note", "second try"]);
  assert.equal(retry.code, 0, retry.stderr + retry.stdout);
  assert.match(retry.stdout, /Was: (failed|reverted) · 1 attempt/);
  assert.match(retry.stdout, new RegExp(`Now: pr_opened · 1 attempt · \\$0\\.00`));
  assert.match(retry.stdout, /Caps for the retry: 2 attempts · 123 changed source lines · \$1\.5 per (finding|target)/);

  const after = readJson(dirs.ledgerFile);
  assert.equal(after.findings[B].status, "pr_opened");
  assert.equal(after.findings[B].attempts, 1);
  assert.equal(after.findings[B].retryCount, 1);
  assert.equal(after.findings[B].retryHistory.length, 1);
  assert.equal(after.findings[B].retryHistory[0].status, priorStatus);
  assert.ok(after.finishedAt, "the shift is finished again after the retry");
  assert.equal(after.restarts, 1);
  assert.equal(after.findings[A].status, "pr_opened");
  assert.equal(after.findings[C].status, "pr_opened");

  const log = readJsonLines(join(dirs.runsDir, `${after.shiftId}.jsonl`));
  assert.ok(log.some((event) => event.event === "finding.requeued" && event.key === B && event.note === "second try"));
  const resumedEvent = log.find((event) => event.event === "shift.resumed");
  assert.ok(resumedEvent);
  assert.match(resumedEvent.message, /Resumed at (finding|target) 2\/3 \(/, "resume message uses the finding's real queue position");
  assert.ok(log.some((event) => event.event === "finding.done" && event.key === B));
  const html = readFileSync(join(dirs.runsDir, `${after.shiftId}.report.html`), "utf8");
  assert.ok(html.includes("Audit: not run yet"), "the rewritten report starts unsealed");
  assert.equal(existsSync(staleAudit), false, "the old audit attestation is invalidated by rewriting the report");
  const audit = await runAudit(dirs.config, { offline: true });
  const crypto = await import("node:crypto");
  const finalSha = crypto.createHash("sha256").update(readFileSync(join(dirs.runsDir, `${after.shiftId}.jsonl`))).digest("hex");
  assert.ok(html.includes(`Run log SHA-256: <code>${finalSha}</code>`), "the HTML fingerprint includes the trailing report.written event");
  assert.equal(audit.ok, true, `the retried shift still passes the offline audit (log/ledger/report agree): ${JSON.stringify(audit.checks.filter((c) => c.status === "fail"))}`);
  assert.equal(audit.checks.find((check) => check.id === "ledger").status, "ok");
  assert.equal(audit.checks.find((check) => check.id === "report").status, "ok");
  const isStale = (file) => existsSync(file) && readFileSync(file, "utf8").includes('"stale":true');
  assert.equal(isStale(join(cpDir, `${B}.a1.json`)), false, "the retried key's stale checkpoint is cleared before the new run");
  assert.equal(isStale(join(journalDir, `${B}.a1.json`)), false, "the retried key's stale journal is cleared before the new run");
  assert.equal(isStale(join(cpDir, `${A}.a1.json`)), true, "other keys' checkpoints are untouched");
  assert.ok(!log.some((event) => event.event === "finding.error"), "the retry must not replay an old checkpoint");
});

test("renderRetryResult shows the previous outcome, new outcome, caps and PR link", () => {
  const text = renderRetryResult({
    key: "k1",
    project: "Swirl",
    unit: "finding",
    previous: { status: "failed", attempts: 3, costUsd: 2.1, reason: "rejected 3 times" },
    status: "pr_opened",
    attempts: 1,
    costUsd: 0.42,
    strategy: "log-and-rethrow",
    prUrl: "https://github.com/acme/fork/pull/9",
    reason: "",
    overrides: { attempts: 2, maxLines: 800, budget: 4 }
  });
  assert.match(text, /^Swirl retry · k1/);
  assert.match(text, /Was: failed · 3 attempts · \$2\.10 — rejected 3 times/);
  assert.match(text, /Now: pr_opened · 1 attempt · \$0\.42 · strategy log-and-rethrow/);
  assert.match(text, /Caps for the retry: 2 attempts · 800 changed source lines · \$4 per finding/);
  assert.match(text, /PR: https:\/\/github\.com\/acme\/fork\/pull\/9/);
});

test("CLI retries every matching failed entry once with batch caps and a strategy override", { timeout: 60_000 }, async (t) => {
  const dirs = setup(t);
  const first = await runNode(dirs, ["src/shift.js"], { SWIRL_STUB_REJECT: `${B}:9,${C}:9`, SWIRL_MAX_ATTEMPTS: "1" });
  assert.equal(first.code, 0, first.stderr + first.stdout);
  const before = readJson(dirs.ledgerFile);
  assert.equal(before.findings[A].status, "pr_opened");
  assert.ok(["failed", "reverted"].includes(before.findings[B].status));
  assert.ok(["failed", "reverted"].includes(before.findings[C].status));
  const priorStatus = before.findings[B].status;

  const retry = await runNode(dirs, ["scripts/retry.js", "--failed", "--reverted", "--attempts", "2", "--max-lines", "77", "--strategy", "log-and-continue", "--note", "batch"]);
  assert.equal(retry.code, 0, retry.stderr + retry.stdout);
  assert.match(retry.stdout, new RegExp("retry · 2 (findings|targets)"));
  assert.match(retry.stdout, new RegExp(`${B}: ${priorStatus} → pr_opened`));
  assert.match(retry.stdout, new RegExp(`${C}: ${priorStatus} → pr_opened`));
  assert.match(retry.stdout, /strategy log-and-continue/);
  assert.match(retry.stdout, /Caps for the retry: 2 attempts · 77 changed source lines · \$[23] per (finding|target) · strategy log-and-continue/);

  const after = readJson(dirs.ledgerFile);
  for (const key of [B, C]) {
    assert.equal(after.findings[key].status, "pr_opened");
    assert.equal(after.findings[key].retryCount, 1);
    assert.equal(after.findings[key].retryHistory.length, 1);
    assert.equal(after.findings[key].retryHistory[0].status, priorStatus);
    assert.equal(after.findings[key].retryHistory[0].note, "batch");
    assert.equal(after.findings[key].strategy, "log-and-continue");
  }
  assert.equal(after.restarts, 1, "all requeued keys are resumed in one shift restart");
  const requeued = readJsonLines(join(dirs.runsDir, `${after.shiftId}.jsonl`)).filter((event) => event.event === "finding.requeued");
  assert.deepEqual(requeued.map((event) => event.key), [B, C]);
  assert.ok(requeued.every((event) => event.agent === "operator" && event.note === "batch"));

  const again = await runNode(dirs, ["scripts/retry.js", "--failed"]);
  assert.notEqual(again.code, 0);
  assert.match(again.stderr + again.stdout, /no matching entries to retry/);
});

test("cancel parks unfinished keys as operator-skipped without touching finished ones", { timeout: 30_000 }, async (t) => {
  const dirs = setup(t);
  const ledger = {
    shiftId: "shift-cancel-test",
    startedAt: NOW.toISOString(),
    mode: "stub",
    costUsd: 0,
    restarts: 0,
    queue: THREE.map((f) => ({ key: f.key, file: f.file, line: f.line })),
    findings: {
      [A]: { status: "pr_opened", attempts: 1, pr: { url: "https://github.com/acme/fork/pull/1" } },
      [B]: { status: "ranked" },
      [C]: { status: "fixing", attempts: 1, lastStep: "fix" }
    }
  };
  writeFileSync(dirs.ledgerFile, JSON.stringify(ledger));
  writeFileSync(join(dirs.runsDir, `${ledger.shiftId}.jsonl`), `${JSON.stringify({ ts: NOW.toISOString(), event: "shift.started", total: 3 })}\n`);
  writeFileSync(join(dirs.runsDir, `${ledger.shiftId}.audit.json`), JSON.stringify({ ok: true }));

  const result = await runNode(dirs, ["scripts/cancel.js", B, "--reason", "not needed tonight"]);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, new RegExp("cancel · 1 key"));
  assert.match(result.stdout, new RegExp(`${B}: was ranked → skipped — not needed tonight`));
  const after = readJson(dirs.ledgerFile);
  assert.equal(after.findings[B].status, "skipped");
  assert.equal(after.findings[B].cancelled, true);
  assert.equal(after.findings[B].reason, "not needed tonight");
  assert.equal(after.findings[C].status, "fixing", "other keys are untouched");
  assert.equal(existsSync(join(dirs.runsDir, `${ledger.shiftId}.audit.json`)), false, "old attestation is invalidated");
  const events = readJsonLines(join(dirs.runsDir, `${ledger.shiftId}.jsonl`));
  const skipEvent = events.find((event) => event.event === "finding.skipped");
  assert.equal(skipEvent.agent, "operator");
  assert.equal(skipEvent.key, B);
  assert.equal(skipEvent.cancelled, true);
  assert.equal(skipEvent.reason, "not needed tonight");

  const again = await runNode(dirs, ["scripts/cancel.js", B]);
  assert.notEqual(again.code, 0);
  assert.match(again.stderr + again.stdout, /already skipped/);
  const opened = await runNode(dirs, ["scripts/cancel.js", A]);
  assert.notEqual(opened.code, 0);
  assert.match(opened.stderr + opened.stdout, /already pr_opened/);
  assert.throws(() => cancelFinding(dirs.config, "missing"), /unknown key/);
  writeLock(dirs.stateDir, { shiftId: ledger.shiftId });
  assert.throws(() => cancelFinding(dirs.config, C), /already running/);
  clearLock(dirs.stateDir);

  assert.deepEqual(parseCancelArgs(["a,b", "a", "--reason", "x"]), { keys: ["a", "b"], reason: "x" });
  assert.throws(() => parseCancelArgs([]), /usage/);
  assert.throws(() => parseCancelArgs(["a", "--reason"]), /needs a value/);
  assert.throws(() => parseCancelArgs(["a", "--bogus"]), /unknown flag/);
});
