import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { tool } from "@future-agi/omega-core";
import { buildEvidence, stubEvidence } from "../evidence.js";
import { checkDiff } from "../guard.js";
import { fixWithTirion, testFileFor } from "../live/fixer.js";
import { relatedTests, runRelated, runTestFile, runTestsThrice } from "../live/gatekeeper.js";
import { changedFiles, commitAll, detachedWorktree, diffStat, diffText, freshWorktree, git, worktreeFor } from "../live/git.js";
import { openDraftPr } from "../live/github.js";
import { sonarVerdict } from "../live/sonar-scan.js";
import { appendJsonLine } from "../store.js";

/** A Gatekeeper rejection: the shift sends the feedback back to the Fixer (or stops, by kind). */
export class Rejection extends Error {
  constructor(kind, reason) {
    super(`${kind}: ${reason}`);
    this.kind = kind;
  }
}

/**
 * The crew's hands, as Omega tools. Each tool belongs to one agent:
 *   Fixer      → fix_finding   (Tirion writes the fix and a test proving the error now surfaces)
 *   Gatekeeper → run_tests (diff guard + tests), sonar_check (SonarQube), open_pr (draft PR)
 *
 * SWIRL_MODE=stub fakes every side effect (pipeline and kill/restart proofs);
 * SWIRL_MODE=live uses Tirion, the target's tests, SonarQube Cloud and GitHub.
 *
 * `ctx` is the shift's view of the ledger: tools record costs, results and rejections there, so the
 * next attempt, the PR body and the morning report all read from one place.
 */
