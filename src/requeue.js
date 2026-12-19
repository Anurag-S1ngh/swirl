import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activeLock, dequeueKey, SKIP_FILE } from "./control.js";
import { auditSealHtml } from "./report.js";
import { createRunLog } from "./runlog.js";
import { readJson, writeJsonAtomic } from "./store.js";

const HOUR = 3_600_000;

/** Statuses an operator may requeue for another try; pr_opened already has a draft PR. */
export const RETRYABLE = new Set(["failed", "skipped", "reverted"]);

/** Per-finding fields cleared when a retry starts a fresh cycle (rejections live on in retryHistory). */
const CLEARED_FIELDS = [
  "finishedAt", "reason", "result", "evidence", "tests", "sonar", "rejections", "lastRejection", "feedback",
  "tirionSessionId", "tirionSessionCostUsd", "lastCommit", "lastStep", "lastError", "infraRetries", "strategy", "summary",
  "pinnerSessionId", "pinnerSessionCostUsd", "lastPinCommit", "pinCases", "pinCasesClaimed", "branchesCovered", "pinsCommit",
  "surgeonSessionId", "surgeonSessionCostUsd", "refactorCommits", "pr", "cancelledAt"
];

/** Drop Omega checkpoints/journals left by the previous attempt cycle for this key. */
export function clearAttemptState(config, shiftId, key) {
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

/** Appending a control event changes the log: drop the old attestation and unseal the old report. */
export function invalidatePreviousAudit(config, shiftId) {
  rmSync(join(config.runsDir, `${shiftId}.audit.json`), { force: true });
  const htmlFile = join(config.runsDir, `${shiftId}.report.html`);
  if (!existsSync(htmlFile)) return;
  const html = readFileSync(htmlFile, "utf8");
  const unsealed = html.replace(/<p class="audit-seal" id="audit-seal">[\s\S]*?<\/p>/, auditSealHtml(null));
  if (unsealed !== html) writeFileSync(htmlFile, unsealed);
}

/**
 * Mutate a ledger in memory: put a finished failed/skipped/reverted key back in the queue, keeping
 * its past in retryHistory and reopening the shift. Shared by the CLI and the live dashboard, which
 * applies the same reset to the running shift's own ledger object.
 */
export function resetEntryForRetry(ledger, key, options = {}, { now = new Date(), maxHours = 10 } = {}) {
  const position = (ledger.queue ?? []).findIndex((item) => item.key === key) + 1;
  if (!position) throw new Error(`unknown key ${key}: not in the current shift queue`);
  const entry = ledger.findings?.[key] ?? {};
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
  ledger.consecutiveFailures = 0;
  const hours = Number(maxHours) > 0 ? Number(maxHours) : 10;
  ledger.deadline = new Date(now.getTime() + hours * HOUR).toISOString();
  ledger.dutyUntil = now.toISOString();
  return { key, previous, position, reopenedShift: reopened };
}

/** Put a finished failed/skipped/reverted key back in its shift's queue, keeping its past in retryHistory. */
export function requeueForRetry(config, key, options = {}, { now = new Date() } = {}) {
  const lock = activeLock(config.stateDir);
  if (lock) throw new Error(`a shift is already running (pid ${lock.pid}); stop it before retrying`);
  const ledger = readJson(config.ledgerFile);
  if (!ledger?.findings) throw new Error("no shift ledger in state; run a shift first");
  const result = resetEntryForRetry(ledger, key, options, { now, maxHours: config.maxHours });
  writeJsonAtomic(config.ledgerFile, ledger);
  clearAttemptState(config, ledger.shiftId, key);
  dequeueKey(config.stateDir, SKIP_FILE, key);
  const log = createRunLog(config.runsDir, ledger.shiftId, { echo: false, secrets: [config.sonar?.token] });
  const prior = result.previous.reason ? `: ${String(result.previous.reason).slice(0, 120)}` : "";
  const message = `requeued ${key} for retry (was ${result.previous.status}${prior})`;
  log.log("finding.requeued", {
    agent: "operator",
    key,
    position: result.position,
    from: result.previous.status,
    attempt: result.previous.attempts,
    reason: result.previous.reason,
    note: options.note || undefined,
    message
  });
  invalidatePreviousAudit(config, ledger.shiftId);
  return { key, ledger, previous: result.previous, position: result.position, reopenedShift: result.reopenedShift };
}
