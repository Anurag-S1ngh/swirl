/**
 * Diff guard: the Gatekeeper's first, cheapest check. A fix may only touch the finding's file and
 * its own new test, must not silence SonarQube or weaken tests, and must stay small.
 */

/** Paths no fix may ever touch, whatever the finding says. */
export const DENY_LIST = [
  /^\.github\//,
  /(^|\/)\.env(\.|$)/,
  /(^|\/)(sonar-project\.properties|\.sonarcloud\.properties)$/,
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json)$/,
  /(^|\/)package\.json$/,
  /\.(pem|key|p12|pfx)$/,
  /(^|\/)(Dockerfile|docker-compose[^/]*\.ya?ml)$/,
  /(^|\/)\.(eslintrc[^/]*|prettierrc[^/]*)$/
];

const SUPPRESSION = /NOSONAR|eslint-disable|@ts-ignore|@ts-nocheck|sonar-ignore/i;
const WEAKENED_TEST = /\.(skip|only|todo)\s*\(|\{\s*(skip|only|todo)\s*:\s*true|\b(xit|xdescribe|fit|fdescribe)\s*\(/;
const ASSERTION = /\bassert\b|\bexpect\s*\(|\.should\b/;
const COMMENT_ONLY = /^\s*(\/\/.*|\/\*.*|\*.*|\*\/)?\s*$/;
/** Braces and try/catch/finally syntax alone do not handle anything. */
const STRUCTURE_ONLY = (line) => line.replace(/\/\/.*$/, "").replaceAll(/\b(catch|try|finally)\b|\([^)]*\)|[{}();\s]/g, "") === "";

/** Parse a unified diff into { file: { added: [lines], removed: [lines] } }. */
export function parseDiff(diffText) {
  const files = {};
  let current = null;
  for (const line of diffText.split("\n")) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) {
      current = files[header[2]] = { added: [], removed: [] };
      continue;
    }
    if (!current || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) current.added.push(line.slice(1));
    else if (line.startsWith("-")) current.removed.push(line.slice(1));
  }
  return files;
}

/**
 * @param {object} input
 * @param {string[]} input.allowed   paths the fix may change (the finding's file + its test file)
 * @param {string[]} input.changed   paths changed relative to the base
 * @param {string}   input.diff      unified diff relative to the base
 * @param {string[]} input.testFiles paths among `allowed` that are tests
 * @param {number}   input.maxSourceLines cap on added + removed lines in non-test files
 * @returns {{ ok: boolean, violations: string[] }}
 */
export function checkDiff({ allowed, changed, diff, testFiles = [], maxSourceLines = 40, requireCode = true }) {
  const violations = [];
  const parsed = parseDiff(diff);
  const isTest = (file) => testFiles.includes(file) || /(^|\/)(test|tests|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]s$/.test(file);

  for (const file of changed) {
    if (DENY_LIST.some((pattern) => pattern.test(file))) violations.push(`touches a deny-listed path: ${file}`);
    else if (!allowed.includes(file)) violations.push(`changes a file outside the contract: ${file}`);
  }

  let sourceLines = 0;
  let sourceCode = 0;
  for (const [file, { added, removed }] of Object.entries(parsed)) {
    for (const line of added) {
      if (SUPPRESSION.test(line)) violations.push(`adds a suppression comment in ${file}: ${line.trim().slice(0, 80)}`);
    }
    if (isTest(file)) {
      for (const line of added) {
        if (WEAKENED_TEST.test(line)) violations.push(`skips or focuses a test in ${file}: ${line.trim().slice(0, 80)}`);
      }
      for (const line of removed) {
        if (ASSERTION.test(line)) violations.push(`deletes an assertion in ${file}: ${line.trim().slice(0, 80)}`);
      }
    } else {
      sourceLines += added.length + removed.length;
      sourceCode += added.filter((line) => !COMMENT_ONLY.test(line) && !STRUCTURE_ONLY(line)).length;
    }
  }

  if (sourceLines > maxSourceLines) violations.push(`source diff is ${sourceLines} lines; the cap is ${maxSourceLines}`);
  if (requireCode && sourceLines > 0 && sourceCode === 0) violations.push("the source change is comments only; a comment does not handle an error");
  if (requireCode && sourceLines === 0) violations.push("no source change");
  return { ok: violations.length === 0, violations };
}
