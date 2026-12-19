import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROJECT } from "../src/agents/scribe.js";
import { buildReviewPacket, collectReviewPackets, renderPacketBundle, renderReviewPacket } from "../src/packet.js";
import { readJson } from "../src/store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "test/fixtures/findings.json");
const THREE = readJson(FIXTURE).slice(0, 3);
const [A, B, C] = THREE.map((finding) => finding.key);
const IS_TARGET = PROJECT.unit === "target";

function proofEntry(finding, url, index) {
  return {
    status: "pr_opened",
    attempts: 1,
    strategy: IS_TARGET ? "refactored" : "log-and-rethrow",
    summary: `made ${finding.file} safe`,
    costUsd: 0.12 + index,
    pr: { url, number: 12 + index },
    tests: IS_TARGET
      ? {
          suite: [{ passed: true, tests: 42 }, { passed: true, tests: 42 }, { passed: true, tests: 42 }],
          pinCases: 12,
          static: [{ name: "eslint", passed: true }, { name: "prettier", passed: true }, { name: "tsc", passed: true }]
        }
      : {
          own: [{ passed: true, tests: 1 }, { passed: true, tests: 1 }, { passed: true, tests: 1 }],
          related: [{ file: "test/backend-test/test-util.js", passed: true }]
        },
    sonar: { findingGone: true, targetBefore: 1, targetAfter: 0, newIssues: [], gate: "OK", dashboard: "https://sonarcloud.io/project/issues?id=demo" },
    evidence: {
      diff: `diff --git a/${finding.file} b/${finding.file}\n--- a/${finding.file}\n+++ b/${finding.file}\n@@ -${finding.line},1 +${finding.line},2 @@\n-old\n+new line\n+test line\n`,
      diffStat: "1 file changed, 2 insertions(+), 1 deletion(-)",
      filesChanged: [finding.file],
      coverage: { linesPct: 90, linesHit: 9, linesFound: 10 }
    }
  };
}

function fixtureLedger() {
  return {
    shiftId: "shift-packet-test",
    queue: THREE.map((finding) => ({ ...finding })),
    findings: {
      [A]: proofEntry(THREE[0], "https://github.com/acme/fork/pull/12", 0),
      [B]: proofEntry(THREE[1], "https://github.com/acme/fork/pull/13", 1),
      [C]: { status: "failed", attempts: 1, reason: "stub rejection" }
    }
  };
}

