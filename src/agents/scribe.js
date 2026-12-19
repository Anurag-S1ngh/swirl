import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildReport } from "../report.js";
import { parseResult, runTirion } from "../live/tirion.js";

export const PROJECT = { name: "Swirl", tagline: "Overnight agents that stop your app failing silently.", targetRepo: "Anurag-S1ngh/uptime-kuma", unit: "finding", strategies: ["log-and-rethrow", "log-and-continue", "await"] };

export function readEvents(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

/**
 * Scribe: the morning report. Every number comes from the ledger and the run log; the model only
 * writes a short summary and names the scariest swallowed error it fixed. Without a model (stub mode,
 * or the model fails) the report still renders with a factual sentence instead.
 */
function sha256File(file) {
  if (!existsSync(file)) return "";
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** After an event is appended to the run log, refresh the report's HTML fingerprint to the final hash. */
export function syncLogFingerprint(runLogFile, previousSha) {
  const next = sha256File(runLogFile);
  if (!next || !previousSha || next === previousSha) return next;
  const htmlFile = String(runLogFile).replace(/\.jsonl$/, ".report.html");
  if (existsSync(htmlFile)) {
    const html = readFileSync(htmlFile, "utf8");
    writeFileSync(htmlFile, html.split(previousSha).join(next));
  }
  return next;
}

export async function writeMorningReport(config, ledger, runLogFile, { project = PROJECT } = {}) {
  const events = readEvents(runLogFile);
  const logSha256 = sha256File(runLogFile);
  const draft = buildReport({ project: { ...project, targetRepo: config.github?.repo ?? project.targetRepo }, ledger, events, logSha256 });
  let prose = null;
  if (config.mode === "live" && process.env.SWIRL_SCRIBE_PROSE !== "0") {
    prose = await writeProse(config, draft.facts, ledger).catch(() => null);
  }
  const report = prose ? buildReport({ project, ledger, events, prose, logSha256 }) : draft;
  mkdirSync(config.runsDir, { recursive: true });
  // Rewriting the report (finish, stop or retry) invalidates any older audit attestation for this shift.
  rmSync(join(config.runsDir, `${ledger.shiftId}.audit.json`), { force: true });
  const markdownFile = join(config.runsDir, `${ledger.shiftId}.report.md`);
  const htmlFile = join(config.runsDir, `${ledger.shiftId}.report.html`);
  writeFileSync(markdownFile, report.markdown);
  writeFileSync(htmlFile, report.html);
  const delivered = config.webhookUrl ? await deliver(config.webhookUrl, report.markdown).catch((error) => `failed: ${error.message}`) : "no webhook configured";
  return { markdownFile, htmlFile, delivered, facts: report.facts };
}

async function writeProse(config, facts, ledger) {
  // Proofs carry the captured diff (large); the Scribe only needs the numbers and one-line summaries.
  const brief = { ...facts };
  delete brief.proofs;
  delete brief.timeline;
  const fixed = facts.prs.map((p) => {
    const f = ledger.queue.find((q) => q.key === p.key);
    return { key: p.key, file: p.file, line: p.line, rule: p.rule, message: f?.message, strategy: p.strategy, summary: p.summary };
  });
  const prompt = `You are the Scribe on Swirl, an overnight crew of agents that fixes swallowed errors.
Write the human part of this morning's report. Use ONLY the facts below; do not invent numbers.

Facts (JSON):
${JSON.stringify({ ...brief, prs: fixed }, null, 1).slice(0, 12000)}

1. "summary": 2-3 plain sentences for the engineer who reads this over coffee: what got fixed, what needs them, anything odd.
2. "scariest": from the fixed findings, pick the one whose silent failure would hurt users most and say in one or two
   sentences what was silently going wrong (e.g. "notifications that failed to send were dropped without a trace"). Name the file.
Do not use tools. Reply with exactly one line:
SCRIBE_RESULT: {"summary": "...", "scariest": "..."}`;
  const dir = join(config.stateDir, "scribe");
  mkdirSync(dir, { recursive: true });
  const run = await runTirion({ cwd: dir, prompt, timeoutSeconds: 180, maxModelRequests: 3, access: "manual", extraArgs: ["--build-base-model", "claude-haiku-5-5"] });
  const result = parseResult(run.text, "SCRIBE_RESULT:");
  if (!result?.summary) return null;
  return { text: String(result.summary), scariest: result.scariest ? String(result.scariest) : undefined };
}

async function deliver(url, markdown) {
  const content = markdown.length > 1900 ? `${markdown.slice(0, 1880)}\n…(full report in runs/)` : markdown;
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content, text: content }) });
  return response.ok ? "delivered" : `failed: HTTP ${response.status}`;
}
