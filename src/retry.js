import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activeLock } from "./control.js";
import { auditSealHtml } from "./report.js";
import { createRunLog } from "./runlog.js";
import { runShift } from "./shift.js";
import { readJson, writeJsonAtomic } from "./store.js";

/** Statuses an operator may requeue for another try; pr_opened already has a draft PR. */
export const RETRYABLE = new Set(["failed", "skipped", "reverted"]);

/** Per-finding fields cleared when a retry starts a fresh cycle (rejections live on in retryHistory). */
const CLEARED_FIELDS = [
  "finishedAt", "reason", "result", "evidence", "tests", "sonar", "rejections", "lastRejection", "feedback",
  "tirionSessionId", "tirionSessionCostUsd", "lastCommit", "lastStep", "lastError", "infraRetries", "strategy", "summary",
  "pinnerSessionId", "pinnerSessionCostUsd", "lastPinCommit", "pinCases", "pinCasesClaimed", "branchesCovered", "pinsCommit",
  "surgeonSessionId", "surgeonSessionCostUsd", "refactorCommits", "pr"
];

const VALUE_FLAGS = { "--attempts": "attempts", "--max-lines": "maxLines", "--budget": "budget", "--note": "note" };
const HOUR = 3_600_000;

function positive(flag, raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} must be a positive number, got "${raw}"`);
  return n;
}

/** Parse `<key> [--attempts N] [--max-lines N] [--budget USD] [--note text]`. */
export function parseRetryArgs(argv) {
  const parsed = { key: "", attempts: null, maxLines: null, budget: null, note: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.hasOwn(VALUE_FLAGS, arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      const field = VALUE_FLAGS[arg];
      parsed[field] = field === "note" ? value : positive(arg, value);
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown flag ${arg}`);
    } else if (!parsed.key) {
      parsed.key = arg;
    } else {
      throw new Error(`unexpected argument ${arg}`);
    }
  }
  if (!parsed.key) throw new Error("usage: npm run retry -- <key> [--attempts N] [--max-lines N] [--budget USD] [--note text]");
  return parsed;
}

/** Drop Omega checkpoints/journals left by the previous attempt cycle for this key. */
function clearAttemptState(config, shiftId, key) {
  const safe = key.replaceAll(/[^\w-]/g, "_");
  for (const sub of ["checkpoints", "journal"]) {
    const dir = join(config.stateDir, "shifts", shiftId, sub);
    let files = [];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (name.startsWith(`${safe}.a`) && name.endsWith(".json")) rmSync(join(dir, name), { force: true });
    }
  }
}

/** Appending finding.requeued changes the log: drop the old attestation and unseal the old report. */
function invalidatePreviousAudit(config, shiftId) {
  rmSync(join(config.runsDir, `${shiftId}.audit.json`), { force: true });
  const htmlFile = join(config.runsDir, `${shiftId}.report.html`);
  if (!existsSync(htmlFile)) return;
  const html = readFileSync(htmlFile, "utf8");
  const unsealed = html.replace(/<p class="audit-seal" id="audit-seal">[\s\S]*?<\/p>/, auditSealHtml(null));
  if (unsealed !== html) writeFileSync(htmlFile, unsealed);
}

