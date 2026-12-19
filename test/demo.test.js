import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, readJsonLines } from "../src/store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "test/fixtures/findings.json");
const TOTAL = readJson(FIXTURE).length;
const THREE = readJson(FIXTURE).slice(0, 3);
const ENV = { MODE: "SWIRL_MODE", FINDINGS: "SWIRL_FINDINGS_FILE", STUB: "SWIRL_STUB_STEP_MS", STATE: "SWIRL_STATE_DIR", RUNS: "SWIRL_RUNS_DIR", DUTY: "SWIRL_DUTY_HOURS", WEBHOOK: "SWIRL_WEBHOOK_URL" };

function makeDirs(t) {
  const base = mkdtempSync(join(tmpdir(), "swirl-demo-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const runsDir = join(base, "runs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  const findingsFile = join(base, "findings.json");
  writeFileSync(findingsFile, JSON.stringify(THREE));
  return { base, stateDir, runsDir, findingsFile };
}

function runNode(args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, [ENV.WEBHOOK]: "", ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit({ code, stdout, stderr })));
}

function shiftEnv(dirs, extra = {}) {
  return {
    [ENV.MODE]: "stub",
    [ENV.FINDINGS]: dirs.findingsFile,
    [ENV.STUB]: "5",
    [ENV.STATE]: dirs.stateDir,
    [ENV.RUNS]: dirs.runsDir,
    [ENV.DUTY]: "0",
    ...extra
  };
}

test("report CLI regenerates the current report from log + ledger and drops the old seal", { timeout: 60_000 }, async (t) => {
  const dirs = makeDirs(t);
  const env = shiftEnv(dirs);
  const shift = await runNode(["src/shift.js"], env);
  assert.equal(shift.code, 0, shift.stderr + shift.stdout);
  const ledger = readJson(join(dirs.stateDir, "ledger.json"));
  const htmlFile = join(dirs.runsDir, `${ledger.shiftId}.report.html`);
  const mdFile = join(dirs.runsDir, `${ledger.shiftId}.report.md`);
  const logFile = join(dirs.runsDir, `${ledger.shiftId}.jsonl`);
  const logShaBefore = createHash("sha256").update(readFileSync(logFile)).digest("hex");
  const audit = await runNode(["scripts/audit.js", "--offline", "--write"], env);
  assert.equal(audit.code, 0, audit.stderr + audit.stdout);
  assert.ok(readFileSync(htmlFile, "utf8").includes("✓ Audited"));
  const auditFile = join(dirs.runsDir, `${ledger.shiftId}.audit.json`);
  assert.equal(existsSync(auditFile), true);

  writeFileSync(htmlFile, "<html>corrupt</html>");
  writeFileSync(mdFile, "corrupt");
  const regenerated = await runNode(["scripts/report.js", "--json"], env);
  assert.equal(regenerated.code, 0, regenerated.stderr + regenerated.stdout);
  const result = JSON.parse(regenerated.stdout);
  assert.equal(result.shiftId, ledger.shiftId);
  assert.equal(result.htmlFile, htmlFile);
  assert.equal(result.markdownFile, mdFile);
  assert.equal(existsSync(auditFile), false, "regenerating the report removes the old attestation");
  assert.equal(createHash("sha256").update(readFileSync(logFile)).digest("hex"), logShaBefore, "report regeneration does not change the run log");
  const html = readFileSync(htmlFile, "utf8");
  assert.ok(!html.includes("corrupt"));
  assert.ok(html.includes("Run log SHA-256"));
  assert.ok(html.includes(logShaBefore), "the restored report carries the exact final log fingerprint");
  assert.ok(html.includes("Audit: not run yet"));
  assert.ok(!html.includes("seal-badge seal-ok"));
  const md = readFileSync(mdFile, "utf8");
  assert.ok(md.includes("https://github.com/example/pull/stub-"));
  assert.ok(md.startsWith("#"));

  const text = await runNode(["scripts/report.js"], env);
  assert.equal(text.code, 0, text.stderr + text.stdout);
  assert.match(text.stdout, /report regenerated · shift-/);
  assert.match(text.stdout, /HTML:/);
  assert.match(text.stdout, /audit -- --write/);

  const emptyState = join(dirs.base, "empty-state");
  const noLedger = await runNode(["scripts/report.js"], shiftEnv(dirs, { [ENV.STATE]: emptyState }));
  assert.notEqual(noLedger.code, 0);
  assert.match(noLedger.stderr + noLedger.stdout, /no shift ledger in state/);
  mkdirSync(emptyState, { recursive: true });
  writeFileSync(join(emptyState, "ledger.json"), JSON.stringify({ shiftId: "shift-missing-log", queue: [], findings: {} }));
  const noLog = await runNode(["scripts/report.js"], shiftEnv(dirs, { [ENV.STATE]: emptyState }));
  assert.notEqual(noLog.code, 0);
  assert.match(noLog.stderr + noLog.stdout, /run log shift-missing-log\.jsonl is missing/);
  const badFlag = await runNode(["scripts/report.js", "--bogus"], env);
  assert.notEqual(badFlag.code, 0);
  assert.match(badFlag.stderr + badFlag.stdout, /unknown flag --bogus/);
});

