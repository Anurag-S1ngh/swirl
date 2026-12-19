import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearLock, requestPause, writeLock } from "../src/control.js";
import { loadConfig } from "../src/config.js";
import { budgetCheck, createProbes, nodeCheck, renderDoctor, runDoctor, versionAtLeast } from "../src/doctor.js";

const IDS = ["node", "budgets", "tirion", "gh-auth", "gh-repo", "sonar-token", "sonar-api", "target", "worktrees", "state", "scanner", "webhook"];

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), "swirl-doctor-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const config = loadConfig({
    mode: "live",
    stateDir,
    runsDir: join(base, "runs"),
    sonar: { url: "https://sonarcloud.io", organization: "org", project: "proj", token: "sqp_exampletoken123", rules: ["javascript:S2486"] }
  });
  return { base, stateDir, config };
}

function healthy(overrides = {}) {
  const ok = (detail = "ok") => async () => ({ status: "ok", detail });
  return {
    node: () => "22.18.0",
    tirion: ok("/tmp/tirion"),
    ghAuth: ok("logged in"),
    ghRepo: ok("acme/fork (ADMIN)"),
    sonar: ok("proj reachable · 3 open findings · gate OK · swirl/* branches are long-lived"),
    target: ok("/tmp/target → git@github.com:acme/fork.git"),
    worktrees: ok("no leftover worktrees"),
    state: ok("writable"),
    scanner: ok("/usr/bin/npx"),
    webhook: ok("not configured"),
    ...overrides
  };
}

const byId = (report, id) => report.checks.find((check) => check.id === id);

test("node version check accepts 22.18+ and rejects older versions", () => {
  assert.equal(versionAtLeast("22.18.0"), true);
  assert.equal(versionAtLeast("v22.18.1"), true);
  assert.equal(versionAtLeast("23.0.0"), true);
  assert.equal(versionAtLeast("22.17.9"), false);
  assert.equal(versionAtLeast("v20.11.1"), false);
  assert.equal(nodeCheck("22.18.0").status, "ok");
  const old = nodeCheck("20.11.0");
  assert.equal(old.status, "fail");
  assert.match(old.hint, /Node 22\.18/);
});

test("budget check passes sane caps, fails impossible ones and warns when per-finding exceeds the shift cap", (t) => {
  const { config } = setup(t);
  assert.equal(budgetCheck(config).status, "ok");
  assert.match(budgetCheck(config).detail, /shift cap.*per finding.*attempts/);
  const broken = budgetCheck({ ...config, maxAttempts: 0, maxHours: 0, maxSourceDiffLines: 0 });
  assert.equal(broken.status, "fail");
  assert.match(broken.detail, /maxAttempts/);
  assert.match(broken.detail, /maxHours/);
  assert.match(broken.detail, /maxSourceDiffLines/);
  const oversized = budgetCheck({ ...config, maxUsdPerFinding: 999 });
  assert.equal(oversized.status, "warn");
  assert.match(oversized.hint, /per-finding cap is larger/);
});

test("runDoctor with healthy probes passes every check and renders Ready", async (t) => {
  const { config } = setup(t);
  const report = await runDoctor(config, healthy());
  assert.equal(report.ok, true);
  assert.equal(report.failed, 0);
  assert.equal(report.warned, 0);
  assert.equal(report.passed, IDS.length);
  assert.deepEqual(report.checks.map((check) => check.id), IDS);
  const text = renderDoctor(report, "Swirl");
  assert.ok(text.startsWith("Swirl doctor\n"));
  assert.match(text, /✓ node\s+v22\.18\.0/);
  assert.match(text, /Ready — 12 checks passed\./);
});

test("runDoctor reports failed checks (including thrown probes) and keeps hints out of healthy output", async (t) => {
  const { config } = setup(t);
  const broken = healthy({
    node: () => "20.11.0",
    tirion: async () => ({ status: "fail", detail: "not found at /tmp/tirion", hint: "Install Tirion." }),
    sonar: async () => {
      throw new Error("SonarQube /api/qualitygates/project_status returned 401: invalid token");
    },
    target: async () => ({ status: "fail", detail: "missing /tmp/target", hint: "Clone the target." })
  });
  const report = await runDoctor(config, broken);
  assert.equal(report.ok, false);
  assert.equal(report.failed, 4);
  assert.match(byId(report, "node").hint, /Node 22\.18/);
  const sonar = byId(report, "sonar-api");
  assert.equal(sonar.status, "fail");
  assert.match(sonar.detail, /401/);
  assert.match(sonar.hint, /npm run doctor/);
  const text = renderDoctor(report, "Swirl");
  assert.match(text, /Not ready — 4 failed, 0 warnings\./);
  assert.match(text, /↳ Install Tirion\./);
  assert.ok(!text.includes("↳ undefined"));
});

test("warnings do not fail the doctor, and missing Sonar token is a failure with a hint", async (t) => {
  const { config } = setup(t);
  const warned = await runDoctor(config, healthy({
    sonar: async () => ({ status: "warn", detail: "proj reachable · long-lived branch pattern does not mention swirl/*", hint: "set regex" })
  }));
  assert.equal(warned.ok, true);
  assert.equal(warned.warned, 1);
  assert.match(renderDoctor(warned, "Swirl"), /Ready — 11 checks passed, 1 warning\./);

  const noToken = { ...config, sonar: { ...config.sonar, token: "" } };
  const report = await runDoctor(noToken, healthy());
  assert.equal(report.ok, false);
  const check = byId(report, "sonar-token");
  assert.equal(check.status, "fail");
  assert.match(check.hint, /sonar-token/);
});

test("the built-in state probe detects a live lock, PAUSE/STOP sentinels and a writable dir", (t) => {
  const { config, stateDir } = setup(t);
  const { state, webhook } = createProbes();
  assert.equal(state(config).status, "ok");

  writeLock(stateDir, { shiftId: "shift-live" });
  const locked = state(config);
  assert.equal(locked.status, "fail");
  assert.match(locked.detail, /already running/);
  assert.match(locked.hint, /npm run stop/);
  clearLock(stateDir);

  requestPause(stateDir);
  const paused = state(config);
  assert.equal(paused.status, "warn");
  assert.match(paused.detail, /PAUSE sentinel/);
  assert.match(paused.hint, /npm run status/);

  assert.equal(webhook({ webhookUrl: null }).status, "ok");
  assert.equal(webhook({ webhookUrl: "https://hooks.example.com/x" }).status, "ok");
  assert.equal(webhook({ webhookUrl: "http://hooks.example.com/x" }).status, "warn");
});
