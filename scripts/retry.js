#!/usr/bin/env node
/**
 * Retry one failed / skipped / reverted finding in the current shift ledger:
 *   npm run retry -- <key> [--attempts N] [--max-lines N] [--budget USD] [--note text]
 * Keeps the old attempt summary in retryHistory, logs `finding.requeued`, resumes the shift for
 * that key with fresh attempts/rejections and the requested guard/budget caps, then rewrites the
 * report. A live shift must be stopped first (`npm run stop`); paused sentinels are respected.
 */
import { PROJECT } from "../src/agents/scribe.js";
import { loadConfig } from "../src/config.js";
import { parseRetryArgs, renderRetryResult, retryFinding } from "../src/retry.js";

const args = parseRetryArgs(process.argv.slice(2));
const config = loadConfig();
const result = await retryFinding(config, args, { project: PROJECT.name, unit: PROJECT.unit });
console.log(renderRetryResult(result));
