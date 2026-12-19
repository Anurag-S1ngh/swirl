#!/usr/bin/env node
/**
 * Read-only integrity audit of a shift:
 *   npm run audit [-- <shiftId>] [-- --all] [-- --offline] [-- --write] [-- --json]
 * Cross-checks the run log, ledger, written report (fingerprint + PR cards/links), GitHub draft
 * PRs and SonarQube (finding gone on the PR branch, gate OK on the gate branch).
 * `--all` audits every shift in runs/; `--write` saves runs/<shiftId>.audit.json and stamps the
 * verdict into the report footer. Exit code 1 if any hard check fails (warnings still pass).
 */
import { PROJECT } from "../src/agents/scribe.js";
import { renderAudit, renderAuditAll, runAudit, runAuditAll, sealShiftReport } from "../src/audit.js";
import { loadConfig } from "../src/config.js";

const argv = process.argv.slice(2);
const flags = new Set(argv);
const asJson = flags.has("--json");
const offline = flags.has("--offline");
const all = flags.has("--all");
const write = flags.has("--write");
const shiftId = argv.find((arg) => !arg.startsWith("--"));
const config = loadConfig();

if (all) {
  const bundle = await runAuditAll(config, { offline, project: PROJECT.name });
  const sealed = write ? bundle.reports.map((report) => sealShiftReport(config, report)) : [];
  if (asJson) console.log(JSON.stringify({ ...bundle, sealed }, null, 2));
  else {
    console.log(renderAuditAll(bundle));
    if (write) console.log(`attestations and report seals written for ${sealed.filter((item) => item.htmlPatched).length} shift(s)`);
  }
  if (!bundle.ok) process.exitCode = 1;
} else {
  const report = await runAudit(config, { shiftId, offline, project: PROJECT.name });
  const sealed = write ? sealShiftReport(config, report) : null;
  if (asJson) console.log(JSON.stringify(sealed ? { ...report, sealed } : report, null, 2));
  else {
    console.log(renderAudit(report));
    if (sealed) console.log(`attestation and report seal written (${sealed.htmlPatched ? "report stamped" : "no HTML report found"})`);
  }
  if (!report.ok) process.exitCode = 1;
}
