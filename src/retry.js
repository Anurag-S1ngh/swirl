import { requeueForRetry } from "./requeue.js";
import { runShift } from "./shift.js";
import { readJson } from "./store.js";

export { RETRYABLE, requeueForRetry } from "./requeue.js";

const VALUE_FLAGS = { "--attempts": "attempts", "--max-lines": "maxLines", "--budget": "budget", "--note": "note", "--strategy": "strategy" };
const FILTER_FLAGS = { "--failed": "failed", "--skipped": "skipped", "--reverted": "reverted" };
const STRATEGY_SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;

function positive(flag, raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} must be a positive number, got "${raw}"`);
  return n;
}

function addKeys(parsed, raw) {
  const keys = String(raw).split(",").map((key) => key.trim()).filter(Boolean);
  for (const key of keys) if (!parsed.keys.includes(key)) parsed.keys.push(key);
}

function readValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
  return value;
}

/**
 * Parse retry selectors and overrides:
 *   <key...> | --key <k1,k2> | --failed | --skipped | --reverted
 *   [--attempts N] [--max-lines N] [--budget USD] [--strategy slug] [--note text]
 */
export function parseRetryArgs(argv) {
  const parsed = { keys: [], attempts: null, maxLines: null, budget: null, note: "", strategy: "", failed: false, skipped: false, reverted: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.hasOwn(FILTER_FLAGS, arg)) {
      parsed[FILTER_FLAGS[arg]] = true;
    } else if (arg === "--key") {
      addKeys(parsed, readValue(argv, i, arg));
      i += 1;
    } else if (Object.hasOwn(VALUE_FLAGS, arg)) {
      const raw = readValue(argv, i, arg);
      const field = VALUE_FLAGS[arg];
      if (field === "note" || field === "strategy") parsed[field] = raw;
      else parsed[field] = positive(arg, raw);
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      addKeys(parsed, arg);
    }
  }
  const hasFilter = parsed.failed || parsed.skipped || parsed.reverted;
  if (!parsed.keys.length && !hasFilter) {
    throw new Error("usage: npm run retry -- <key...> | --failed | --skipped | --reverted [--key k1,k2] [--attempts N] [--max-lines N] [--budget USD] [--strategy slug] [--note text]");
  }
  if (parsed.strategy && !STRATEGY_SLUG.test(parsed.strategy)) throw new Error(`--strategy must be a lowercase slug like "log-and-continue", got "${parsed.strategy}"`);
  return parsed;
}

/** Keys selected by explicit arguments plus status filters, in queue order. */
export function selectRetryKeys(ledger, args) {
  const wanted = new Set([args.failed && "failed", args.skipped && "skipped", args.reverted && "reverted"].filter(Boolean));
  const queue = Array.isArray(ledger.queue) ? ledger.queue : [];
  const findings = ledger.findings ?? {};
  const selected = new Set(args.keys ?? []);
  for (const item of queue) {
    if (wanted.has(findings[item.key]?.status)) selected.add(item.key);
  }
  const order = queue.map((item) => item.key);
  return [...selected].sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

/**
 * Requeue every selected key with the requested caps, resume the shift once, and report each
 * key's new outcome. A single key behaves exactly like the original one-key retry.
 */
export async function retryFindings(config, args, { project, unit, runShiftFn = runShift, allowedStrategies = [] } = {}) {
  if (args.strategy && allowedStrategies?.length && !allowedStrategies.includes(args.strategy)) {
    throw new Error(`--strategy must be one of: ${allowedStrategies.join(", ")}`);
  }
  const ledger = readJson(config.ledgerFile);
  if (!ledger?.findings) throw new Error("no shift ledger in state; run a shift first");
  const keys = selectRetryKeys(ledger, args);
  if (!keys.length) throw new Error("no matching entries to retry (only failed, skipped or reverted entries can be retried)");
  const requeued = keys.map((key) => requeueForRetry(config, key, { note: args.note }));
  const strategy = args.strategy || undefined;
  const runConfig = {
    ...config,
    maxAttempts: args.attempts ?? config.maxAttempts,
    maxSourceDiffLines: args.maxLines ?? config.maxSourceDiffLines,
    maxUsdPerFinding: args.budget ?? config.maxUsdPerFinding,
    dutyHours: 0,
    ...(strategy ? { strategyOverride: strategy } : {})
  };
  await runShiftFn(runConfig);
  const after = readJson(config.ledgerFile);
  const entries = after?.findings ?? {};
  return keys.map((key, index) => {
    const entry = entries[key] ?? {};
    return {
      key,
      project: project ?? "Shift",
      unit: unit ?? "finding",
      previous: requeued[index].previous,
      status: entry.status ?? "unknown",
      attempts: entry.attempts ?? 0,
      costUsd: Number(entry.costUsd) || 0,
      reason: entry.reason ?? "",
      strategy: entry.strategy ?? "",
      prUrl: entry.pr?.url ?? entry.result?.url ?? "",
      overrides: { attempts: runConfig.maxAttempts, maxLines: runConfig.maxSourceDiffLines, budget: runConfig.maxUsdPerFinding, strategy: strategy ?? "" }
    };
  });
}

/** Requeue one key and run the shift again with the requested overrides (fresh attempts/rejections). */
export async function retryFinding(config, args, options = {}) {
  const results = await retryFindings(config, args, options);
  return results[0];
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

export function renderRetryResults(results) {
  if (results.length === 1) return renderRetryResult(results[0]);
  const first = results[0];
  const lines = [`${first.project} retry · ${results.length} ${first.unit}s`];
  for (const result of results) {
    const prevReason = result.previous.reason ? ` — ${String(result.previous.reason).slice(0, 100)}` : "";
    const strategyPart = result.strategy ? ` · strategy ${result.strategy}` : "";
    lines.push(`  ${result.key}: ${result.previous.status} → ${result.status} · ${result.attempts} attempt${result.attempts === 1 ? "" : "s"} · $${result.costUsd.toFixed(2)}${strategyPart}${prevReason}`);
    if (result.reason) lines.push(`      reason: ${result.reason}`);
  }
  const caps = first.overrides;
  const strategyCap = caps.strategy ? ` · strategy ${caps.strategy}` : "";
  lines.push(`Caps for the retry: ${caps.attempts} attempts · ${caps.maxLines} changed source lines · $${caps.budget} per ${first.unit}${strategyCap}`);
  return lines.join("\n");
}
