import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import { buildCostReport, renderCost } from "../src/cost.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const LEDGER = {
  shiftId: "shift-costs",
  mode: "live",
  finishedAt: "2026-12-17T04:00:00.000Z",
  costUsd: 4.0,
  budgets: { maxUsdPerShift: 10 },
  queue: [
    { key: "a", file: "src/a.js", line: 1 },
    { key: "b", file: "src/b.js", line: 2 },
    { key: "c", file: "src/c.js", line: 3 },
    { key: "d", file: "src/d.js", line: 4 }
  ],
  findings: {
    a: { status: "pr_opened", attempts: 1, costUsd: 0.5, strategy: "await" },
    b: { status: "pr_opened", attempts: 2, costUsd: 1.5, strategy: "await" },
    c: { status: "failed", attempts: 3, costUsd: 1.0, strategy: "log-and-continue" },
    d: { status: "skipped", attempts: 0, costUsd: 0 }
  }
};

test("buildCostReport totals budget, outcomes, attempts, strategies, spread and top spenders", () => {
  const report = buildCostReport(LEDGER, { maxUsdPerShift: 40 });
  assert.equal(report.ok, true);
  assert.equal(report.totalUsd, 4);
  assert.equal(report.sumFindingsUsd, 3);
  assert.equal(report.unattributedUsd, 1);
  assert.equal(report.budgetUsd, 10);
  assert.equal(report.remainingUsd, 6);
  assert.equal(report.spentPct, 40);
  assert.equal(report.findingsCount, 4);
  assert.equal(report.prCount, 2);
  assert.equal(report.costPerPrUsd, 2);
  assert.equal(report.avgUsd, 1);
  assert.equal(report.medianUsd, 1);
  assert.equal(report.maxUsd, 1.5);

  assert.deepEqual(report.outcomes.map((g) => [g.bucket, g.count, g.costUsd]), [
    ["pr_opened", 2, 2],
    ["failed", 1, 1],
    ["skipped", 1, 0]
  ]);
  const attempts = Object.fromEntries(report.byAttempts.map((g) => [g.bucket, [g.count, g.costUsd]]));
  assert.deepEqual(attempts, { "2 attempts": [1, 1.5], "3+ attempts": [1, 1], "1 attempt": [1, 0.5], "0 attempts": [1, 0] });
  assert.deepEqual(report.byStrategy.map((g) => [g.bucket, g.count, g.costUsd]), [
    ["await", 2, 2],
    ["log-and-continue", 1, 1],
    ["—", 1, 0]
  ]);
  assert.deepEqual(report.top.map((r) => r.key), ["b", "c", "a", "d"]);
  assert.equal(report.rows.find((r) => r.key === "c").line, 3);
});

test("buildCostReport handles a missing ledger and a ledger without budget or per-finding costs", () => {
  const empty = buildCostReport(null);
  assert.equal(empty.ok, false);
  assert.match(empty.error, /No shift ledger/);
  assert.match(renderCost(empty), /No shift ledger/);

  const bare = buildCostReport({ shiftId: "s0", queue: [{ key: "x", file: "x.js", line: 1 }], findings: { x: { status: "pr_opened", attempts: 1, costUsd: 0.2 } } });
  assert.equal(bare.totalUsd, 0.2);
  assert.equal(bare.budgetUsd, 0);
  assert.equal(bare.remainingUsd, null);
  assert.equal(bare.spentPct, null);
  assert.equal(bare.unattributedUsd, 0);
  assert.equal(bare.costPerPrUsd, 0.2);
});

test("renderCost prints the breakdown with project and unit names", () => {
  const report = buildCostReport(LEDGER, { maxUsdPerShift: 10 });
  const text = renderCost(report, "Swirl", "finding");
  assert.match(text, /^Swirl cost · shift-costs · live · finished/);
  assert.match(text, /Total \$4\.00 of \$10\.00 cap \(40%\) · \$6\.00 left · \$2\.00 per PR \(2 PRs\)/);
  assert.match(text, /Spread per finding: median \$1\.00 · avg \$1\.00 · max \$1\.50 · \$1\.00 unattributed/);
  assert.match(text, /pr_opened\s+2 findings\s+\$2\.00\s+\(\$1\.00 avg\)/);
  assert.match(text, /2 attempts\s+1 finding\s+\$1\.50\s+\(\$1\.50 avg\)/);
  assert.match(text, /Top spenders:/);
  assert.match(text, /1\.\s+\$1\.50\s+b\s+src\/b\.js:2\s+pr_opened · 2 attempts · await/);
});

test("scripts/cost.js prints machine-readable JSON from the state ledger", { timeout: 30_000 }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "swirl-cost-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(join(base, "ledger.json"), JSON.stringify(LEDGER));
  const child = spawn(process.execPath, ["scripts/cost.js", "--json"], {
    cwd: ROOT,
    env: { ...process.env, SWIRL_MODE: "stub", SWIRL_STATE_DIR: base },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolveExit) => child.once("exit", resolveExit));
  assert.equal(code, 0, stderr);
  const report = JSON.parse(stdout);
  assert.equal(report.totalUsd, 4);
  assert.equal(report.budgetUsd, 10);
  assert.equal(report.top[0].key, "b");
});
