import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Coverage goes through c8 rather than node's built-in coverage: the target's TypeScript files are
 * loaded through tsx, and only c8 maps their coverage back to the .ts source lines.
 */
const C8 = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", "c8", "bin", "c8.js");

/** Run one test file in a checkout, the way the target's own runner does; optionally write lcov. */
export function runTestFile(cwd, file, { timeoutMs = 180_000, lcov } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const nodeArgs = ["--import=tsx", "--import=./test/setup.ts", "--test", file];
    const reportDir = lcov ? `${lcov}.d` : null;
    let args = nodeArgs;
    if (lcov) {
      rmSync(reportDir, { recursive: true, force: true });
      mkdirSync(dirname(lcov), { recursive: true });
      args = [C8, "--reporter=lcovonly", `--report-dir=${reportDir}`, `--temp-directory=${join(reportDir, "tmp")}`, "--exclude-after-remap", process.execPath, ...nodeArgs];
    }
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, TEST_BACKEND: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk) => {
      output += chunk;
      if (output.length > 40_000) output = output.slice(-40_000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (lcov && existsSync(join(reportDir, "lcov.info"))) copyFileSync(join(reportDir, "lcov.info"), lcov);
      const count = (label) => summaryCount(output, label);
      resolve({ file, code, signal, passed: code === 0, tests: count("tests"), pass: count("pass"), fail: count("fail"), failing: failingTests(output), durationMs: Date.now() - started, tail: output.slice(-1500) });
    });
  });
}

/** "ℹ tests 12" → 12, from node:test's summary. */
export function summaryCount(output, label) {
  const marker = `ℹ ${label} `;
  const line = output.split("\n").findLast((l) => l.startsWith(marker));
  return line ? Number.parseInt(line.slice(marker.length), 10) || 0 : 0;
}

/** Names of failing tests from node:test's spec output ("✖ name (12.3ms)"), without the duration. */
export function failingTests(output) {
  const names = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("✖ ") && !line.startsWith("✖ failing tests"))
    .map((line) => {
      const name = line.slice(2);
      const open = name.lastIndexOf(" (");
      return open > 0 && name.endsWith("ms)") ? name.slice(0, open) : name;
    });
  return [...new Set(names)];
}

/** The new test must pass three times in a row (a flaky test is a failed test). The first run records coverage. */
export async function runTestsThrice(cwd, file, { lcov } = {}) {
  const runs = [];
  for (let i = 0; i < 3; i += 1) {
    const result = await runTestFile(cwd, file, { lcov: i === 0 ? lcov : undefined });
    runs.push(result);
    if (!result.passed) break;
  }
  const passed = runs.length === 3 && runs.every((r) => r.passed && r.tests > 0);
  return { passed, runs: runs.map(({ tail, ...rest }) => rest), failureTail: passed ? null : runs.at(-1).tail };
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const TEST_EXT = /\.[cm]?[jt]s$/;
const isTestFile = (file) => TEST_EXT.test(file) && (basename(file).startsWith("test-") || /\.(test|spec)\.[cm]?[jt]s$/.test(file));
const needsContainers = (source) => source.includes("testcontainers") || source.split(/\W+/).some((word) => word.length > 9 && word.endsWith("Container"));

/**
 * Existing tests that load the changed module: files under test/backend-test that require/import it by
 * name. Container-based tests (they need Docker) and Swirl's own tests are left out. Capped.
 */
export function relatedTests(cwd, sourceFile, { max = 4 } = {}) {
  const root = join(cwd, "test", "backend-test");
  if (!existsSync(root)) return [];
  const name = basename(sourceFile, extname(sourceFile));
  const references = [".js", ".ts", ".mjs", ".cjs", ""].flatMap((ext) => ['"', "'", "`"].map((quote) => `/${name}${ext}${quote}`));
  return walk(root)
    .map((full) => relative(cwd, full))
    .filter((file) => isTestFile(file) && !file.includes("testcontainers") && !file.includes("/swirl/"))
    .filter((file) => {
      const source = readFileSync(join(cwd, file), "utf8");
      // Tests that need Docker or a live database server cannot run unattended on this machine.
      return references.some((ref) => source.includes(ref)) && !needsContainers(source);
    })
    .sort((a, b) => a.localeCompare(b))
    .slice(0, max);
}

/**
 * Regression check: each related test file runs on the fix. A failing test only counts as a
 * regression if it does not also fail on the untouched base (uptime-kuma has a known pre-existing failure).
 */
function newFailuresOf(onFix, onBase) {
  if (onFix.failing.length) return onFix.failing.filter((name) => !onBase.failing.includes(name));
  // The file failed without naming a test (crash, syntax error): only a regression if the base is fine.
  return onBase.passed ? ["(file failed)"] : [];
}

export async function runRelated(cwd, baselineDir, files) {
  const results = [];
  for (const file of files) {
    const onFix = await runTestFile(cwd, file);
    if (onFix.passed) {
      results.push({ file, passed: true, tests: onFix.tests });
      continue;
    }
    const onBase = existsSync(join(baselineDir, file)) ? await runTestFile(baselineDir, file) : { passed: true, failing: [] };
    const newFailures = newFailuresOf(onFix, onBase);
    results.push({ file, passed: newFailures.length === 0, preExisting: onFix.failing.filter((name) => onBase.failing.includes(name)), newFailures, tests: onFix.tests, tail: newFailures.length ? onFix.tail : undefined });
  }
  return { passed: results.every((r) => r.passed), results };
}
