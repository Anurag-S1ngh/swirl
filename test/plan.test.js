import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { buildPlan, historyFromLedger, renderPlan, renderPlanMarkdown, writePlanFile } from "../src/plan.js";
import { readJson } from "../src/store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), "swirl-plan-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const runsDir = join(base, "runs");
  const findingsPath = join(ROOT, "test/fixtures/findings.json");
  const config = loadConfig({
    mode: "stub",
    stateDir,
    runsDir,
    ledgerFile: join(stateDir, "ledger.json"),
    findingsFile: findingsPath,
    maxFindings: 0
  });
  return { base, stateDir, runsDir, findingsPath, findings: readJson(findingsPath), config };
}

test("historyFromLedger averages finished costs and attempts, and returns null without costs", () => {
  const ledger = {
    shiftId: "s1",
    queue: [{ key: "a" }, { key: "b" }, { key: "c" }],
    findings: {
      a: { status: "pr_opened", costUsd: 0.2, attempts: 1 },
      b: { status: "failed", costUsd: 0.4, attempts: 3 },
      c: { status: "ranked" }
    }
  };
  assert.deepEqual(historyFromLedger(ledger), { samples: 2, avgCostUsd: 0.3, avgAttempts: 2 });
  assert.equal(historyFromLedger({ shiftId: "s2", queue: [{ key: "x" }], findings: { x: { status: "ranked" } } }), null);
  assert.equal(historyFromLedger(null), null);
});

test("buildPlan queues ranked findings, skips branches with an open PR and reports honest caps without history", async (t) => {
  const { findings, config } = setup(t);
  const open = new Map([[`${config.scan.branchPrefix}/${findings[0].key}`, "https://github.com/acme/fork/pull/99"]]);
  const plan = await buildPlan(config, { project: "Demo", unit: "finding", openPrs: open });
  assert.equal(plan.project, "Demo");
  assert.equal(plan.mode, "stub");
  assert.equal(plan.queued, findings.length - 1);
  assert.equal(plan.awaitingReview.length, 1);
  assert.equal(plan.awaitingReview[0].key, findings[0].key);
  assert.equal(plan.awaitingReview[0].url, "https://github.com/acme/fork/pull/99");
  assert.equal(plan.rows[0].key, findings[1].key);
  assert.equal(plan.rows[0].position, 1);
  assert.equal(plan.rows[0].estimateUsd, null);
  assert.equal(plan.estimatedTotalUsd, null);
  assert.equal(plan.history, null);
  const expectedCap = Math.round(Math.min(config.maxUsdPerShift, config.maxUsdPerFinding * config.maxAttempts * plan.queued) * 100) / 100;
  assert.equal(plan.capTotalUsd, expectedCap);

  const text = renderPlan(plan);
  assert.match(text, /^Demo plan · stub · \d+ findings to work · 1 already awaiting review/);
  assert.match(text, /Estimate: no cost history yet — hard upper bound/);
  assert.ok(text.includes(findings[1].key));
  assert.ok(text.includes("Already awaiting review (1)"));
  assert.ok(text.includes("https://github.com/acme/fork/pull/99"));

  const md = renderPlanMarkdown(plan);
  assert.match(md, /^# Demo night plan/);
  assert.ok(md.includes("| # | Key | Location | Rule | Priority | Est. | Why |"));
  assert.ok(md.includes(`\`${findings[1].key}\``));
  assert.ok(md.includes("## Already awaiting review (1)"));
});

test("buildPlan estimates from the last ledger and renderPlan describes the basis", async (t) => {
  const { findings, config, stateDir } = setup(t);
  mkdirSync(stateDir, { recursive: true });
  const ledger = {
    shiftId: "s-prev",
    queue: [findings[0], findings[1], findings[2]].map((f) => ({ key: f.key })),
    findings: {
      [findings[0].key]: { status: "pr_opened", costUsd: 0.2, attempts: 1 },
      [findings[1].key]: { status: "failed", costUsd: 0.4, attempts: 3 },
      [findings[2].key]: { status: "ranked" }
    }
  };
  writeFileSync(config.ledgerFile, JSON.stringify(ledger));
  const plan = await buildPlan(config, { project: "Demo", unit: "finding", openPrs: new Map() });
  assert.deepEqual(plan.history, { samples: 2, avgCostUsd: 0.3, avgAttempts: 2 });
  assert.equal(plan.rows[0].estimateUsd, 0.3);
  assert.equal(plan.estimatedTotalUsd, Math.round(0.3 * findings.length * 100) / 100);
  const text = renderPlan(plan);
  assert.match(text, /Estimate: \$[\d.]+ total \(~\$0\.30\/finding from 2 finished findings in the last ledger, 2 attempts avg\)/);
  assert.ok(text.includes("0.30"));
});

test("renderPlan shows complexity before → allowed for refactor targets and handles an empty queue", () => {
  const plan = {
    project: "Nit",
    unit: "target",
    mode: "live",
    branchPrefix: "nit",
    queued: 1,
    rows: [{ position: 1, key: "k1", file: "plugins/a.js", line: 10, rule: "javascript:S3776", complexity: 86, allowed: 15, score: 77, reasons: ["very large"], estimateUsd: 1.5 }],
    awaitingReview: [],
    history: { samples: 4, avgCostUsd: 1.5, avgAttempts: 1.5 },
    estimatedTotalUsd: 1.5,
    capTotalUsd: 9,
    budgetUsd: 60,
    maxFindings: 0
  };
  const text = renderPlan(plan);
  assert.match(text, /javascript:S3776 \(CC 86 → ≤15\)/);
  assert.match(text, /Estimate: \$1\.50 total/);
  const empty = renderPlan({ ...plan, queued: 0, rows: [], estimatedTotalUsd: 0 });
  assert.match(empty, /Nothing to work: the queue is empty\./);
});

test("writePlanFile saves the markdown plan under runs/", async (t) => {
  const { config } = setup(t);
  const plan = await buildPlan(config, { project: "Demo", unit: "finding", openPrs: new Map() });
  const file = writePlanFile(config, plan);
  assert.equal(file, join(config.runsDir, "plan.md"));
  assert.equal(existsSync(file), true);
  assert.match(readFileSync(file, "utf8"), /^# Demo night plan/);
});

test("scripts/plan.js prints machine-readable JSON in read-only stub mode", { timeout: 30_000 }, async (t) => {
  const { base, findingsPath, findings } = setup(t);
  const child = spawn(process.execPath, ["scripts/plan.js", "--json"], {
    cwd: ROOT,
    env: {
      ...process.env,
      SWIRL_MODE: "stub",
      SWIRL_FINDINGS_FILE: findingsPath,
      SWIRL_STATE_DIR: join(base, "cli-state"),
      SWIRL_RUNS_DIR: join(base, "cli-runs")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolveExit) => child.once("exit", resolveExit));
  assert.equal(code, 0, stderr);
  const plan = JSON.parse(stdout);
  assert.equal(plan.mode, "stub");
  assert.equal(plan.queued, findings.length);
  assert.equal(plan.rows.length, findings.length);
  assert.equal(existsSync(join(base, "cli-state", "ledger.json")), false, "plan must not start a shift or write a ledger");
  assert.equal(existsSync(join(base, "cli-runs")), false, "plan must not write runs unless --write");
});
