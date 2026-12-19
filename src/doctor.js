import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { activeLock, isPaused, stopFileExists } from "./control.js";
import { TIRION_BIN } from "./live/tirion.js";
import { createSonarClient } from "./sonar.js";

const execFileAsync = promisify(execFile);
const MIN_NODE = [22, 18, 0];

const firstLine = (text, max = 180) => String(text ?? "").split("\n").map((line) => line.trim()).find(Boolean)?.slice(0, max) ?? "";

async function run(cmd, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 15_000, maxBuffer: 2 * 1024 * 1024, ...options });
    return { ok: true, code: 0, stdout: String(stdout ?? "").trim(), stderr: String(stderr ?? "").trim() };
  } catch (error) {
    const code = typeof error?.code === "number" ? error.code : 1;
    return { ok: false, code, stdout: String(error?.stdout ?? "").trim(), stderr: String(error?.stderr ?? error?.message ?? error).trim() };
  }
}

export function parseVersion(version) {
  const parts = String(version ?? "").replace(/^v/i, "").split("-")[0].split(".").map((part) => Number.parseInt(part, 10));
  return [Number.isFinite(parts[0]) ? parts[0] : 0, Number.isFinite(parts[1]) ? parts[1] : 0, Number.isFinite(parts[2]) ? parts[2] : 0];
}

export function versionAtLeast(version, min = MIN_NODE) {
  const have = parseVersion(version);
  for (let i = 0; i < 3; i += 1) {
    if (have[i] !== min[i]) return have[i] > min[i];
  }
  return true;
}

export function nodeCheck(version = process.versions.node) {
  if (versionAtLeast(version)) return { status: "ok", detail: `v${String(version).replace(/^v/i, "")} (needs ≥ ${MIN_NODE.join(".")})` };
  return { status: "fail", detail: `v${version} is too old (needs ≥ ${MIN_NODE.join(".")})`, hint: `Install Node ${MIN_NODE[0]}.${MIN_NODE[1]}.${MIN_NODE[2]} or newer.` };
}

export function budgetCheck(config) {
  const problems = [];
  if (config.maxAttempts < 1) problems.push("maxAttempts must be at least 1");
  if (config.maxHours <= 0) problems.push("maxHours must be greater than 0");
  if (config.maxUsdPerShift <= 0) problems.push("maxUsdPerShift must be greater than 0");
  if (config.maxSourceDiffLines < 1) problems.push("maxSourceDiffLines must be at least 1");
  if (problems.length) return { status: "fail", detail: problems.join("; "), hint: "Check the SWIRL_MAX_* / NIT_MAX_* environment variables." };
  const detail = `$${config.maxUsdPerShift} shift cap · $${config.maxUsdPerFinding} per finding · ${config.maxAttempts} attempts · ${config.maxHours}h`;
  if (config.maxUsdPerFinding > config.maxUsdPerShift) return { status: "warn", detail, hint: "The per-finding cap is larger than the whole shift cap, so the shift cap always wins." };
  return { status: "ok", detail };
}

async function tirionProbe() {
  if (!existsSync(TIRION_BIN)) return { status: "fail", detail: `not found at ${TIRION_BIN}`, hint: "Install Tirion (github.com/SonarSource/tirion) or point TIRION_BIN at it." };
  try {
    accessSync(TIRION_BIN, constants.X_OK);
  } catch {
    return { status: "fail", detail: `${TIRION_BIN} is not executable`, hint: `chmod +x ${TIRION_BIN}` };
  }
  return { status: "ok", detail: TIRION_BIN };
}

async function ghAuthProbe() {
  const res = await run("gh", ["auth", "status"]);
  if (!res.ok) return { status: "fail", detail: firstLine(res.stderr || res.stdout) || "gh is not logged in", hint: "Install the GitHub CLI and run `gh auth login`." };
  return { status: "ok", detail: "logged in" };
}

async function ghRepoProbe(config) {
  const repo = config.github.repo;
  const res = await run("gh", ["repo", "view", repo, "--json", "nameWithOwner,viewerPermission"]);
  if (!res.ok) return { status: "fail", detail: `cannot view ${repo}: ${firstLine(res.stderr)}`, hint: `Fork the target and check \`gh repo view ${repo}\` works for this account.` };
  let data = {};
  try {
    data = JSON.parse(res.stdout);
  } catch {
    data = {};
  }
  return { status: "ok", detail: `${data.nameWithOwner ?? repo} (${data.viewerPermission ?? "accessible"})` };
}

