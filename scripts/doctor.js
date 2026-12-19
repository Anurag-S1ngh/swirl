#!/usr/bin/env node
/**
 * Preflight for a live night shift: `npm run doctor [-- --json]`.
 * Checks Node, budgets, Tirion, GitHub (auth + fork), SonarQube (token, API, long-lived branch
 * pattern), the target checkout, leftover worktrees, state dir & lock, npx and the webhook.
 * Exit code 0 when nothing failed (warnings allowed), 1 otherwise.
 */
import { PROJECT } from "../src/agents/scribe.js";
import { loadConfig } from "../src/config.js";
import { renderDoctor, runDoctor } from "../src/doctor.js";

const asJson = process.argv.includes("--json");
const config = loadConfig();
const report = await runDoctor(config);
if (asJson) console.log(JSON.stringify(report, null, 2));
else console.log(renderDoctor(report, PROJECT.name));
if (!report.ok) process.exitCode = 1;
