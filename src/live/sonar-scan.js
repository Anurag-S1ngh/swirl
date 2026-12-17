import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createSonarClient } from "../sonar.js";
import { readJson, writeJsonAtomic } from "../store.js";
import { baseRef, detachedWorktree, git } from "./git.js";

/**
 * SonarQube analysis for the Gatekeeper. Two analyses per fix, run in parallel:
 *   1. "<prefix>/<key>" — a long-lived branch with every issue, diffed against a baseline analysis of
 *      the base commit made in the same environment: the finding must be gone and nothing new may appear.
 *   2. "<prefix>-gate/<key>" — a short-lived branch, so SonarQube's own quality gate judges the change
 *      as new code (including coverage of the changed lines, from the test run's lcov report).
 */

const SCANNER = process.env.SONAR_SCANNER_PACKAGE ?? "@sonar/scan@5";
/** npx from the same Node installation that runs the crew, by absolute path (not looked up on PATH). */
const NPX = join(dirname(process.execPath), "npx");

export function runScanner(config, { dir, branch, workDir, lcov, timeoutMs = 20 * 60_000 }) {
  const s = config.sonar;
  const args = [
    "-y",
    SCANNER,
    `-Dsonar.host.url=${s.url}`,
    `-Dsonar.organization=${s.organization}`,
    `-Dsonar.projectKey=${s.project}`,
    `-Dsonar.projectBaseDir=${dir}`,
    `-Dsonar.sources=${config.scan.sources}`,
    `-Dsonar.tests=${config.scan.tests}`,
    `-Dsonar.working.directory=${workDir}`
  ];
  // No branch name means the project's main branch.
  if (branch) args.push(`-Dsonar.branch.name=${branch}`);
  if (lcov && existsSync(lcov)) args.push(`-Dsonar.javascript.lcov.reportPaths=${lcov}`);
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });

  return new Promise((resolve) => {
    const started = Date.now();
    // The token goes through the environment, never the command line.
    const child = spawn(NPX, args, { cwd: dir, env: { ...process.env, SONAR_TOKEN: s.token }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk) => {
      output += chunk;
      if (output.length > 30_000) output = output.slice(-30_000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      const reportFile = join(workDir, "report-task.txt");
      const ceTaskId = existsSync(reportFile) ? /ceTaskId=(\S+)/.exec(readFileSync(reportFile, "utf8"))?.[1] ?? null : null;
      resolve({ branch, code, ceTaskId, durationMs: Date.now() - started, tail: code === 0 ? "" : output.slice(-2000) });
    });
  });
}

/** Wait for SonarQube to finish processing an uploaded analysis. */
export async function waitForTask(client, ceTaskId, { timeoutMs = 20 * 60_000, pollMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = await client.ceTask(ceTaskId);
    if (["SUCCESS", "FAILED", "CANCELED"].includes(task.status)) return task;
    await sleep(pollMs);
  }
  throw new Error(`SonarQube task ${ceTaskId} did not finish in ${Math.round(timeoutMs / 60_000)} min`);
}

/** Scan, then wait for processing. One retry for a failed upload; throws if it still fails. */
export async function analyse(config, client, options) {
  let scan = await runScanner(config, options);
  if (scan.code !== 0 || !scan.ceTaskId) {
    await sleep(30_000);
    scan = await runScanner(config, options);
  }
  if (scan.code !== 0 || !scan.ceTaskId) throw new Error(`scanner failed for ${options.branch ?? "main"} (exit ${scan.code}): ${scan.tail.slice(-600)}`);
  const task = await waitForTask(client, scan.ceTaskId);
  if (task.status !== "SUCCESS") throw new Error(`SonarQube processing ${task.status} for ${options.branch}: ${task.errorMessage ?? ""}`);
  return { ...scan, analysisId: task.analysisId };
}

export const issueId = (issue) => `${issue.rule}|${issue.component.split(":").slice(1).join(":")}|${issue.message}`;