export function createTools(config, findingsByKey, ctx) {
  const effect = (agent, toolName, key, extra = {}) =>
    appendJsonLine(config.effectsFile, { ts: new Date().toISOString(), pid: process.pid, agent, tool: toolName, key, ...extra });

  const finding = (key) => {
    const f = findingsByKey.get(key);
    if (!f) throw new Error(`unknown finding ${key}`);
    return f;
  };

  /** Record the start and end of a side effect, so tests can prove no completed effect ever repeats. */
  const stubWork = async (agent, toolName, key, extra) => {
    effect(agent, toolName, key, { phase: "start", ...extra });
    await sleep(config.stubStepMs);
    effect(agent, toolName, key, { phase: "end", ...extra });
  };

  const reject = (key, attempt, stage, kind, reason, feedback = reason) => {
    ctx.reject(key, { attempt, stage, kind, reason, feedback });
    return new Rejection(kind, reason);
  };

  const lcovFor = (key) => join(config.stateDir, "coverage", `${key}.lcov`);
  const baselineDir = async () => (await detachedWorktree(config, "baseline", await git(config.targetDir, "rev-parse", "HEAD"))).dir;

  const fixFinding = tool({
    name: "fix_finding",
    description: "Fixer: have Tirion fix one swallowed error and add a test that proves the error now surfaces.",
    // Safe to repeat: the worktree is reset to the same starting point (base, or the previous attempt) first.
    annotations: { idempotent: true },
    mutating: true,
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: rawAttempt }) => {
      const f = finding(key);
      const attempt = Number(rawAttempt ?? 1);
      if (config.mode !== "live") {
        const strategy = config.strategyOverride || "log-and-rethrow";
        await stubWork("fixer", "fix_finding", key, attempt > 1 ? { attempt } : {});
        ctx.patch(key, { strategy, summary: `stub ${strategy} fix` });
        return { key, attempt, branch: `swirl/${key}`, strategy, filesChanged: [f.file], testFile: testFileFor(key) };
      }
      const entry = ctx.entry(key);
      effect("fixer", "fix_finding", key, { phase: "start", attempt });
      const retry = attempt > 1 && entry.feedback;
      const wt = await freshWorktree(config, key, { startAt: retry ? entry.lastCommit ?? undefined : undefined });
      const run = await fixWithTirion(f, {
        cwd: wt.dir,
        timeoutSeconds: config.tirionTimeoutSeconds,
        feedback: retry ? entry.feedback : null,
        resume: entry.tirionSessionId,
        previousSessionCostUsd: entry.tirionSessionCostUsd,
        strategyOverride: config.strategyOverride || null,
        onBackoff: (info) => ctx.log("tirion.backoff", { agent: "fixer", key, ...info })
      });
      ctx.addCost(key, run.costUsd ?? 0);
      ctx.patch(key, {
        tirionSessionId: run.sessionId ?? entry.tirionSessionId,
        tirionSessionCostUsd: run.sessionCostUsd ?? entry.tirionSessionCostUsd,
        strategy: config.strategyOverride || run.result?.strategy || null,
        summary: run.result?.summary ?? null
      });
      effect("fixer", "fix_finding", key, { phase: "end", attempt, strategy: run.result?.strategy, costUsd: run.costUsd, sessionId: run.sessionId });

      if (run.rateLimited) throw reject(key, attempt, "fix", "rate_limited", `model rate limit did not clear after ${run.waitedMinutes} min of backoff`);
      if (run.result?.strategy === "needs-human") {
        throw reject(key, attempt, "fix", "needs_human", run.result.summary ?? "the Fixer could not decide the right behaviour");
      }
      const strategy = run.result?.strategy ?? "unreported";
      const commit = await commitAll(wt.dir, `swirl: ${strategy} for ${f.rule} at ${f.file}:${f.line}${attemptSuffix(attempt)}`);
      if (commit) ctx.patch(key, { lastCommit: commit });
      // What counts is the code on the branch, not the answer's last line: a fix that is there goes to the Gatekeeper.
      if ((await changedFiles(wt.dir, wt.base)).length === 0) {
        throw reject(key, attempt, "fix", "gate", `no change on the branch (outcome ${run.outcome}, exit ${run.exitCode})`, "No change was made. Fix the finding and add the test, or report needs-human.");
      }
      return {
        key,
        attempt,
        branch: wt.branch,
        base: wt.base,
        strategy,
        summary: run.result?.summary ?? null,
        commit: commit ?? entry.lastCommit ?? null,
        diffStat: await diffStat(wt.dir, wt.base),
        tirion: { sessionId: run.sessionId, outcome: run.outcome, exitCode: run.exitCode, costUsd: run.costUsd }
      };
    }
  });

  const runTests = tool({
    name: "run_tests",
    description: "Gatekeeper: diff guard, then the new test three times, then existing tests for the changed module.",
    annotations: { idempotent: true },
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: rawAttempt }) => {
      const f = finding(key);
      const attempt = Number(rawAttempt ?? 1);
      if (config.mode !== "live") {
        await stubWork("gatekeeper", "run_tests", key, attempt > 1 ? { attempt } : {});
        if (attempt <= (config.stubReject[key] ?? 0)) throw reject(key, attempt, "verify", "gate", `stub rejection ${attempt}`);
        ctx.patch(key, { evidence: stubEvidence(f, "// swallowed error (stub)", ["log.warn({ err: error }, 'surfaced');", "throw error;"]) });
        return { key, attempt, passed: true, runs: 3 };
      }
      effect("gatekeeper", "run_tests", key, { phase: "start", attempt });
      const dir = worktreeFor(config, key);
      const base = await git(config.targetDir, "rev-parse", "--abbrev-ref", "HEAD");
      const testFile = testFileFor(key);

      const files = await changedFiles(dir, base);
      const diff = await diffText(dir, base);
      const guard = checkDiff({ allowed: [f.file, testFile], testFiles: [testFile], changed: files, diff, maxSourceLines: config.maxSourceDiffLines });
      if (!existsSync(join(dir, testFile))) guard.violations.push(`the required test file ${testFile} does not exist`);
      if (guard.violations.length) {
        effect("gatekeeper", "run_tests", key, { phase: "end", attempt, passed: false, guard: guard.violations });
        throw reject(key, attempt, "guard", "gate", guard.violations.join("; "), `The diff guard rejected the change:\n- ${guard.violations.join("\n- ")}`);
      }

      const own = await runTestsThrice(dir, testFile, { lcov: lcovFor(key) });
      const related = own.passed ? await runRelated(dir, await baselineDir(), relatedTests(dir, f.file)) : { passed: false, results: [] };
      const passed = own.passed && related.passed;
      const tests = { own: own.runs, related: related.results.map(({ tail, ...r }) => r) };
      ctx.patch(key, { tests });
      effect("gatekeeper", "run_tests", key, { phase: "end", attempt, passed });
      if (!own.passed) throw reject(key, attempt, "tests", "gate", `new test failed or is flaky (${own.runs.length} run(s))`, `Your test ${testFile} did not pass three runs in a row. Last output:\n${own.failureTail}`);
      if (!related.passed) {
        const broken = related.results.filter((r) => !r.passed);
        const details = broken.map((r) => [`${r.file}: ${r.newFailures.join(", ")}`, r.tail ?? ""].join("\n")).join("\n");
        throw reject(key, attempt, "tests", "gate", `regression in ${broken.map((r) => r.file).join(", ")}`, `Existing tests now fail (they pass on the base):\n${details}`);
      }
      ctx.patch(key, { evidence: buildEvidence({ diff, diffStat: await diffStat(dir, base), filesChanged: files, lcovText: readCoverage(lcovFor(key)) }) });
      return { key, attempt, passed, testFile, ...tests };
    }
  });

  const sonarCheck = tool({
    name: "sonar_check",
    description: "Gatekeeper: analyse the branch with SonarQube; the finding must be gone, with no new issues and a green gate.",
    annotations: { idempotent: true },
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: rawAttempt }) => {
      const f = finding(key);
      const attempt = Number(rawAttempt ?? 1);
      if (config.mode !== "live") {
        await stubWork("gatekeeper", "sonar_check", key, attempt > 1 ? { attempt } : {});
        return { key, attempt, findingGone: true, newIssues: [], gate: "OK", passed: true };
      }
      effect("gatekeeper", "sonar_check", key, { phase: "start", attempt });
      const dir = worktreeFor(config, key);
      // Coverage of the changed lines feeds the gate; rebuild it if a crash lost it.
      if (!existsSync(lcovFor(key))) await runTestFile(dir, testFileFor(key), { lcov: lcovFor(key) });
      const verdict = await sonarVerdict(config, { key, dir, finding: f, lcov: lcovFor(key) });
      ctx.patch(key, { sonar: verdict });
      effect("gatekeeper", "sonar_check", key, { phase: "end", attempt, passed: verdict.passed, gate: verdict.gate, findingGone: verdict.findingGone, newIssues: verdict.newIssues.length });
      if (!verdict.passed) {
        const problems = [];
        if (!verdict.findingGone) problems.push(`SonarQube still reports the finding (${f.rule}: "${f.message}") in ${f.file}`);
        for (const issue of verdict.newIssues) problems.push(`new issue ${issue.rule} in ${issue.file} line(s) ${issue.lines.join(", ")}: ${issue.message}`);
        if (verdict.gate !== "OK") problems.push(`quality gate ${verdict.gate}: ${verdict.failedConditions.map(describeCondition).join(", ")}`);
        throw reject(key, attempt, "sonar", "gate", problems.join("; "), `SonarQube rejected the change:\n- ${problems.join("\n- ")}`);
      }
      return { key, attempt, ...verdict };
    }
  });

  const openPr = tool({
    name: "open_pr",
    description: "Gatekeeper: open a draft pull request for the branch, reusing an existing one if there is one.",
    // Safe to repeat: the PR for branch swirl/<key> is looked up first and reused, never duplicated.
    annotations: { idempotent: true },
    mutating: true,
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: rawAttempt }) => {
      const f = finding(key);
      const attempt = Number(rawAttempt ?? 1);
      if (config.mode !== "live") {
        await stubWork("gatekeeper", "open_pr", key, { idempotencyKey: `swirl/${key}`, ...(attempt > 1 ? { attempt } : {}) });
        const url = `https://github.com/example/pull/stub-${key}`;
        ctx.patch(key, { pr: { url, number: null, state: "draft", reused: false } });
        return { key, url, draft: true };
      }
      effect("gatekeeper", "open_pr", key, { phase: "start", attempt, idempotencyKey: `swirl/${key}` });
      const dir = worktreeFor(config, key);
      const base = await git(config.targetDir, "rev-parse", "--abbrev-ref", "HEAD");
      const entry = ctx.entry(key);
      const pr = await openDraftPr(config, {
        dir,
        branch: `swirl/${key}`,
        base,
        title: `fix: stop swallowing errors in ${f.file}:${f.line} (${f.rule.split(":")[1]})`,
        body: prBody(config, f, entry, attempt, await diffStat(dir, base))
      });
      ctx.patch(key, { pr: { url: pr.url, number: pr.number, state: pr.state, reused: pr.reused } });
      effect("gatekeeper", "open_pr", key, { phase: "end", attempt, idempotencyKey: `swirl/${key}`, url: pr.url, reused: pr.reused });
      return { key, url: pr.url, number: pr.number, draft: true, reused: pr.reused };
    }
  });

  return [fixFinding, runTests, sonarCheck, openPr];
}

