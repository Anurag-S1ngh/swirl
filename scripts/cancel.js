#!/usr/bin/env node
/**
 * Park unfinished findings/targets as skipped without opening a PR:
 *   npm run cancel -- <key...> [--reason text]
 * Logs finding.skipped (agent operator), invalidates the old audit seal and keeps the ledger
 * resumable. A live shift must be stopped first; the live dashboard's Skip button covers running shifts.
 */
import { PROJECT } from "../src/agents/scribe.js";
import { cancelFinding, parseCancelArgs, renderCancelResults } from "../src/cancel.js";
import { loadConfig } from "../src/config.js";

const args = parseCancelArgs(process.argv.slice(2));
const config = loadConfig();
const results = args.keys.map((key) => cancelFinding(config, key, { reason: args.reason }));
console.log(renderCancelResults(results, PROJECT.name));
