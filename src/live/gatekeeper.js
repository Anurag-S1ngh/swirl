import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";

/** Run one test file in a checkout, the way the target's own runner does; optionally write lcov. */
export function runTestFile(cwd, file, { timeoutMs = 180_000, lcov } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = ["--import=tsx", "--import=./test/setup.ts", "--test"];
    if (lcov) {
      mkdirSync(dirname(lcov), { recursive: true });
      args.push("--experimental-test-coverage", "--test-reporter=lcov", `--test-reporter-destination=${lcov}`, "--test-reporter=spec", "--test-reporter-destination=stdout");
    }
    args.push(file);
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
      const count = (label) => Number(new RegExp(`ℹ ${label} (\\d+)`).exec(output)?.[1] ?? 0);
      const failing = [...new Set([...output.matchAll(/^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/gm)].map((m) => m[1].trim()))];
      resolve({ file, code, signal, passed: code === 0, tests: count("tests"), pass: count("pass"), fail: count("fail"), failing, durationMs: Date.now() - started, tail: output.slice(-1500) });
    });
  });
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

/**
 * Existing tests that load the changed module: files under test/backend-test that require/import it by
 * name. Container-based tests (they need Docker) and Swirl's own tests are left out. Capped.
 */
export function relatedTests(cwd, sourceFile, { max = 4 } = {}) {
  const root = join(cwd, "test", "backend-test");
  if (!existsSync(root)) return [];
  const name = basename(sourceFile, extname(sourceFile));
  const pattern = new RegExp(`["'\`][^"'\`]*/${name.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\.[cm]?[jt]s)?["'\`]`);
  return walk(root)
    .map((full) => relative(cwd, full))
    .filter((file) => /(^|\/)test-[^/]*\.[cm]?[jt]s$|\.(test|spec)\.[cm]?[jt]s$/.test(file) && !file.includes("testcontainers") && !file.includes("/swirl/"))
    .filter((file) => {
      const source = readFileSync(join(cwd, file), "utf8");
      // Tests that need Docker or a live database server cannot run unattended on this machine.
      return pattern.test(source) && !/testcontainers|GenericContainer|[A-Za-z]+Container\b/.test(source);
    })
    .sort()
    .slice(0, max);
}

/**
 * Regression check: each related test file runs on the fix. A failing test only counts as a
 * regression if it does not also fail on the untouched base (uptime-kuma has a known pre-existing failure).
 */
export async function runRelated(cwd, baselineDir, files) {
  const results = [];
  for (const file of files) {
    const onFix = await runTestFile(cwd, file);
    if (onFix.passed) {
      results.push({ file, passed: true, tests: onFix.tests });
      continue;
    }
    const onBase = existsSync(join(baselineDir, file)) ? await runTestFile(baselineDir, file) : { passed: true, failing: [] };
    const newFailures = onFix.failing.length ? onFix.failing.filter((name) => !onBase.failing.includes(name)) : onBase.passed ? ["(file failed)"] : [];
    results.push({ file, passed: newFailures.length === 0, preExisting: onFix.failing.filter((name) => onBase.failing.includes(name)), newFailures, tests: onFix.tests, tail: newFailures.length ? onFix.tail : undefined });
  }
  return { passed: results.every((r) => r.passed), results };
}
