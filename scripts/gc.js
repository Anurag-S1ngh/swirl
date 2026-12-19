#!/usr/bin/env node
/**
 * Clean local leftovers from finished/crashed shifts:
 *   npm run gc [-- --dry-run] [-- --json]
 * Removes git worktrees and leftover dirs under .state/worktrees, scanner/coverage/PR-body caches,
 * checkpoint/journal dirs of finished shifts (keeping an unfinished shift's state), and a stale lock.
 * Never touches the ledger, run logs, reports, the SonarQube baseline or PAUSE/STOP sentinels.
 * Refuses to run while a shift is alive; `--dry-run` only lists.
 */
import { PROJECT } from "../src/agents/scribe.js";
import { loadConfig } from "../src/config.js";
import { renderGc, runGc } from "../src/gc.js";

const flags = new Set(process.argv.slice(2));
const out = await runGc(loadConfig(), { dryRun: flags.has("--dry-run") });
console.log(flags.has("--json") ? JSON.stringify(out, null, 2) : renderGc(out, PROJECT.name));
if (out.result?.errors?.length) process.exitCode = 1;
