import { setTimeout as sleep } from "node:timers/promises";
import { tool } from "@future-agi/omega-core";
import { appendJsonLine } from "../store.js";
import { fixWithTirion } from "../live/fixer.js";
import { runTestsThrice } from "../live/gatekeeper.js";
import { changedFiles, commitAll, diffStat, freshWorktree, worktreeFor } from "../live/git.js";

/**
 * The crew's hands, as Omega tools. Each tool belongs to one agent:
 *   Fixer      → fix_finding   (Tirion writes the fix and a test proving the error now surfaces)
 *   Gatekeeper → run_tests, sonar_check, open_pr
 *
 * SWIRL_MODE=stub: every tool records an "effect" and waits a moment (pipeline and kill/restart proofs).
 * SWIRL_MODE=live: fix_finding and run_tests are real (Tirion in a git worktree, the target's tests);
 * sonar_check and open_pr are still stubs until Phase 3.
 */
export function createTools(config, findingsByKey) {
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

  const fixFinding = tool({
    name: "fix_finding",
    description: "Fixer: have Tirion fix one swallowed error and add a test that proves the error now surfaces.",
    // Safe to repeat: the fix lands on branch swirl/<key>, which is reset before each attempt.
    annotations: { idempotent: true },
    mutating: true,
    inputSchema: { key: "string" },
    execute: async ({ key }) => {
      const f = finding(key);
      if (config.mode !== "live") {
        await stubWork("fixer", "fix_finding", key);
        return { key, branch: `swirl/${key}`, strategy: "log-and-rethrow", filesChanged: [f.file], testFile: `test/backend-test/swirl/${key}.test.js` };
      }
      effect("fixer", "fix_finding", key, { phase: "start" });
      const wt = await freshWorktree(config, key);
      const run = await fixWithTirion(f, { cwd: wt.dir, timeoutSeconds: config.tirionTimeoutSeconds });
      const files = await changedFiles(wt.dir, wt.base);
      const strategy = run.result?.strategy ?? "unknown";
      const commit = files.length && strategy !== "needs-human" ? await commitAll(wt.dir, `swirl: ${strategy} for ${f.rule} at ${f.file}:${f.line}`) : null;
      const out = {
        key,
        branch: wt.branch,
        base: wt.base,
        strategy,
        summary: run.result?.summary ?? null,
        testFile: run.result?.testFile ?? null,
        fixerSaysTestsPassed: run.result?.testsPassed ?? null,
        filesChanged: files,
        diffStat: commit ? await diffStat(wt.dir, wt.base) : "",
        commit,
        tirion: { sessionId: run.sessionId, outcome: run.outcome, exitCode: run.exitCode, costUsd: run.costUsd }
      };
      effect("fixer", "fix_finding", key, { phase: "end", strategy, commit, costUsd: run.costUsd, sessionId: run.sessionId });
      return out;
    }
  });

  const runTests = tool({
    name: "run_tests",
    description: "Gatekeeper: run the tests that cover the changed file, three times, and reject flaky or failing results.",
    annotations: { idempotent: true },
    inputSchema: { key: "string" },
    execute: async ({ key }) => {
      if (config.mode !== "live") {
        await stubWork("gatekeeper", "run_tests", key);
        return { key, passed: true, runs: 3 };
      }
      effect("gatekeeper", "run_tests", key, { phase: "start" });
      const testFile = `test/backend-test/swirl/${key}.test.js`;
      const result = await runTestsThrice(worktreeFor(config, key), testFile);
      effect("gatekeeper", "run_tests", key, { phase: "end", passed: result.passed });
      return { key, testFile, ...result };
    }
  });

  const sonarCheck = tool({
    name: "sonar_check",
    description: "Gatekeeper: analyse the branch with SonarQube; the finding must be gone, with no new issues and a green gate.",
    annotations: { idempotent: true },
    inputSchema: { key: "string" },
    execute: async ({ key }) => {
      await stubWork("gatekeeper", "sonar_check", key);
      return { key, findingGone: true, newIssues: 0, gate: "OK" };
    }
  });

  const openPr = tool({
    name: "open_pr",
    description: "Gatekeeper: open a draft pull request for the branch, reusing an existing one if it is already open.",
    // Safe to repeat: an open PR for branch swirl/<key> is looked up and reused, never duplicated.
    annotations: { idempotent: true },
    mutating: true,
    inputSchema: { key: "string" },
    execute: async ({ key }) => {
      // Idempotency key: the branch name. A real PR call first looks up an open PR for this branch.
      await stubWork("gatekeeper", "open_pr", key, { idempotencyKey: `swirl/${key}` });
      return { key, url: `https://github.com/example/pull/stub-${key}`, draft: true };
    }
  });

  return [fixFinding, runTests, sonarCheck, openPr];
}
