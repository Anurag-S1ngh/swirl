import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scout } from "./agents/scout.js";
import { openPrBranches } from "./live/github.js";
import { readJson } from "./store.js";

const round2 = (n) => Math.round(n * 100) / 100;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const usd = (n) => (typeof n === "number" && Number.isFinite(n) ? `$${n.toFixed(2)}` : "—");

/** Read-only: fetch (or load) the current findings, ranked by the project's scout/triage. */
function fetchFindings(config) {
  if (config.findingsFile) return Promise.resolve(readJson(config.findingsFile) ?? []);
  return scout(config);
}

/** Average cost and attempts of the findings in a ledger, used for a plan's estimate. */
export function historyFromLedger(ledger) {
  const findings = ledger?.findings ?? {};
  const queue = Array.isArray(ledger?.queue) ? ledger.queue : [];
  const costs = [];
  const attempts = [];
  for (const item of queue) {
    const entry = findings[item.key] ?? {};
    if (typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd) && entry.costUsd > 0) costs.push(entry.costUsd);
    const n = Number(entry.attempts);
    if (Number.isFinite(n) && n > 0) attempts.push(n);
  }
  if (!costs.length) return null;
  const avgCostUsd = costs.reduce((sum, value) => sum + value, 0) / costs.length;
  const avgAttempts = attempts.length ? attempts.reduce((sum, value) => sum + value, 0) / attempts.length : null;
  return { samples: costs.length, avgCostUsd: round2(avgCostUsd), avgAttempts: avgAttempts == null ? null : Math.round(avgAttempts * 10) / 10 };
}

function splitOpenPrs(found, open, prefix) {
  const queue = [];
  const awaitingReview = [];
  for (const finding of found) {
    const url = open.get(`${prefix}/${finding.key}`);
    if (url) awaitingReview.push({ key: finding.key, file: finding.file ?? "", line: finding.line ?? null, url });
    else queue.push(finding);
  }
  return { queue, awaitingReview };
}

function planRow(finding, index, history) {
  const row = {
    position: index + 1,
    key: finding.key,
    file: finding.file ?? "",
    line: finding.line ?? null,
    rule: finding.rule ?? "",
    score: finding.score ?? null,
    reasons: Array.isArray(finding.reasons) ? finding.reasons : [],
    estimateUsd: history ? history.avgCostUsd : null
  };
  if (finding.complexity != null) {
    row.complexity = finding.complexity;
    row.allowed = finding.allowed ?? null;
  }
  return row;
}

/**
 * What the next shift would work on, without spending anything: ranked queue (minus findings
 * whose branch already has an open PR), with a cost estimate from the last shift's ledger when
 * one exists, and honest caps when it does not.
 */
export async function buildPlan(config, { project, unit, openPrs } = {}) {
  const label = project ?? "Shift";
  const itemUnit = unit ?? "finding";
  const found = await fetchFindings(config);
  let open = openPrs;
  if (!open) open = config.mode === "live" ? await openPrBranches(config) : new Map();
  const { queue, awaitingReview } = splitOpenPrs(Array.isArray(found) ? found : [], open, config.scan.branchPrefix);
  const ledger = readJson(config.ledgerFile);
  const history = ledger && ledger.shiftId ? historyFromLedger(ledger) : null;
  const rows = queue.map((finding, index) => planRow(finding, index, history));
  const estimatedTotalUsd = history ? round2(history.avgCostUsd * rows.length) : null;
  const capTotalUsd = round2(Math.min(config.maxUsdPerShift, config.maxUsdPerFinding * config.maxAttempts * rows.length));
  return {
    project: label,
    unit: itemUnit,
    mode: config.mode,
    generatedAt: new Date().toISOString(),
    branchPrefix: config.scan.branchPrefix,
    queued: rows.length,
    awaitingReview,
    rows,
    history,
    estimatedTotalUsd,
    capTotalUsd,
    budgetUsd: config.maxUsdPerShift,
    maxFindings: config.maxFindings
  };
}

function where(row) {
  return `${row.file}${row.line != null ? `:${row.line}` : ""}`;
}

