import { parseResult, runTirion } from "./tirion.js";

/** How the target runs one test file. The Gatekeeper uses the same command. */
export const TEST_COMMAND = "TEST_BACKEND=1 node --import=tsx --import=./test/setup.ts --test <file>";

export function fixerPrompt(finding, { feedback } = {}) {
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

Rules you must follow:
  - Change only ${finding.file} plus ONE new test file. No other source files, no config, no lockfiles,
    no SonarQube settings. Never skip, delete or weaken existing tests.
  - Add a focused test at test/backend-test/swirl/${finding.key}.test.js (node:test + node:assert, CommonJS
    require or ESM import matching nearby tests) that forces the failure path and asserts the error now
    surfaces (it is thrown, or it is logged — stub/spy the logger if needed). Keep it fast and offline.
  - Run it with: ${TEST_COMMAND.replace("<file>", `test/backend-test/swirl/${finding.key}.test.js`)}
    and make sure it passes. Do not install packages or use the network.
  - Keep the diff minimal and in the file's existing style.
${feedback ? `\nThe previous attempt was rejected by the Gatekeeper. Fix this and try again:\n${feedback}\n` : ""}
When you are done, end your answer with exactly one line (valid JSON, no code fence):
SWIRL_RESULT: {"strategy": "<one of the four>", "testFile": "<path or null>", "summary": "<one sentence>", "testsPassed": <true|false>}`;
}

/** Fixer: one Tirion run in the finding's worktree. */
export async function fixWithTirion(finding, { cwd, feedback, onEvent, timeoutSeconds }) {
  const run = await runTirion({ cwd, prompt: fixerPrompt(finding, { feedback }), onEvent, timeoutSeconds });
  return { ...run, result: parseResult(run.text) };
}
