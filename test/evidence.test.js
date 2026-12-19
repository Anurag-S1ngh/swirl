import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEvidence, capDiff, parseLcov, stubEvidence } from "../src/evidence.js";
import { readJson } from "../src/store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("capDiff keeps short diffs and marks long ones truncated", () => {
  assert.deepEqual(capDiff("short", 10), { text: "short", truncated: false });
  const cut = capDiff("0123456789abc", 10);
  assert.equal(cut.text, "0123456789");
  assert.equal(cut.truncated, true);
  assert.deepEqual(capDiff(null), { text: "", truncated: false });
});

test("parseLcov sums LF/LH records and returns null when empty", () => {
  assert.deepEqual(parseLcov("SF:a.js\nLF:4\nLH:3\nSF:b.js\nLF:6\nLH:6\nend_of_record\n"), { linesPct: 90, linesHit: 9, linesFound: 10 });
  assert.equal(parseLcov(""), null);
  assert.equal(parseLcov("SF:a.js\nLF:0\nLH:0\n"), null);
  assert.equal(parseLcov(undefined), null);
});

test("buildEvidence packages diff, stat, files and coverage", () => {
  const evidence = buildEvidence({
    diff: "diff --git a/a.js b/a.js\n+ok\n",
    diffStat: " 1 file changed, 1 insertion(+) \n",
    filesChanged: ["a.js", 7, null, "test/a.test.js"],
    lcovText: "LF:8\nLH:6\n",
    extra: { pinCases: 4 }
  });
  assert.equal(evidence.diff.truncated, undefined);
  assert.equal(evidence.diffTruncated, false);
  assert.equal(evidence.diffStat, "1 file changed, 1 insertion(+)");
  assert.deepEqual(evidence.filesChanged, ["a.js", "test/a.test.js"]);
  assert.deepEqual(evidence.coverage, { linesPct: 75, linesHit: 6, linesFound: 8 });
  assert.equal(evidence.pinCases, 4);
  assert.ok(Number.isFinite(Date.parse(evidence.capturedAt)));
});

test("stub evidence is deterministic, marked stub and has coverage", () => {
  const finding = { key: "k1", file: "lib/a.js", line: 12 };
  const first = stubEvidence(finding, "old", ["new1", "new2"]);
  const second = stubEvidence(finding, "old", ["new1", "new2"]);
  assert.equal(first.stub, true);
  assert.equal(first.diff, second.diff);
  assert.match(first.diff, /^diff --git a\/lib\/a\.js b\/lib\/a\.js\n/);
  assert.match(first.diff, /@@ -12,1 \+12,2 @@/);
  assert.equal(first.coverage.linesPct, 90);
});

test("a stub shift records evidence in the ledger and renders it in the report proof", { timeout: 30_000 }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "swirl-evidence-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const runsDir = join(base, "runs");
  const child = spawn(process.execPath, ["src/shift.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      SWIRL_MODE: "stub",
      SWIRL_FINDINGS_FILE: "test/fixtures/findings.json",
      SWIRL_STUB_STEP_MS: "5",
      SWIRL_STATE_DIR: stateDir,
      SWIRL_RUNS_DIR: runsDir,
      SWIRL_DUTY_HOURS: "0"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolveCode) => child.once("exit", resolveCode));
  assert.equal(code, 0, output);

  const ledger = readJson(join(stateDir, "ledger.json"));
  const first = ledger.queue[0];
  const entry = ledger.findings[first.key];
  assert.equal(entry.status, "pr_opened");
  assert.equal(entry.evidence.stub, true);
  assert.match(entry.evidence.diff, /^diff --git a\//);
  assert.deepEqual(entry.evidence.coverage, { linesPct: 90, linesHit: 9, linesFound: 10 });
  assert.ok(entry.evidence.filesChanged.includes(first.file));

  const htmlFile = join(runsDir, `${ledger.shiftId}.report.html`);
  assert.equal(existsSync(htmlFile), true, "report html written");
  const html = readFileSync(htmlFile, "utf8");
  assert.ok(html.includes('class="proof-diff"'));
  assert.ok(html.includes("diff-add"));
  assert.ok(html.includes("coverage 90% of lines (9/10)"));
  const finalSha = createHash("sha256").update(readFileSync(join(runsDir, `${ledger.shiftId}.jsonl`))).digest("hex");
  assert.ok(html.includes(`Run log SHA-256: <code>${finalSha}</code>`), "the report fingerprint matches the final log (including report.written)");
});