export function countIssues(issues) {
  const counts = {};
  for (const issue of issues) counts[issueId(issue)] = (counts[issueId(issue)] ?? 0) + 1;
  return counts;
}

/**
 * Compare a branch's issues with the baseline's. Issues are matched by rule + file + message, so a
 * line shift from the fix itself does not count as a change.
 */
export function compareWithBaseline(baselineCounts, branchIssues, finding) {
  const branchCounts = countIssues(branchIssues);
  const target = `${finding.rule}|${finding.file}|${finding.message}`;
  const newIssues = [];
  for (const [id, count] of Object.entries(branchCounts)) {
    const extra = count - (baselineCounts[id] ?? 0);
    if (extra > 0) {
      const [rule, file, ...message] = id.split("|");
      const lines = branchIssues.filter((i) => issueId(i) === id).map((i) => i.line ?? null);
      newIssues.push({ rule, file, message: message.join("|"), extra, lines });
    }
  }
  return {
    findingGone: (branchCounts[target] ?? 0) < (baselineCounts[target] ?? 0),
    targetBefore: baselineCounts[target] ?? 0,
    targetAfter: branchCounts[target] ?? 0,
    newIssues
  };
}

/**
 * The baseline: the base commit, analysed in the same kind of worktree the fixes run in, once per
 * base commit, as the project's MAIN branch. Two things depend on it: the issue-by-issue diff, and
 * SonarQube's own new-code comparison for the short-lived gate branches. (An analysis of the main
 * branch made elsewhere — another checkout, other resolved types — shows up as phantom "new" issues.)
 * Cached in .state/sonar/baseline.json.
 */
export async function ensureBaseline(config, client) {
  const file = join(config.stateDir, "sonar", "baseline.json");
  const base = await baseRef(config);
  const sha = await git(config.targetDir, "rev-parse", base);
  const cached = readJson(file);
  if (cached?.sha === sha) return cached;
  const wt = await detachedWorktree(config, "baseline", sha);
  const scan = await analyse(config, client, { dir: wt.dir, branch: null, workDir: join(config.stateDir, "sonar", "work", "baseline") });
  const issues = await client.branchIssues(undefined);
  const baseline = { sha, base, branch: "(main)", analysedAt: new Date().toISOString(), analysisId: scan.analysisId, total: issues.length, counts: countIssues(issues) };
  writeJsonAtomic(file, baseline);
  return baseline;
}

/** Both analyses for one fix, in parallel, and the verdict. */
export async function sonarVerdict(config, { key, dir, finding, lcov }) {
  const client = createSonarClient(config.sonar);
  const baseline = await ensureBaseline(config, client);
  const branch = `${config.scan.branchPrefix}/${key}`;
  const gateBranch = `${config.scan.branchPrefix}-gate/${key}`;
  const work = join(config.stateDir, "sonar", "work");
  const [full, gated] = await Promise.all([
    analyse(config, client, { dir, branch, workDir: join(work, `${key}-full`), lcov }),
    analyse(config, client, { dir, branch: gateBranch, workDir: join(work, `${key}-gate`), lcov })
  ]);
  const comparison = compareWithBaseline(baseline.counts, await client.branchIssues(branch), finding);
  const gate = await client.qualityGate({ branch: gateBranch });
  const failedConditions = (gate.conditions ?? []).filter((c) => c.status === "ERROR").map((c) => ({ metric: c.metricKey, actual: c.actualValue, threshold: c.errorThreshold }));
  return {
    branch,
    gateBranch,
    baselineSha: baseline.sha,
    ...comparison,
    gate: gate.status,
    failedConditions,
    scanSeconds: Math.round(Math.max(full.durationMs, gated.durationMs) / 1000),
    dashboard: `${config.sonar.url}/dashboard?id=${encodeURIComponent(config.sonar.project)}&branch=${encodeURIComponent(gateBranch)}`,
    passed: comparison.findingGone && comparison.newIssues.length === 0 && gate.status === "OK"
  };
}