async function sonarProbe(config) {
  const prefix = `${config.scan.branchPrefix}/`;
  const client = createSonarClient(config.sonar);
  const gate = await client.qualityGate();
  let regex = "";
  let note = "";
  try {
    const settings = await client.settings(["sonar.branch.longLivedBranches.regex"]);
    regex = settings["sonar.branch.longLivedBranches.regex"] ?? "";
  } catch (error) {
    note = `could not read branch settings (${firstLine(error?.message, 80)})`;
  }
  const issues = await client.openIssues(config.sonar.rules);
  const detail = `${config.sonar.project} reachable · ${issues.length} open finding${issues.length === 1 ? "" : "s"} · gate ${gate.status}`;
  if (regex.includes(prefix)) return { status: "ok", detail: `${detail} · ${prefix}* branches are long-lived` };
  const hint = `Make ${prefix}* branches long-lived so SonarQube compares branches: set sonar.branch.longLivedBranches.regex=(branch|release)-.*|${prefix}.* in the project's settings.`;
  return { status: "warn", detail: note ? `${detail} · ${note}` : `${detail} · long-lived branch pattern does not mention ${prefix}*`, hint };
}

async function targetProbe(config) {
  if (!existsSync(config.targetDir)) {
    return { status: "fail", detail: `missing ${config.targetDir}`, hint: "Clone the target next to this repo (see README) or set the target directory variable." };
  }
  const inside = await run("git", ["-C", config.targetDir, "rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout !== "true") {
    return { status: "fail", detail: `${config.targetDir} is not a git checkout`, hint: "Clone the target repository (see README) instead of pointing at an empty directory." };
  }
  const remote = await run("git", ["-C", config.targetDir, "remote", "get-url", config.github.remote]);
  if (!remote.ok) {
    return { status: "fail", detail: `no git remote "${config.github.remote}"`, hint: `git -C ${config.targetDir} remote add ${config.github.remote} git@github.com:${config.github.repo}.git` };
  }
  if (!remote.stdout.includes(config.github.repo)) {
    return { status: "fail", detail: `${config.github.remote} is ${remote.stdout}, not the fork ${config.github.repo}`, hint: `git -C ${config.targetDir} remote set-url ${config.github.remote} git@github.com:${config.github.repo}.git` };
  }
  const notes = [];
  if (!existsSync(join(config.targetDir, "node_modules"))) notes.push("node_modules missing (install target dependencies first)");
  const dirty = await run("git", ["-C", config.targetDir, "status", "--porcelain"]);
  if (dirty.ok && dirty.stdout) notes.push("working tree has uncommitted changes (fixes use separate worktrees)");
  if (notes.length) return { status: "warn", detail: notes.join("; "), hint: "Run the target's install step; commit or stash local changes if they are not needed." };
  return { status: "ok", detail: `${config.targetDir} → ${remote.stdout}` };
}

async function worktreesProbe(config) {
  const res = await run("git", ["-C", config.targetDir, "worktree", "list", "--porcelain"]);
  if (!res.ok) return { status: "warn", detail: "could not list worktrees", hint: firstLine(res.stderr) };
  const count = Math.max(0, res.stdout.split("\n").filter((line) => line.startsWith("worktree ")).length - 1);
  if (count > 0) {
    const dir = join(config.stateDir, "worktrees");
    return { status: "warn", detail: `${count} leftover worktree${count === 1 ? "" : "s"} under ${dir}`, hint: `With no shift running: git -C ${config.targetDir} worktree prune, then remove ${dir}.` };
  }
  return { status: "ok", detail: "no leftover worktrees" };
}

function stateProbe(config) {
  const lock = activeLock(config.stateDir);
  if (lock) {
    return { status: "fail", detail: `a shift is already running (pid ${lock.pid}, ${lock.shiftId ?? "starting"})`, hint: "Wait for it to finish, or `npm run stop` for a graceful stop." };
  }
  const notes = [];
  let status = "ok";
  if (isPaused(config.stateDir)) {
    status = "warn";
    notes.push("PAUSE sentinel present (the next shift holds until `npm run unpause`)");
  }
  if (stopFileExists(config.stateDir)) {
    status = "warn";
    notes.push("STOP sentinel present (cleared when the next shift starts)");
  }
  try {
    mkdirSync(config.stateDir, { recursive: true });
    accessSync(config.stateDir, constants.W_OK);
  } catch {
    return { status: "fail", detail: `${config.stateDir} is not writable`, hint: "Check permissions or point the state directory variable somewhere writable." };
  }
  return { status, detail: notes.length ? notes.join("; ") : `writable (${config.stateDir})`, ...(notes.length ? { hint: "Inspect with `npm run status`." } : {}) };
}

function scannerProbe() {
  const npx = join(dirname(process.execPath), "npx");
  if (!existsSync(npx)) return { status: "warn", detail: `npx not found next to node (${npx})`, hint: "SonarQube scans run `npx @sonar/scan` via the npx installed beside the running Node binary; check your Node installation." };
  return { status: "ok", detail: npx };
}

function webhookProbe(config) {
  if (!config.webhookUrl) return { status: "ok", detail: "not configured (report stays local)" };
  if (String(config.webhookUrl).startsWith("https://")) return { status: "ok", detail: "https webhook configured" };
  return { status: "warn", detail: "webhook URL is not https", hint: "Use an https Discord/Slack-compatible webhook URL (the report contains finding details)." };
}

/** The probe each check calls; tests override any subset to avoid touching the network, gh or Tirion. */
export function createProbes() {
  return {
    node: () => process.versions.node,
    tirion: tirionProbe,
    ghAuth: ghAuthProbe,
    ghRepo: ghRepoProbe,
    sonar: sonarProbe,
    target: targetProbe,
    worktrees: worktreesProbe,
    state: stateProbe,
    scanner: scannerProbe,
    webhook: webhookProbe
  };
}

const STEPS = [
  ["tirion", "Tirion", "tirion"],
  ["gh-auth", "GitHub auth", "ghAuth"],
  ["gh-repo", "GitHub repo", "ghRepo"],
  ["sonar-token", "Sonar token", null],
  ["sonar-api", "SonarQube API", "sonar"],
  ["target", "Target checkout", "target"],
  ["worktrees", "Worktrees", "worktrees"],
  ["state", "State dir & lock", "state"],
  ["scanner", "Scanner", "scanner"],
  ["webhook", "Webhook", "webhook"]
];

function sonarTokenCheck(config) {
  const token = config.sonar.token;
  if (typeof token === "string" && token.trim().length > 0) return { status: "ok", detail: `present (${token.trim().length} chars, ${config.sonar.project})` };
  return { status: "fail", detail: "no SonarQube token", hint: "echo \"<token>\" > ~/.sonar-token && chmod 600 ~/.sonar-token (or set SONAR_TOKEN)." };
}

async function runStep(config, probe) {
  try {
    return await probe(config);
  } catch (error) {
    const detail = firstLine(error?.message ?? error) || "check threw";
    return { status: "fail", detail, hint: "Fix the error above and run `npm run doctor` again." };
  }
}

export async function runDoctor(config, overrides = {}) {
  const probes = { ...createProbes(), ...overrides };
  const checks = [];
  const push = (id, label, result) => {
    const hint = result.status === "ok" ? "" : (result.hint ?? "");
    checks.push({ id, label, status: result.status, detail: result.detail, hint });
  };
  push("node", "Node.js", nodeCheck(probes.node()));
  push("budgets", "Budgets", budgetCheck(config));
  for (const [id, label, probeName] of STEPS) {
    const result = probeName ? await runStep(config, probes[probeName]) : sonarTokenCheck(config);
    push(id, label, result);
  }
  const count = (status) => checks.filter((c) => c.status === status).length;
  const failed = count("fail");
  const warned = count("warn");
  return { ok: failed === 0, failed, warned, passed: count("ok"), checks };
}

const MARKS = { ok: "✓", warn: "!", fail: "✗" };

export function renderDoctor(report, project = "Swirl") {
  const lines = [`${project} doctor`];
  for (const check of report.checks) {
    lines.push(`${MARKS[check.status] ?? "?"} ${check.id.padEnd(11)} ${check.detail}`);
    if (check.hint) lines.push(`             ↳ ${check.hint}`);
  }
  const warnings = `${report.warned} warning${report.warned === 1 ? "" : "s"}`;
  const warningTail = report.warned ? `, ${warnings}` : "";
  let summary;
  if (report.ok) summary = `Ready — ${report.passed} checks passed${warningTail}.`;
  else summary = `Not ready — ${report.failed} failed, ${warnings}.`;
  lines.push(summary);
  return lines.join("\n");
}
