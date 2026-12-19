#!/usr/bin/env node
/**
 * One-command offline demo (no API keys, no network, real state/runs untouched):
 *   npm run demo                 # fast stub shift -> offline audit + seal -> history index
 *   npm run demo:crash           # kill -9 mid-step -> restart -> resume -> audit + seal
 *   npm run demo -- --open       # also open the morning report in the browser
 *   npm run demo -- --out DIR    # keep artifacts in DIR (default: .demo/night or .demo/crash)
 * Artifacts live under .demo/ by default and can be re-run any time.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROJECT } from "../src/agents/scribe.js";
import { openInBrowser, renderDemoResult, runDemo } from "../src/demo.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const parsed = { crash: false, open: false, json: false, out: null };
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--crash") parsed.crash = true;
  else if (arg === "--open") parsed.open = true;
  else if (arg === "--json") parsed.json = true;
  else if (arg === "--out") {
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error("--out needs a directory");
    parsed.out = value;
    i += 1;
  } else {
    throw new Error(`unknown argument ${arg} (try --crash, --open, --json, --out DIR)`);
  }
}

const out = parsed.out ?? join(".demo", parsed.crash ? "crash" : "night");
try {
  const result = await runDemo({ prefix: "SWIRL", root: ROOT, out, crash: parsed.crash });
  if (parsed.json) console.log(JSON.stringify(result, null, 2));
  else console.log(renderDemoResult(result, PROJECT.name));
  if (parsed.open) openInBrowser(result.reportHtml);
} catch (error) {
  console.error(`Swirl demo failed: ${error?.message ?? error}`);
  process.exitCode = 1;
}
