#!/usr/bin/env node
/**
 * Read-only integrity audit of a shift: `npm run audit [-- <shiftId>] [-- --offline] [-- --json]`.
 * Cross-checks the run log, ledger, written report (fingerprint + PR cards/links), GitHub draft
 * PRs and SonarQube (finding gone on the PR branch, gate OK on the gate branch). Exit code 1 if
 * any hard check fails; warnings (e.g. a human merged a draft after the report) still pass.
 */
import { PROJECT } from "../src/agents/scribe.js";
import { renderAudit, runAudit } from "../src/audit.js";
import { loadConfig } from "../src/config.js";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const offline = args.includes("--offline");
const shiftId = args.find((arg) => !arg.startsWith("--"));
const config = loadConfig();

try {
  const report = await runAudit(config, { shiftId, offline, project: PROJECT.name });
  console.log(asJson ? JSON.stringify(report, null, 2) : renderAudit(report));
  if (!report.ok) process.exitCode = 1;
} catch (error) {
  console.error(`audit failed: ${error?.message ?? error}`);
  process.exitCode = 1;
}