function ruleLabel(row) {
  if (row.complexity == null) return row.rule || "—";
  const allowed = row.allowed == null ? "" : ` → ≤${row.allowed}`;
  return `${row.rule || "—"} (CC ${row.complexity}${allowed})`;
}

function estimateLine(plan) {
  if (plan.history) {
    const attempts = plan.history.avgAttempts == null ? "" : `, ${plan.history.avgAttempts} attempts avg`;
    return `Estimate: ${usd(plan.estimatedTotalUsd)} total (~${usd(plan.history.avgCostUsd)}/${plan.unit} from ${plural(plan.history.samples, "finished " + plan.unit)} in the last ledger${attempts}) · shift cap ${usd(plan.budgetUsd)}`;
  }
  return `Estimate: no cost history yet — hard upper bound ${usd(plan.capTotalUsd)} for this queue · shift cap ${usd(plan.budgetUsd)}`;
}

export function renderPlan(plan) {
  const lines = [];
  const review = plan.awaitingReview.length;
  const reviewNote = review ? ` · ${review} already awaiting review` : "";
  lines.push(`${plan.project} plan · ${plan.mode} · ${plural(plan.queued, plan.unit)} to work${reviewNote}`);
  lines.push(estimateLine(plan));
  if (!plan.rows.length) {
    lines.push("Nothing to work: the queue is empty.");
  } else {
    lines.push("");
    lines.push(["#", "KEY", "LOCATION", "RULE", "SCORE", "EST.", "WHY"].map((h, i) => h.padEnd([3, 20, 44, 22, 5, 7, 0][i])).join(" ").trimEnd());
    for (const row of plan.rows) {
      const cells = [String(row.position), row.key, where(row), ruleLabel(row), String(row.score ?? "—"), usd(row.estimateUsd), row.reasons.join(", ")];
      lines.push(cells.map((c, i) => c.padEnd([3, 20, 44, 22, 5, 7, 0][i])).join(" ").trimEnd());
    }
    lines.push("");
    const cap = plan.maxFindings > 0 ? `maxFindings ${plan.maxFindings}` : "no maxFindings cap";
    lines.push(`${plural(plan.queued, plan.unit)} in queue · ${usd(plan.budgetUsd)} shift cap · ${cap}`);
  }
  if (review) {
    lines.push("");
    lines.push(`Already awaiting review (${review}) — open PR already exists for ${plan.branchPrefix}/*:`);
    for (const item of plan.awaitingReview) lines.push(`- ${where(item)} (${item.key}) ${item.url}`);
  }
  return lines.join("\n");
}

const mdCell = (value) => String(value ?? "").replaceAll("|", "\\|");

export function renderPlanMarkdown(plan) {
  const lines = [`# ${plan.project} night plan`, ""];
  const review = plan.awaitingReview.length;
  lines.push(`Generated ${plan.generatedAt} · mode ${plan.mode} · ${plural(plan.queued, plan.unit)} to work · ${review} already awaiting review`);
  lines.push("");
  lines.push(estimateLine(plan));
  lines.push("");
  if (plan.rows.length) {
    lines.push(`| # | Key | Location | Rule | Priority | Est. | Why |`);
    lines.push(`| --- | --- | --- | --- | --- | --- | --- |`);
    for (const row of plan.rows) {
      lines.push(`| ${row.position} | \`${mdCell(row.key)}\` | \`${mdCell(where(row))}\` | \`${mdCell(ruleLabel(row))}\` | ${row.score ?? "—"} | ${usd(row.estimateUsd)} | ${mdCell(row.reasons.join(", "))} |`);
    }
  } else {
    lines.push("Nothing to work: the queue is empty.");
  }
  if (review) {
    lines.push("", `## Already awaiting review (${review})`, "");
    for (const item of plan.awaitingReview) lines.push(`- \`${where(item)}\` — \`${item.key}\` — ${item.url}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Write the plan to runs/plan.md (created if missing). */
export function writePlanFile(config, plan) {
  mkdirSync(config.runsDir, { recursive: true });
  const file = join(config.runsDir, "plan.md");
  writeFileSync(file, renderPlanMarkdown(plan));
  return file;
}