test("demo runs an isolated stub shift, writes a sealed report and history without network", { timeout: 60_000 }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "swirl-demo-cli-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const out = join(base, "night");
  const res = await runNode(["scripts/demo.js", "--out", out, "--json"]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const result = JSON.parse(res.stdout);
  assert.equal(result.mode, "demo");
  assert.equal(result.crashed, false);
  assert.equal(result.counts.pr_opened, TOTAL);
  assert.equal(result.restarts, 0);
  assert.equal(result.auditOk, true);
  assert.equal(existsSync(result.reportHtml), true);
  assert.equal(existsSync(result.reportMd), true);
  assert.equal(existsSync(result.logFile), true);
  assert.equal(existsSync(result.auditFile), true);
  const html = readFileSync(result.reportHtml, "utf8");
  assert.ok(html.includes("Run log SHA-256"));
  assert.ok(html.includes("✓ Audited"));
  assert.ok(html.includes("PASS"));
  const audit = JSON.parse(readFileSync(result.auditFile, "utf8"));
  assert.equal(audit.ok, true);
  assert.equal(audit.checks.find((check) => check.id === "evidence").status, "ok");
  const index = readFileSync(result.indexHtml, "utf8");
  assert.ok(index.includes(result.shiftId));
  assert.ok(index.includes("audited"));
  const log = readJsonLines(result.logFile);
  assert.equal(log.filter((event) => event.event === "finding.done").length, TOTAL);
  assert.equal(log.some((event) => event.event === "shift.finished"), true);

  const textOut = join(base, "text");
  const text = await runNode(["scripts/demo.js", "--out", textOut]);
  assert.equal(text.code, 0, text.stderr + text.stdout);
  assert.match(text.stdout, /demo\nShift shift-/);
  assert.match(text.stdout, new RegExp(`${TOTAL} pr_opened`));
  assert.match(text.stdout, /Audit: PASS ✓/);
  assert.match(text.stdout, /Report: .*\.report\.html/);
  assert.match(text.stdout, /History: .*index\.html/);
});

test("demo:crash kills the shift mid-step, resumes from checkpoints and audits clean", { timeout: 90_000 }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "swirl-demo-crash-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const out = join(base, "crash");
  const res = await runNode(["scripts/demo.js", "--crash", "--out", out, "--json"]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const result = JSON.parse(res.stdout);
  assert.equal(result.mode, "demo:crash");
  assert.equal(result.crashed, true);
  assert.equal(result.killed.signal, "SIGKILL");
  assert.ok(Number.isInteger(result.killed.pid));
  assert.ok(result.killed.checkpoints >= 1, "killed after at least one checkpoint reached disk");
  assert.equal(result.killed.unfinished, true, "the shift was killed before it could finish");
  assert.ok(result.resumed, "the restarted shift logged shift.resumed");
  assert.equal(result.resumed.event, "shift.resumed");
  assert.match(result.resumed.message, /Resumed at (finding|target) \d+\/\d+/);
  assert.equal(result.restarts, 1);
  assert.equal(result.counts.pr_opened, TOTAL);
  assert.equal(result.auditOk, true);
  const log = readJsonLines(result.logFile);
  assert.equal(log.filter((event) => event.event === "shift.resumed").length, 1);
  assert.equal(log.some((event) => event.event === "shift.finished"), true);
  const audit = JSON.parse(readFileSync(result.auditFile, "utf8"));
  assert.equal(audit.ok, true);
  assert.equal(audit.checks.find((check) => check.id === "report").status, "ok");
});

test("demo CLI rejects bad arguments cleanly", { timeout: 30_000 }, async () => {
  const bad = await runNode(["scripts/demo.js", "--bogus"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr + bad.stdout, /unknown argument --bogus/);
  const noOut = await runNode(["scripts/demo.js", "--out"]);
  assert.notEqual(noOut.code, 0);
  assert.match(noOut.stderr + noOut.stdout, /--out needs a directory/);
});
