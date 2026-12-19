const round2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
const usd = (n) => `$${(Number(n) || 0).toFixed(2)}`;

function mean(values) {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function groupCosts(rows, bucketOf) {
  const groups = new Map();
  for (const row of rows) {
    const bucket = bucketOf(row);
    const group = groups.get(bucket) ?? { bucket, count: 0, costUsd: 0 };
    group.count += 1;
    group.costUsd += row.costUsd;
    groups.set(bucket, group);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, costUsd: round2(group.costUsd) }))
    .sort((a, b) => b.costUsd - a.costUsd || Number.parseInt(a.bucket, 10) - Number.parseInt(b.bucket, 10) || a.bucket.localeCompare(b.bucket));
}

function attemptsBucket(attempts) {
  if (attempts <= 0) return "0 attempts";
  if (attempts >= 3) return "3+ attempts";
  return `${attempts} attempt${attempts === 1 ? "" : "s"}`;
}

function costRows(queue, findings) {
  return queue.map((item) => {
    const entry = findings[item.key] ?? {};
    return {
      key: item.key,
      file: item.file ?? "",
      line: item.line ?? null,
      rule: item.rule ?? "",
      status: entry.status ?? "unfinished",
      attempts: Number(entry.attempts) || 0,
      costUsd: round2(entry.costUsd),
      strategy: entry.strategy ?? "—"
    };
  });
}

/** Spend breakdown for the current shift ledger: totals, budget, outcomes, attempts, strategies, top spenders. */
export function buildCostReport(ledger, config = {}) {
  if (!ledger || !ledger.findings) return { ok: false, error: "No shift ledger in state yet — run a shift first." };
  const queue = Array.isArray(ledger.queue) ? ledger.queue : [];
  const rows = costRows(queue, ledger.findings);
  const sumFindingsUsd = round2(rows.reduce((sum, row) => sum + row.costUsd, 0));
  const totalUsd = round2(Number.isFinite(Number(ledger.costUsd)) ? Number(ledger.costUsd) : sumFindingsUsd);
  const budgetUsd = Number(ledger.budgets?.maxUsdPerShift ?? config.maxUsdPerShift) || 0;
  const prs = rows.filter((row) => row.status === "pr_opened");
  const costs = rows.map((row) => row.costUsd).filter((cost) => cost > 0);
  const top = rows
    .slice()
    .sort((a, b) => b.costUsd - a.costUsd || a.file.localeCompare(b.file))
    .slice(0, 5);
  return {
    ok: true,
    shiftId: ledger.shiftId ?? "",
    mode: ledger.mode ?? "",
    finishedAt: ledger.finishedAt ?? null,
    totalUsd,
    sumFindingsUsd,
    unattributedUsd: round2(Math.max(0, totalUsd - sumFindingsUsd)),
    budgetUsd,
    remainingUsd: budgetUsd ? round2(Math.max(0, budgetUsd - totalUsd)) : null,
    spentPct: budgetUsd ? Math.round((totalUsd / budgetUsd) * 100) : null,
    findingsCount: rows.length,
    prCount: prs.length,
    costPerPrUsd: prs.length ? round2(totalUsd / prs.length) : null,
    avgUsd: round2(mean(costs)),
    medianUsd: round2(median(costs)),
    maxUsd: round2(costs.length ? Math.max(...costs) : 0),
    outcomes: groupCosts(rows, (row) => row.status),
    byAttempts: groupCosts(rows, (row) => attemptsBucket(row.attempts)),
    byStrategy: groupCosts(rows, (row) => row.strategy),
    top,
    rows
  };
}

function totalLine(report) {
  let head = `Total ${usd(report.totalUsd)}`;
  const bits = [];
  if (report.budgetUsd) {
    head += ` of ${usd(report.budgetUsd)} cap (${report.spentPct}%)`;
    bits.push(`${usd(report.remainingUsd)} left`);
  }
  if (report.prCount) bits.push(`${usd(report.costPerPrUsd)} per PR (${report.prCount} PR${report.prCount === 1 ? "" : "s"})`);
  return [head, ...bits].join(" · ");
}

function groupLines(groups, unit) {
  return groups.map((group) => {
    const avg = group.count ? usd(group.costUsd / group.count) : "$0.00";
    return `  ${group.bucket.padEnd(18)} ${String(group.count).padStart(3)} ${unit}${group.count === 1 ? " " : "s"}  ${usd(group.costUsd).padStart(8)}  (${avg} avg)`;
  });
}

function topLines(report) {
  return report.top.map((row, index) => {
    const linePart = row.line != null ? `:${row.line}` : "";
    const loc = `${row.file}${linePart}`;
    const strategyPart = row.strategy === "—" ? "" : ` · ${row.strategy}`;
    const attempts = `${row.attempts} attempt${row.attempts === 1 ? "" : "s"}`;
    return `  ${index + 1}. ${usd(row.costUsd).padStart(7)}  ${row.key}  ${loc}  ${row.status} · ${attempts}${strategyPart}`;
  });
}

export function renderCost(report, projectName = "Shift", unit = "finding") {
  if (!report.ok) return report.error;
  const finishedPart = report.finishedAt ? " · finished" : "";
  const heading = `${projectName} cost · ${report.shiftId} · ${report.mode}${finishedPart}`;
  const spread = `Spread per ${unit}: median ${usd(report.medianUsd)} · avg ${usd(report.avgUsd)} · max ${usd(report.maxUsd)} · ${usd(report.unattributedUsd)} unattributed (earlier attempts / Scribe)`;
  const blocks = [
    [heading, totalLine(report)],
    [spread],
    ["", "Outcomes:", ...groupLines(report.outcomes, unit)],
    ["", "By attempts:", ...groupLines(report.byAttempts, unit)],
    ["", "By strategy:", ...groupLines(report.byStrategy, unit)]
  ];
  if (report.top.length) blocks.push(["", "Top spenders:", ...topLines(report)]);
  return blocks.flat().join("\n");
}
