import { spawn } from "node:child_process";

/** Run one test file in the worktree, the way the target's own runner does. */
export function runTestFile(cwd, file, { timeoutMs = 180_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, ["--import=tsx", "--import=./test/setup.ts", "--test", file], {
      cwd,
      env: { ...process.env, TEST_BACKEND: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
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
      resolve({
        file,
        code,
        signal,
        passed: code === 0,
        tests: count("tests"),
        pass: count("pass"),
        fail: count("fail"),
        durationMs: Date.now() - started,
        tail: output.slice(-1500)
      });
    });
  });
}

/** Gatekeeper: the new test must pass three times in a row (a flaky test is a failed test). */
export async function runTestsThrice(cwd, file) {
  const runs = [];
  for (let i = 0; i < 3; i += 1) {
    const result = await runTestFile(cwd, file);
    runs.push(result);
    if (!result.passed) break;
  }
  const passed = runs.length === 3 && runs.every((r) => r.passed && r.tests > 0);
  return { passed, runs: runs.map(({ tail, ...rest }) => rest), failureTail: passed ? null : runs.at(-1).tail };
}
