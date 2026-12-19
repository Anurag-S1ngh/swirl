#!/usr/bin/env node
/**
 * Regenerate the current shift's morning report from its ledger and run log:
 *   npm run report [-- --json]
 * Deterministic renderer only (no model call, no webhook delivery). Rewriting the report removes
 * the old audit attestation and starts with the "Audit: not run yet" seal; run
 * `npm run audit -- --write` (and `npm run index`) afterwards to re-seal and refresh history.
 */
import { PROJECT } from "../src/agents/scribe.js";
import { loadConfig } from "../src/config.js";
import { parseReportArgs, regenerateReport, renderReportResult } from "../src/report-cli.js";

const args = parseReportArgs(process.argv.slice(2));
const config = loadConfig();
const result = await regenerateReport(config, { project: PROJECT });
if (args.json) console.log(JSON.stringify(result, null, 2));
else console.log(renderReportResult(result));
