#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { scout } from "./agents/scout.js";
import { loadConfig } from "./config.js";
import { FINAL_STATUSES, Ledger } from "./ledger.js";
import { createRunLog } from "./runlog.js";
import { readJson } from "./store.js";
import { STEPS, nextStepOf, runFinding } from "./workflow.js";

/**
 * One night shift. Scout ranks the findings once; then each finding goes through its own Omega
 * workflow (Fixer → Gatekeeper). The ledger and per-finding checkpoints make the whole shift
 * restartable: kill it at any moment, start it again, and it carries on where it stopped.
 */
export async function runShift(baseConfig = loadConfig(), { findings: injected } = {}) {
  let config = baseConfig;
  mkdirSync(config.stateDir, { recursive: true });
  const ledger = new Ledger(config.ledgerFile);
  let log;

  if (ledger.exists && !ledger.data.finishedAt) {
    ledger.noteRestart();
    log = createRunLog(config.runsDir, ledger.shiftId).log;
    const next = ledger.pending()[0];
    const done = ledger.queue.length - ledger.pending().length;
    log("shift.resumed", {
      agent: "shift",
      restarts: ledger.data.restarts,
      done,
      total: ledger.queue.length,
      message: next
        ? `Resumed at finding ${done + 1}/${ledger.queue.length} (${next.key}), step=${nextStepOf(config, next.key)}`
        : "Resumed with nothing left to do"
    });
  } else {
    const queue = injected ?? (config.findingsFile ? readJson(config.findingsFile) : await scout(config));
    ledger.start(queue, { mode: config.mode, target: config.targetDir, sonarProject: config.sonar.project });
    log = createRunLog(config.runsDir, ledger.shiftId).log;
    log("shift.started", { agent: "shift", mode: config.mode, total: queue.length, message: `${queue.length} findings queued` });
    log("scout.ranked", { agent: "scout", top: queue.slice(0, 5).map((f) => ({ key: f.key, file: f.file, score: f.score, reasons: f.reasons })) });
  }

  // Checkpoints and the tool journal belong to this shift: a new shift must never inherit
  // "already done" from an old one.
  const shiftDir = join(config.stateDir, "shifts", ledger.shiftId);
  config = { ...config, checkpointDir: join(shiftDir, "checkpoints"), journalDir: join(shiftDir, "journal") };

  const findingsByKey = new Map(ledger.queue.map((f) => [f.key, f]));
  const total = ledger.queue.length;

  for (const finding of ledger.pending()) {
    const position = `${ledger.queue.indexOf(finding) + 1}/${total}`;
    const resumingAt = nextStepOf(config, finding.key);
    log(resumingAt === "fix" ? "finding.started" : "finding.resumed", {
      agent: "shift",
      position,
      key: finding.key,
      file: finding.file,
      line: finding.line,
      rule: finding.rule,
      step: resumingAt
    });
    ledger.update(finding.key, { status: ledger.status(finding.key) === "ranked" ? "fixing" : ledger.status(finding.key), startedAt: new Date().toISOString() });

    const onStepDone = (stepId, checkpoint) => {
      ledger.update(finding.key, { status: STEPS[stepId].status, lastStep: stepId });
      log("step.done", { agent: STEPS[stepId].agent, position, key: finding.key, step: stepId, superstep: checkpoint.superstep });
    };

    try {
      const { output, alreadyFinished } = await runFinding(config, findingsByKey, finding, { onStepDone });
      if (output.status === "succeeded") {
        ledger.update(finding.key, { status: "pr_opened", result: output.output, finishedAt: new Date().toISOString() });
        log("finding.done", { agent: "gatekeeper", position, key: finding.key, alreadyFinished: Boolean(alreadyFinished), result: output.output });
      } else {
        ledger.update(finding.key, { status: "failed", reason: output.statusReason ?? output.status });
        log("finding.failed", { agent: "gatekeeper", position, key: finding.key, reason: output.statusReason ?? output.status });
      }
    } catch (error) {
      ledger.update(finding.key, { status: "failed", reason: String(error?.message ?? error) });
      log("finding.failed", { agent: "shift", position, key: finding.key, reason: String(error?.message ?? error) });
    }
  }

  ledger.finish();
  const counts = {};
  for (const f of ledger.queue) {
    const s = ledger.status(f.key);
    counts[s] = (counts[s] ?? 0) + 1;
  }
  log("shift.finished", { agent: "shift", counts, restarts: ledger.data.restarts, message: JSON.stringify(counts) });
  return { ledger: ledger.data, counts, allFinal: ledger.queue.every((f) => FINAL_STATUSES.has(ledger.status(f.key))) };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  runShift().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
