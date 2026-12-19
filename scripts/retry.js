#!/usr/bin/env node
/**
 * Retry failed / skipped / reverted findings in the current shift ledger:
 *   npm run retry -- <key...> | --failed | --skipped | --reverted
 *     [--key k1,k2] [--attempts N] [--max-lines N] [--budget USD] [--strategy slug] [--note text]
 * Keeps each old attempt summary in retryHistory, logs `finding.requeued`, resumes the shift once
 * for all selected keys with fresh attempts/rejections and the requested caps/strategy, then
 * rewrites the report. A live shift must be stopped first (`npm run stop`).
 */
import { PROJECT } from "../src/agents/scribe.js";
import { loadConfig } from "../src/config.js";
import { parseRetryArgs, renderRetryResults, retryFindings } from "../src/retry.js";

const args = parseRetryArgs(process.argv.slice(2));
const config = loadConfig();
const results = await retryFindings(config, args, { project: PROJECT.name, unit: PROJECT.unit, allowedStrategies: PROJECT.strategies });
console.log(renderRetryResults(results));
