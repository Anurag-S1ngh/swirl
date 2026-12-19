import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { writeMorningReport } from "./agents/scribe.js";
import { readJson } from "./store.js";

export function parseReportArgs(argv) {
  const parsed = { json: false };
  for (const arg of argv) {
    if (arg === "--json") parsed.json = true;
    else if (arg.startsWith("--")) throw new Error(`unknown flag ${arg}`);
    else throw new Error(`unexpected argument ${arg}: report regenerates the current ledger's shift only`);
  }
  return parsed;
}

/**
 * Rebuild the current shift's HTML + Markdown reports from its ledger and run log without calling
 * a model or a webhook. The old audit attestation is removed and the report footer starts unsealed.
 */
export async function regenerateReport(config, { project } = {}) {
  const ledger = readJson(config.ledgerFile);
  if (!ledger?.shiftId) throw new Error("no shift ledger in state; run a shift first");
  const logFile = join(config.runsDir, `${ledger.shiftId}.jsonl`);
  if (!existsSync(logFile)) throw new Error(`run log ${ledger.shiftId}.jsonl is missing from ${config.runsDir}; cannot regenerate its report`);
  const options = project ? { project } : undefined;
  const report = await writeMorningReport({ ...config, mode: "stub", webhookUrl: null }, ledger, logFile, options);
  return { project: project?.name ?? "", shiftId: ledger.shiftId, logFile, markdownFile: report.markdownFile, htmlFile: report.htmlFile };
}

export function renderReportResult(result) {
  const rel = (file) => relative(process.cwd(), file) || file;
  const prefix = result.project ? result.project + " " : "";
  return [
    `${prefix}report regenerated · ${result.shiftId}`,
    `  HTML: ${rel(result.htmlFile)}`,
    `  Markdown: ${rel(result.markdownFile)}`,
    "  Deterministic render (no model call). Old audit attestation removed — run `npm run audit -- --write` then `npm run index` to re-seal."
  ].join("\n");
}
