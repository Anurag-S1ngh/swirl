import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Environment for an isolated, offline stub-mode demo run under `outDir` (never touches real state/runs). */
function demoEnv(prefix, { fixture, stateDir, runsDir, stepMs, extra = {} }) {
  const env = { ...process.env };
  env[`${prefix}_MODE`] = "stub";
  env[`${prefix}_FINDINGS_FILE`] = fixture;
  env[`${prefix}_STATE_DIR`] = stateDir;
  env[`${prefix}_RUNS_DIR`] = runsDir;
  env[`${prefix}_STUB_STEP_MS`] = String(stepMs);
  env[`${prefix}_STUB_REJECT`] = "";
  env[`${prefix}_DUTY_HOURS`] = "0";
  env[`${prefix}_WEBHOOK_URL`] = "";
  env[`${prefix}_MAX_ATTEMPTS`] = "3";
  env[`${prefix}_MAX_CONSECUTIVE_FAILURES`] = "0";
  env[`${prefix}_BUDGET_ALERT_PERCENT`] = "0";
  env.SHIFT_RUNS_DIR = runsDir;
  return { ...env, ...extra };
}

function runNode(root, env, args) {
  const res = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 120_000 });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const output = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
    throw new Error(`${args.join(" ")} exited ${res.status}: ${output.slice(0, 1200)}`);
  }
  return res;
}

function parseJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function countStatuses(ledger) {
  const counts = {};
  for (const item of ledger.queue ?? []) {
    const status = ledger.findings?.[item.key]?.status ?? "ranked";
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

function checkpointCount(stateDir) {
  const shiftsDir = join(stateDir, "shifts");
  if (!existsSync(shiftsDir)) return 0;
  let count = 0;
  for (const shift of readdirSync(shiftsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    const dir = join(shiftsDir, shift.name, "checkpoints");
    if (existsSync(dir)) count += readdirSync(dir).filter((name) => name.endsWith(".json")).length;
  }
  return count;
}

async function waitFor(predicate, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function spawnShift(root, env) {
  const child = spawn(process.execPath, ["src/shift.js"], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const done = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal, stderr })));
  return { child, done };
}

function finalize(root, env, runsDir, stateDir) {
  runNode(root, env, ["scripts/audit.js", "--offline", "--write"]);
  runNode(root, env, ["scripts/shift-index.js"]);
  const ledger = JSON.parse(readFileSync(join(stateDir, "ledger.json"), "utf8"));
  const audit = JSON.parse(readFileSync(join(runsDir, `${ledger.shiftId}.audit.json`), "utf8"));
  return {
    mode: "demo",
    dir: null,
    shiftId: ledger.shiftId,
    counts: countStatuses(ledger),
    costUsd: Number(ledger.costUsd) || 0,
    restarts: ledger.restarts ?? 0,
    auditOk: audit.ok === true,
    reportHtml: join(runsDir, `${ledger.shiftId}.report.html`),
    reportMd: join(runsDir, `${ledger.shiftId}.report.md`),
    logFile: join(runsDir, `${ledger.shiftId}.jsonl`),
    indexHtml: join(runsDir, "index.html"),
    auditFile: join(runsDir, `${ledger.shiftId}.audit.json`)
  };
}

function setupDirs(outDir, root) {
  const dir = outDir ? resolve(root, outDir) : mkdtempSync(join(tmpdir(), "shift-demo-"));
  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(runsDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  return { dir, stateDir, runsDir };
}

/**
 * Run a complete demo: a fast offline stub shift, offline audit + seal, and the history index.
 * With crash=true, the shift is SIGKILLed mid-step after its first checkpoint, restarted from
 * the ledger/checkpoint, and audited — the pull-the-plug proof, automated.
 */
export async function runDemo({ prefix, root = ROOT, out = null, crash = false, fixture = "test/fixtures/findings.json" } = {}) {
  const { dir, stateDir, runsDir } = setupDirs(out, root);
  const fixturePath = resolve(root, fixture);
  const env = demoEnv(prefix, { fixture: fixturePath, stateDir, runsDir, stepMs: crash ? 150 : 10 });
  let killed = null;
  let resumed = null;
  if (crash) {
    const first = spawnShift(root, env);
    await waitFor(() => checkpointCount(stateDir) > 0, 15_000, "the first checkpoint");
    const checkpoints = checkpointCount(stateDir);
    const midLedger = JSON.parse(readFileSync(join(stateDir, "ledger.json"), "utf8"));
    if (first.child.exitCode !== null) throw new Error("the shift exited before it could be killed");
    first.child.kill("SIGKILL");
    const firstExit = await first.done;
    killed = { pid: first.child.pid, signal: firstExit.signal ?? null, checkpoints, unfinished: !midLedger.finishedAt };
    const resumeEnv = demoEnv(prefix, { fixture: fixturePath, stateDir, runsDir, stepMs: 5 });
    runNode(root, resumeEnv, ["src/shift.js"]);
    const events = parseJsonl(join(runsDir, `${midLedger.shiftId}.jsonl`));
    resumed = events.find((event) => event.event === "shift.resumed") ?? null;
    if (!resumed) throw new Error("the restarted shift did not log shift.resumed");
  } else {
    runNode(root, env, ["src/shift.js"]);
  }
  const result = finalize(root, env, runsDir, stateDir);
  const mode = crash ? "demo:crash" : "demo";
  return {
    ...result,
    mode,
    dir,
    root,
    crashed: crash,
    killed,
    resumed
  };
}

function rel(root, file) {
  return relative(root, file) || file;
}

export function renderDemoResult(result, project = "Shift") {
  const countsText = Object.entries(result.counts).map(([status, count]) => `${count} ${status}`).join(", ");
  const auditText = result.auditOk ? "PASS ✓ (offline, attestation sealed)" : "FAIL ✗";
  const lines = [`${project} ${result.mode}`, `Shift ${result.shiftId} · ${countsText} · $${result.costUsd.toFixed(2)}`];
  if (result.crashed) {
    const kill = result.killed;
    const where = result.resumed?.message ?? "resumed from the ledger";
    lines.push(`Killed -9 pid ${kill.pid} mid-step (${kill.checkpoints} checkpoint(s) on disk) → restarted → ${where} · ${result.restarts} restart(s)`);
  }
  lines.push(`Audit: ${auditText}`, `Report: ${rel(result.root, result.reportHtml)}`, `History: ${rel(result.root, result.indexHtml)}`, `Artifacts: ${rel(result.root, result.dir)}/`);
  return lines.join("\n");
}

/** Open a file in the OS default browser (best effort, only used by `--open`). */
export function openInBrowser(file) {
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(command, [file], { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}
