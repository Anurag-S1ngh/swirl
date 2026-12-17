import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDiff, parseDiff } from "../src/guard.js";
import { compareWithBaseline, countIssues } from "../src/live/sonar-scan.js";
import { isRateLimited, parseResult } from "../src/live/tirion.js";

const SRC = "server/model/monitor.js";
const TEST = "test/backend-test/swirl/K1.test.js";

function diff(file, added = [], removed = []) {
  return [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1,1 +1,1 @@", ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join("\n");
}

const good = [diff(SRC, ["} catch (e) {", '    log.warn("monitor", e.message);'], ["} catch (e) {}"]), diff(TEST, ['test("surfaces", () => { assert.ok(true); });'])].join("\n");

test("guard: a small fix plus its own test passes", () => {
  const result = checkDiff({ allowed: [SRC, TEST], testFiles: [TEST], changed: [SRC, TEST], diff: good });
  assert.deepEqual(result, { ok: true, violations: [] });
});

test("guard: rejects files outside the contract and deny-listed paths", () => {
  const result = checkDiff({ allowed: [SRC, TEST], testFiles: [TEST], changed: [SRC, TEST, "server/other.js", "package-lock.json", ".github/workflows/ci.yml"], diff: good });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.includes("outside the contract: server/other.js")));
  assert.ok(result.violations.some((v) => v.includes("deny-listed path: package-lock.json")));
  assert.ok(result.violations.some((v) => v.includes("deny-listed path: .github/workflows/ci.yml")));
});

test("guard: rejects suppressions instead of handling", () => {
  const d = diff(SRC, ["} catch (e) {} // NOSONAR"], ["} catch (e) {}"]);
  const result = checkDiff({ allowed: [SRC], changed: [SRC], diff: d });
  assert.ok(result.violations.some((v) => v.startsWith("adds a suppression comment")));
});

test("guard: rejects a comment-only 'fix'", () => {
  const d = diff(SRC, ["} catch (e) {", "    // ignored on purpose", "}"], ["} catch (e) {}"]);
  const result = checkDiff({ allowed: [SRC], changed: [SRC], diff: d });
  assert.ok(result.violations.some((v) => v.includes("comments only")));
});

test("guard: rejects skipped/focused tests and deleted assertions", () => {
  const d = [diff(SRC, ["log.warn(e);"]), diff(TEST, ['test.skip("x", () => {});']), diff("test/backend-test/test-monitor.js", [], ["    assert.equal(a, b);"])].join("\n");
  const result = checkDiff({ allowed: [SRC, TEST, "test/backend-test/test-monitor.js"], testFiles: [TEST], changed: [SRC, TEST, "test/backend-test/test-monitor.js"], diff: d });
  assert.ok(result.violations.some((v) => v.startsWith("skips or focuses a test")));
  assert.ok(result.violations.some((v) => v.startsWith("deletes an assertion")));
});

test("guard: caps the size of the source change", () => {
  const big = diff(SRC, Array.from({ length: 50 }, (_, i) => `const x${i} = ${i};`));
  const result = checkDiff({ allowed: [SRC], changed: [SRC], diff: big, maxSourceLines: 40 });
  assert.ok(result.violations.some((v) => v.includes("50 lines; the cap is 40")));
});

test("guard: parseDiff splits added and removed lines per file", () => {
  const parsed = parseDiff(good);
  assert.deepEqual(Object.keys(parsed), [SRC, TEST]);
  assert.equal(parsed[SRC].added.length, 2);
  assert.equal(parsed[SRC].removed.length, 1);
});

const issue = (rule, file, message, line) => ({ rule, component: `proj:${file}`, message, line });
const finding = { rule: "javascript:S2486", file: SRC, message: "Handle this exception" };

test("sonar: finding gone and nothing new, despite line shifts", () => {
  const baseline = countIssues([issue(finding.rule, SRC, finding.message, 10), issue(finding.rule, SRC, finding.message, 50), issue("javascript:S1874", "server/a.js", "deprecated", 3)]);
  const branch = [issue(finding.rule, SRC, finding.message, 53), issue("javascript:S1874", "server/a.js", "deprecated", 4)];
  const result = compareWithBaseline(baseline, branch, finding);
  assert.equal(result.findingGone, true);
  assert.equal(result.targetBefore, 2);
  assert.equal(result.targetAfter, 1);
  assert.deepEqual(result.newIssues, []);
});

test("sonar: a new issue in the fix or its test is reported with its lines", () => {
  const baseline = countIssues([issue(finding.rule, SRC, finding.message, 10)]);
  const branch = [issue("javascript:S1481", TEST, "Remove the unused local variable", 7)];
  const result = compareWithBaseline(baseline, branch, finding);
  assert.equal(result.findingGone, true);
  assert.deepEqual(result.newIssues, [{ rule: "javascript:S1481", file: TEST, message: "Remove the unused local variable", extra: 1, lines: [7] }]);
});

test("sonar: finding still there is not gone", () => {
  const baseline = countIssues([issue(finding.rule, SRC, finding.message, 10)]);
  const result = compareWithBaseline(baseline, [issue(finding.rule, SRC, finding.message, 12)], finding);
  assert.equal(result.findingGone, false);
});

test("tirion: result line parsing and rate-limit detection", () => {
  assert.deepEqual(parseResult('done.\nSWIRL_RESULT: {"strategy": "await", "testsPassed": true}'), { strategy: "await", testsPassed: true });
  assert.equal(parseResult("no marker"), null);
  assert.equal(isRateLimited({ outcome: "failed", text: "", errors: ['{"message":"429 Too Many Requests"}'], stderrTail: "" }), true);
  assert.equal(isRateLimited({ outcome: "completed", text: "ok", errors: [], stderrTail: "rate limit mentioned in passing" }), false);
  assert.equal(isRateLimited({ outcome: "failed", text: "", errors: ["syntax error"], stderrTail: "" }), false);
});