test("review packet renders finding, proof, diff and a reviewer checklist", () => {
  const ledger = fixtureLedger();
  const packet = buildReviewPacket(PROJECT, ledger, A, { branchPrefix: IS_TARGET ? "nit" : "swirl" });
  assert.equal(packet.key, A);
  assert.equal(packet.prUrl, "https://github.com/acme/fork/pull/12");
  assert.equal(packet.branch, `${IS_TARGET ? "nit" : "swirl"}/${A}`);
  assert.equal(packet.proofFile, IS_TARGET ? `test/nit/${A}.pin.test.js` : `test/backend-test/swirl/${A}.test.js`);
  const md = renderReviewPacket(packet);
  assert.match(md, /^# Review packet — `/);
  assert.ok(md.includes(`[#12](https://github.com/acme/fork/pull/12)`));
  assert.ok(md.includes("branch `" + packet.branch + "`"));
  assert.ok(md.includes(packet.proofFile));
  assert.ok(md.includes("3/3 green runs"));
  if (IS_TARGET) assert.ok(md.includes("Full suite incl. pins"));
  assert.match(md, /SonarQube:\*\* finding gone .*quality gate \*\*OK\*\*/);
  assert.match(md, /Coverage of changed lines:\*\* 90% \(9\/10 lines\)/);
  assert.match(md, /```diff\n/);
  assert.match(md, /## Reviewer checklist/);
  assert.match(md, /Re-run the proof locally:/);
  assert.ok(md.includes(IS_TARGET ? "behaviour contract" : "Confirm the new behaviour matches what callers expect"));

  const packets = collectReviewPackets(PROJECT, ledger, { branchPrefix: "x" });
  assert.deepEqual(packets.map((item) => item.key), [A, B]);
  const bundle = renderPacketBundle(PROJECT, ledger, packets, { now: new Date("2026-12-20T00:00:00.000Z") });
  assert.ok(bundle.includes(`# ${PROJECT.name} review packets — shift-packet-test`));
  assert.ok(bundle.includes(`<a id="packet-${A}"></a>`));
  assert.ok(bundle.includes(`<a id="packet-${B}"></a>`));
  assert.equal(bundle.includes(`<a id="packet-${C}"></a>`), false);

  assert.throws(() => buildReviewPacket(PROJECT, ledger, C), /review packets exist for pr_opened entries/);
  assert.throws(() => buildReviewPacket(PROJECT, ledger, "missing"), /unknown key missing/);
});

test("review packet handles a legacy ledger without captured evidence", () => {
  const legacy = {
    shiftId: "shift-legacy",
    queue: [{ ...THREE[0] }],
    findings: { [A]: { status: "pr_opened", pr: { url: "https://github.com/acme/fork/pull/9" }, strategy: "log-and-continue", summary: "logged" } }
  };
  const md = renderReviewPacket(buildReviewPacket(PROJECT, legacy, A));
  assert.match(md, /No captured diff in this ledger\. Review the full diff on GitHub: https:\/\/github\.com\/acme\/fork\/pull\/9/);
  assert.match(md, /SonarQube:\*\* verdict not recorded in this ledger/);
  assert.match(md, /Captured evidence:\*\* not recorded in this ledger/);
  assert.ok(md.includes("[#9](https://github.com/acme/fork/pull/9)"));
});

function setupDir(t) {
  const base = mkdtempSync(join(tmpdir(), "swirl-packets-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const runsDir = join(base, "runs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(stateDir, "ledger.json"), JSON.stringify(fixtureLedger()));
  return { base, stateDir, runsDir };
}

function runPacket(dirs, args) {
  const child = spawn(process.execPath, ["scripts/packet.js", ...args], {
    cwd: ROOT,
    env: { ...process.env, SWIRL_MODE: "stub", SWIRL_STATE_DIR: dirs.stateDir, SWIRL_RUNS_DIR: dirs.runsDir },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit({ code, stdout, stderr })));
}

test("packet CLI prints one packet, writes single and bundle files, and reports JSON", { timeout: 30_000 }, async (t) => {
  const dirs = setupDir(t);
  const single = await runPacket(dirs, [A]);
  assert.equal(single.code, 0, single.stderr + single.stdout);
  assert.ok(single.stdout.includes(`# Review packet — \`${THREE[0].file}:${THREE[0].line}\``));
  assert.ok(single.stdout.includes("[#12](https://github.com/acme/fork/pull/12)"));

  const written = await runPacket(dirs, [A, "--write"]);
  assert.equal(written.code, 0, written.stderr + written.stdout);
  const singleFile = join(dirs.runsDir, `shift-packet-test.packet-${A}.md`);
  assert.equal(existsSync(singleFile), true);
  assert.ok(written.stdout.includes(`review packet · ${A}`));
  assert.equal(readFileSync(singleFile, "utf8"), single.stdout);

  const bundle = await runPacket(dirs, ["--all", "--write"]);
  assert.equal(bundle.code, 0, bundle.stderr + bundle.stdout);
  const bundleFile = join(dirs.runsDir, "shift-packet-test.review-packets.md");
  assert.equal(existsSync(bundleFile), true);
  assert.match(bundle.stdout, new RegExp(`${PROJECT.name} review packets · 2 PR\\(s\\)`));
  const bundleText = readFileSync(bundleFile, "utf8");
  assert.ok(bundleText.includes(`<a id="packet-${A}"></a>`));
  assert.ok(bundleText.includes(`<a id="packet-${B}"></a>`));
  assert.equal(bundleText.includes(`<a id="packet-${C}"></a>`), false);

  const json = await runPacket(dirs, ["--all", "--json"]);
  assert.equal(json.code, 0, json.stderr + json.stdout);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.count, 2);
  assert.deepEqual(parsed.packets.map((packet) => packet.key), [A, B]);

  const jsonWritten = await runPacket(dirs, ["--all", "--write", "--json"]);
  const writtenJson = JSON.parse(jsonWritten.stdout);
  assert.equal(writtenJson.file, bundleFile);
  assert.equal(writtenJson.count, 2);
});

test("packet CLI refuses non-PR keys and bad selectors", { timeout: 30_000 }, async (t) => {
  const dirs = setupDir(t);
  const failed = await runPacket(dirs, [C]);
  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr + failed.stdout, /review packets exist for pr_opened entries/);
  const missing = await runPacket(dirs, ["missing"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr + missing.stdout, /unknown key missing/);
  const none = await runPacket(dirs, []);
  assert.notEqual(none.code, 0);
  assert.match(none.stderr + none.stdout, /usage: npm run packet/);
  const conflict = await runPacket(dirs, ["--all", A]);
  assert.notEqual(conflict.code, 0);
  assert.match(conflict.stderr + conflict.stdout, /use either --all or explicit keys/);
  const unknown = await runPacket(dirs, ["--bogus"]);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr + unknown.stdout, /unknown flag --bogus/);
});
