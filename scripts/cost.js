#!/usr/bin/env node
/**
 * Spend breakdown for the current shift ledger: `npm run cost [-- --json]`.
 * Reads .state/ledger.json only; no network or model calls. Shows budget use, cost per PR,
 * outcomes, attempts buckets, strategies, top spenders and any unattributed total.
 */
import { PROJECT } from "../src/agents/scribe.js";
import { loadConfig } from "../src/config.js";
import { buildCostReport, renderCost } from "../src/cost.js";
import { readJson } from "../src/store.js";
import { join } from "node:path";

const flags = new Set(process.argv.slice(2));
const config = loadConfig();
const ledger = readJson(join(config.stateDir, "ledger.json"));
const report = buildCostReport(ledger, config);
console.log(flags.has("--json") ? JSON.stringify(report, null, 2) : renderCost(report, PROJECT.name, PROJECT.unit));
if (!report.ok) process.exitCode = 1;