/** Put a finished failed/skipped/reverted key back in its shift's queue, keeping its past in retryHistory. */
export function requeueForRetry(config, key, options = {}, { now = new Date() } = {}) {
  const lock = activeLock(config.stateDir);
  if (lock) throw new Error(`a shift is already running (pid ${lock.pid}); stop it before retrying`);
  const ledger = readJson(config.ledgerFile);
  if (!ledger?.findings) throw new Error("no shift ledger in state; run a shift first");
  const position = (ledger.queue ?? []).findIndex((item) => item.key === key) + 1;
  if (!position) throw new Error(`unknown key ${key}: not in the current shift queue`);
  const entry = ledger.findings[key] ?? {};
  if (!RETRYABLE.has(entry.status)) {
    const why = entry.status === "pr_opened" ? " (it already has a draft PR)" : "";
    throw new Error(`${key} is ${entry.status ?? "unfinished"}; only failed, skipped or reverted entries can be retried${why}`);
  }
  const previous = {
    status: entry.status,
    reason: entry.reason ?? null,
    attempts: entry.attempts ?? 0,
    costUsd: entry.costUsd ?? 0,
    rejections: Array.isArray(entry.rejections) ? entry.rejections : [],
    finishedAt: entry.finishedAt ?? null,
    at: now.toISOString(),
    ...(options.note ? { note: options.note } : {})
  };
  const next = { ...entry };
  for (const field of CLEARED_FIELDS) delete next[field];
  next.retryHistory = [...(Array.isArray(entry.retryHistory) ? entry.retryHistory : []), previous];
  next.retryCount = (Number(entry.retryCount) || 0) + 1;
  next.requeuedAt = now.toISOString();
  next.status = "ranked";
  next.attempts = 1;
  next.costUsd = 0;
  ledger.findings[key] = next;
  const reopened = Boolean(ledger.finishedAt);
  ledger.finishedAt = null;
  delete ledger.stoppedReason;
  const hours = Number(config.maxHours) > 0 ? Number(config.maxHours) : 10;
  ledger.deadline = new Date(now.getTime() + hours * HOUR).toISOString();
  ledger.dutyUntil = now.toISOString();
  writeJsonAtomic(config.ledgerFile, ledger);
  clearAttemptState(config, ledger.shiftId, key);

  const log = createRunLog(config.runsDir, ledger.shiftId, { echo: false, secrets: [config.sonar?.token] });
  const prior = previous.reason ? `: ${String(previous.reason).slice(0, 120)}` : "";
  const message = `requeued ${key} for retry (was ${previous.status}${prior})`;
  log.log("finding.requeued", { agent: "operator", key, position, from: previous.status, attempt: previous.attempts, reason: previous.reason, note: options.note || undefined, message });
  invalidatePreviousAudit(config, ledger.shiftId);
  return { key, ledger, previous, position, reopenedShift: reopened };
}

/** Requeue one key and run the shift again with the requested overrides (fresh attempts/rejections). */
export async function retryFinding(config, args, { project, unit, runShiftFn = runShift } = {}) {
  const requeued = requeueForRetry(config, args.key, { note: args.note });
  const runConfig = {
    ...config,
    maxAttempts: args.attempts ?? config.maxAttempts,
    maxSourceDiffLines: args.maxLines ?? config.maxSourceDiffLines,
    maxUsdPerFinding: args.budget ?? config.maxUsdPerFinding,
    dutyHours: 0
  };
  await runShiftFn(runConfig);
  const ledger = readJson(config.ledgerFile);
  const entry = ledger?.findings?.[args.key] ?? {};
  return {
    key: args.key,
    project: project ?? "Shift",
    unit: unit ?? "finding",
    previous: requeued.previous,
    status: entry.status ?? "unknown",
    attempts: entry.attempts ?? 0,
    costUsd: Number(entry.costUsd) || 0,
    reason: entry.reason ?? "",
    strategy: entry.strategy ?? "",
    prUrl: entry.pr?.url ?? entry.result?.url ?? "",
    overrides: { attempts: runConfig.maxAttempts, maxLines: runConfig.maxSourceDiffLines, budget: runConfig.maxUsdPerFinding }
  };
}

export function renderRetryResult(result) {
  const prev = result.previous;
  const priorReason = prev.reason ? ` — ${String(prev.reason).slice(0, 160)}` : "";
  const strategyPart = result.strategy ? ` · strategy ${result.strategy}` : "";
  const lines = [
    `${result.project} retry · ${result.key}`,
    `Was: ${prev.status} · ${prev.attempts} attempt${prev.attempts === 1 ? "" : "s"} · $${Number(prev.costUsd || 0).toFixed(2)}${priorReason}`,
    `Now: ${result.status} · ${result.attempts} attempt${result.attempts === 1 ? "" : "s"} · $${result.costUsd.toFixed(2)}${strategyPart}`,
    `Caps for the retry: ${result.overrides.attempts} attempts · ${result.overrides.maxLines} changed source lines · $${result.overrides.budget} per ${result.unit}`
  ];
  if (result.reason) lines.push(`Reason: ${result.reason}`);
  if (result.prUrl) lines.push(`PR: ${result.prUrl}`);
  return lines.join("\n");
}
