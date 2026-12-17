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

const SUPPRESSIONS = ["nosonar", "eslint-disable", "@ts-ignore", "@ts-nocheck", "sonar-ignore"];
const WEAKENERS = [".skip(", ".only(", ".todo(", "skip:true", "only:true", "todo:true"];
const FOCUS_OR_SKIP_CALL = /\b(xit|xdescribe|fit|fdescribe)\(/;
const ASSERTION = /\bassert\b|\bexpect\(|\.should\b/;

const compact = (line) => line.replaceAll(/\s/g, "");
const withoutLineComment = (line) => {
  const index = line.indexOf("//");
  return index < 0 ? line : line.slice(0, index);
};

export const addsSuppression = (line) => SUPPRESSIONS.some((marker) => line.toLowerCase().includes(marker));
export const weakensTest = (line) => {
  const c = compact(line);
  return WEAKENERS.some((marker) => c.includes(marker)) || FOCUS_OR_SKIP_CALL.test(c);
};
export const isAssertion = (line) => ASSERTION.test(compact(line));

/** A comment line on its own handles nothing. */
export function isCommentOnly(line) {
  const t = line.trim();
  return t === "" || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*");
}

/** Braces and try/catch/finally syntax alone do not handle anything either. */
export function isStructureOnly(line) {
  const t = withoutLineComment(line).replaceAll(/[\s{}();]/g, "");
  return t === "" || t === "try" || t === "finally" || /^catch\w*$/.test(t);
}

/** Parse a unified diff into { file: { added: [lines], removed: [lines] } }. */
export function parseDiff(diffText) {
  const files = {};
  let current = null;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const target = line.slice(line.lastIndexOf(" b/") + 3);
      current = files[target] = { added: [], removed: [] };
    } else if (current && !line.startsWith("+++") && !line.startsWith("---")) {
      if (line.startsWith("+")) current.added.push(line.slice(1));
      else if (line.startsWith("-")) current.removed.push(line.slice(1));
    }
  }
  return files;
}

function contractViolations(changed, allowed) {
  return changed.flatMap((file) => {
    if (DENY_LIST.some((pattern) => pattern.test(file))) return [`touches a deny-listed path: ${file}`];
    if (!allowed.includes(file)) return [`changes a file outside the contract: ${file}`];
    return [];
  });
}

const short = (line) => line.trim().slice(0, 80);

function testViolations(file, { added, removed }) {
  return [
    ...added.filter(weakensTest).map((line) => `skips or focuses a test in ${file}: ${short(line)}`),
    ...removed.filter(isAssertion).map((line) => `deletes an assertion in ${file}: ${short(line)}`)
  ];
}

function sizeViolations({ lines, code }, { maxSourceLines, requireCode }) {
  const violations = [];
  if (lines > maxSourceLines) violations.push(`source diff is ${lines} lines; the cap is ${maxSourceLines}`);
  if (!requireCode) return violations;
  if (lines === 0) violations.push("no source change");
  else if (code === 0) violations.push("the source change is comments only; a comment does not handle an error");
  return violations;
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
  const isTest = (file) => testFiles.includes(file) || /(^|\/)(test|tests|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]s$/.test(file);
  const violations = contractViolations(changed, allowed);
  const source = { lines: 0, code: 0 };

  for (const [file, lines] of Object.entries(parseDiff(diff))) {
    violations.push(...lines.added.filter(addsSuppression).map((line) => `adds a suppression comment in ${file}: ${short(line)}`));
    if (isTest(file)) {
      violations.push(...testViolations(file, lines));
    } else {
      source.lines += lines.added.length + lines.removed.length;
      source.code += lines.added.filter((line) => !isCommentOnly(line) && !isStructureOnly(line)).length;
    }
  }

  violations.push(...sizeViolations(source, { maxSourceLines, requireCode }));
  return { ok: violations.length === 0, violations };
}
