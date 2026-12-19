import { activeLock } from "./control.js";
import { invalidatePreviousAudit } from "./requeue.js";
import { createRunLog } from "./runlog.js";
import { readJson, writeJsonAtomic } from "./store.js";

const FINISHED = new Set(["pr_opened", "skipped", "failed", "reverted"]);

function addCancelKeys(keys, raw) {
  for (const key of raw.split(",").map((item) => item.trim()).filter(Boolean)) {
    if (!keys.includes(key)) keys.push(key);
  }
}

function cancelValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
  return value;
}

/** Parse `<key...> [--reason text]`. */
export function parseCancelArgs(argv) {
  const parsed = { keys: [], reason: "cancelled by operator" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--reason") {
      parsed.reason = cancelValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      addCancelKeys(parsed.keys, arg);
    }
  }
  if (!parsed.keys.length) throw new Error("usage: npm run cancel -- <key...> [--reason text]");
  return parsed;
}

/** Park one unfinished key as skipped by an operator (no PR is opened, the shift stays resumable). */
export function cancelFinding(config, key, { reason = "cancelled by operator", now = new Date() } = {}) {
  const lock = activeLock(config.stateDir);
  if (lock) throw new Error(`a shift is already running (pid ${lock.pid}); stop it before cancelling (or use the live dashboard)`);
  const ledger = readJson(config.ledgerFile);
  if (!ledger?.findings) throw new Error("no shift ledger in state; run a shift first");
  const position = (ledger.queue ?? []).findIndex((item) => item.key === key) + 1;
  if (!position) throw new Error(`unknown key ${key}: not in the current shift queue`);
  const entry = ledger.findings[key] ?? {};
  if (FINISHED.has(entry.status)) {
    const hint = entry.status === "pr_opened" ? " (close its draft PR on GitHub instead)" : "";
    throw new Error(`${key} is already ${entry.status}; only unfinished entries can be cancelled${hint}`);
  }
  const previous = { status: entry.status ?? "ranked", attempts: entry.attempts ?? 0, reason: entry.reason ?? null };
  ledger.findings[key] = {
    ...entry,
    status: "skipped",
    reason,
    cancelled: true,
    cancelledAt: now.toISOString(),
    finishedAt: now.toISOString()
  };
  writeJsonAtomic(config.ledgerFile, ledger);
  const log = createRunLog(config.runsDir, ledger.shiftId, { echo: false, secrets: [config.sonar?.token] });
  log.log("finding.skipped", { agent: "operator", key, position, reason, cancelled: true, message: `cancelled ${key}: ${reason}` });
  invalidatePreviousAudit(config, ledger.shiftId);
  return { key, ledger, previous, position, reason };
}

export function renderCancelResults(results, project = "Shift") {
  const unit = results.length === 1 ? "key" : "keys";
  const lines = [`${project} cancel · ${results.length} ${unit}`];
  for (const result of results) {
    lines.push(`  ${result.key}: was ${result.previous.status} → skipped — ${result.reason}`);
  }
  return lines.join("\n");
}
