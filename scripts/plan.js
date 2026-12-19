#!/usr/bin/env node
/**
 * Read-only dry run: `npm run plan [-- --json] [-- --write]`.
 * Ranks the current findings (SonarQube, or the findings file when set), skips those whose
 * branch already has an open draft PR, estimates cost from the last shift ledger, and prints
 * the queue. `--write` also saves runs/plan.md. Nothing is changed on SonarQube, GitHub or the target.
 */
import { PROJECT } from "../src/agents/scribe.js";
import { loadConfig } from "../src/config.js";
import { buildPlan, renderPlan, writePlanFile } from "../src/plan.js";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const shouldWrite = args.includes("--write");
const config = loadConfig();

try {
  const plan = await buildPlan(config, { project: PROJECT.name, unit: PROJECT.unit });
  if (shouldWrite) {
    const file = writePlanFile(config, plan);
    if (!asJson) console.error(`plan written to ${file}`);
  }
  console.log(asJson ? JSON.stringify(plan, null, 2) : renderPlan(plan));
} catch (error) {
  console.error(`plan failed: ${error?.message ?? error}`);
  process.exitCode = 1;
}