const attemptSuffix = (attempt) => (attempt > 1 ? ` (attempt ${attempt})` : "");
const readCoverage = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const describeCondition = (c) => `${c.metric}=${c.actual} (threshold ${c.threshold})`;

function relatedSummary(related) {
  if (!related.length) return "none found";
  return related
    .map((r) => {
      const preExisting = r.preExisting?.length ? ` (pre-existing failures: ${r.preExisting.join(", ")})` : "";
      return `\`${r.file}\` ${r.passed ? "pass" : "FAIL"}${preExisting}`;
    })
    .join(", ");
}

function rejectionSummary(rejections = []) {
  if (!rejections.length) return "";
  const list = rejections.map((r) => `${r.stage}: ${r.reason}`).join("; ").slice(0, 600);
  return ` (earlier rejections: ${list})`;
}

export function prBody(config, f, entry, attempt, stat) {
  const sonar = entry.sonar ?? {};
  const own = entry.tests?.own ?? [];
  const related = entry.tests?.related ?? [];
  return `> Draft opened by **Swirl**, an overnight crew of agents that fixes swallowed errors. Please review before merging.

**Finding:** \`${f.rule}\` at \`${f.file}:${f.line}\` (SonarQube issue \`${f.key}\`)
> ${f.message}

**Strategy:** \`${entry.strategy ?? "?"}\`
${entry.summary ?? ""}

### Proof
- New test \`${testFileFor(f.key)}\`: passed ${own.filter((r) => r.passed).length}/3 runs (${own[0]?.tests ?? "?"} test(s)).
- Existing tests for this module: ${relatedSummary(related)}.
- SonarQube: finding ${sonar.findingGone ? "gone" : "still present"} (${sonar.targetBefore ?? "?"} → ${sonar.targetAfter ?? "?"} on the baseline comparison), ${sonar.newIssues?.length ?? "?"} new issue(s), quality gate **${sonar.gate ?? "?"}** ([analysis](${sonar.dashboard ?? config.sonar.url})).
- Diff guard: only \`${f.file}\` and its new test changed; no suppressions, skipped tests or deleted assertions.
- Attempts: ${attempt}${rejectionSummary(entry.rejections)}.

\`\`\`
${stat}
\`\`\`
`;
}
