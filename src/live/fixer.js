import { parseResult, runTirionWithBackoff } from "./tirion.js";

export const testFileFor = (key) => `test/backend-test/swirl/${key}.test.js`;

/** How the target runs one test file. The Gatekeeper uses the same command. */
export const TEST_COMMAND = "TEST_BACKEND=1 node --import=tsx --import=./test/setup.ts --test <file>";

const RESULT_LINE = `When you are done, end your answer with exactly one line (valid JSON, no code fence):
SWIRL_RESULT: {"strategy": "<log-and-rethrow|log-and-continue|await|needs-human>", "testFile": "<path or null>", "summary": "<one sentence>", "testsPassed": <true|false>}`;

export function fixerPrompt(finding, strategyOverride = null) {
  const testFile = testFileFor(finding.key);
  return `You are the Fixer on Swirl, an overnight crew that fixes swallowed errors flagged by SonarQube.
You are in a git worktree of uptime-kuma (Node.js backend in server/). Fix exactly ONE finding:

  Rule:    ${finding.rule}
  File:    ${finding.file}
  Line:    ${finding.line}
  Message: ${finding.message}

Read the code around that line and decide what the swallowed error SHOULD do. Pick one strategy:
  - "log-and-rethrow": the caller needs to know; log with context (use the existing \`log\` exported by
    src/util.ts, e.g. log.error("<module>", ...), imported the way the file already imports it) and rethrow.
  - "log-and-continue": ignoring is intended (optional feature, best-effort fallback); keep the current
    behaviour exactly, but log the error (log.warn or log.debug as appropriate) so it is no longer silent.
  - "await": a promise was not awaited or its rejection was lost; handle it properly.
  - "needs-human": you cannot tell what the right behaviour is, or a safe fix would change behaviour
    callers depend on. Change nothing in that case.
${strategyOverride ? `\nOperator override: use the "${strategyOverride}" strategy for this attempt.\n` : ""}
Rules you must follow:
  - Change only ${finding.file} plus ONE new test file. No other source files, no config, no lockfiles,
    no SonarQube settings. Never skip, delete or weaken existing tests.
  - Never silence the finding with a comment, NOSONAR, eslint-disable or similar: handle the error in code.
  - Keep the source change small (well under 40 changed lines) and in the file's existing style.
  - Add a focused test at ${testFile} (node:test + node:assert, CommonJS require like nearby tests) that
    forces the failure path and asserts the error now surfaces (it is thrown, or it is logged — stub/spy the
    logger if needed). Keep it fast and offline, and restore anything you stub.
  - Run it with: ${TEST_COMMAND.replace("<file>", testFile)}
    and make sure it passes. Do not install packages or use the network.

${RESULT_LINE}`;
}

/** Sent into the same Tirion session when the Gatekeeper rejects an attempt. */
export function retryPrompt(finding, feedback, strategyOverride = null) {
  const override = strategyOverride ? `\nOperator override: use the "${strategyOverride}" strategy.\n` : "";
  return `The Gatekeeper rejected your fix for ${finding.rule} at ${finding.file}:${finding.line}.
Your previous attempt is still in the worktree (committed). Fix the problems below, keeping all the
original rules (only ${finding.file} and ${testFileFor(finding.key)}, no suppressions, small diff).
If you now believe this needs a human, revert your source change and say so.

Gatekeeper feedback:
${feedback}

Re-run the test before you finish.
${override}${RESULT_LINE}`;
}

/** Fixer: one Tirion run in the finding's worktree (a resumed session on retries). */
export async function fixWithTirion(finding, { cwd, feedback, resume, previousSessionCostUsd, onEvent, onBackoff, timeoutSeconds, strategyOverride = null }) {
  const retry = Boolean(feedback && resume);
  const prompt = retry ? retryPrompt(finding, feedback, strategyOverride) : withFeedback(fixerPrompt(finding, strategyOverride), feedback);
  const run = await runTirionWithBackoff(
    { cwd, prompt, onEvent, timeoutSeconds, resume: retry ? resume : undefined },
    { onBackoff, previousSessionCostUsd: retry ? previousSessionCostUsd ?? 0 : 0 }
  );
  return { ...run, result: parseResult(run.text) };
}

/** A retry without a session to resume gets the full brief plus the feedback. */
const withFeedback = (prompt, feedback) => (feedback ? `${prompt}\n\nA previous attempt was rejected. Feedback:\n${feedback}` : prompt);
