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

const flags = new Set(process.argv.slice(2));
const asJson = flags.has("--json");
const shouldWrite = flags.has("--write");
const config = loadConfig();

try {
  const plan = await buildPlan(config, { project: PROJECT.name, unit: PROJECT.unit });
  if (shouldWrite) {
    writePlanFile(config, plan);
    if (!asJson) console.error("plan written to runs/plan.md");
  }
  console.log(asJson ? JSON.stringify(plan, null, 2) : renderPlan(plan));
} catch (error) {
  console.error(`plan failed: ${error?.message ?? error}`);
  process.exitCode = 1;
}
