#!/usr/bin/env node
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { scout } from "./agents/scout.js";
import { writeMorningReport } from "./agents/scribe.js";
import { loadConfig } from "./config.js";
import { FINAL_STATUSES, Ledger } from "./ledger.js";
import { createRunLog } from "./runlog.js";
import { readJson } from "./store.js";
import { STEPS, checkpointPath, failureReason, nextStepOf, runFinding } from "./workflow.js";

const HOUR = 3_600_000;

/**
 * One night shift. Scout ranks the findings; each finding goes through Omega workflows (Fixer →
 * Gatekeeper), one per attempt, with the Gatekeeper's feedback going back to the Fixer on a retry.
 * The ledger and per-attempt checkpoints make the whole shift restartable: kill it at any moment,
 * start it again, and it carries on where it stopped. When the queue is empty the crew stays on
 * patrol (re-checking SonarQube for new findings) until its duty time is over, then the Scribe
 * writes the morning report.
 */
export async function runShift(baseConfig = loadConfig(), { findings: injected, sleepFn = sleep } = {}) {
  let config = baseConfig;
  mkdirSync(config.stateDir, { recursive: true });
  const ledger = new Ledger(config.ledgerFile);
  let runLog;

  const source = async () => injected ?? (config.findingsFile ? readJson(config.findingsFile) : await scout(config));

  if (ledger.exists && !ledger.data.finishedAt) {
    ledger.noteRestart();
    runLog = createRunLog(config.runsDir, ledger.shiftId);
    const next = ledger.pending()[0];
    const done = ledger.queue.length - ledger.pending().length;
    const shiftDir = join(config.stateDir, "shifts", ledger.shiftId);
    const peek = { ...config, checkpointDir: join(shiftDir, "checkpoints") };
    const attempt = next ? ledger.entry(next.key).attempts ?? 1 : 1;
    runLog.log("shift.resumed", {
      agent: "shift",
      restarts: ledger.data.restarts,
      done,
      total: ledger.queue.length,
      message: next
        ? `Resumed at finding ${done + 1}/${ledger.queue.length} (${next.key}), attempt ${attempt}, step=${nextStepOf(peek, next.key, attempt)}`
        : "Resumed with nothing left to do"
    });
  } else {
    const queue = await source();
    const now = Date.now();
    ledger.start(queue, {
      mode: config.mode,
      target: config.targetDir,
      sonarProject: config.sonar.project,
      githubRepo: config.github.repo,
      deadline: new Date(now + config.maxHours * HOUR).toISOString(),
      dutyUntil: new Date(now + config.dutyHours * HOUR).toISOString(),
      budgets: { maxUsdPerFinding: config.maxUsdPerFinding, maxUsdPerShift: config.maxUsdPerShift, maxHours: config.maxHours, maxAttempts: config.maxAttempts }
    });
    runLog = createRunLog(config.runsDir, ledger.shiftId);
    runLog.log("shift.started", { agent: "shift", mode: config.mode, total: queue.length, dutyUntil: ledger.data.dutyUntil, message: `${queue.length} findings queued` });
    runLog.log("scout.ranked", { agent: "scout", top: queue.slice(0, 5).map((f) => ({ key: f.key, file: f.file, score: f.score, reasons: f.reasons })) });
  }
  const { log } = runLog;

  // Checkpoints and the tool journal belong to this shift: a new shift must never inherit
  // "already done" from an old one.
  const shiftDir = join(config.stateDir, "shifts", ledger.shiftId);
  config = { ...config, checkpointDir: join(shiftDir, "checkpoints"), journalDir: join(shiftDir, "journal") };

  const findingsByKey = new Map(ledger.queue.map((f) => [f.key, f]));
  const ctx = {
    entry: (key) => ledger.entry(key),
    patch: (key, patch) => ledger.update(key, patch),
    addCost: (key, usd) => ledger.addCost(key, usd),
    reject: (key, rejection) => ledger.reject(key, rejection),
    log
  };

  const stopReason = () => {
    if ((ledger.data.costUsd ?? 0) >= config.maxUsdPerShift) return `shift budget of $${config.maxUsdPerShift} reached`;
    if (Date.now() >= Date.parse(ledger.data.deadline)) return `time limit of ${config.maxHours}h reached`;
    return null;
  };

  const finish = (key, status, extra, event, data = {}) => {
    ledger.update(key, { status, finishedAt: new Date().toISOString(), ...extra });
    log(event, { key, ...data, ...extra });
  };

  async function workFinding(finding) {
    const key = finding.key;
    const position = `${ledger.queue.indexOf(finding) + 1}/${ledger.queue.length}`;
    for (;;) {
      const attempt = ledger.entry(key).attempts ?? 1;
      const resumingAt = nextStepOf(config, key, attempt);
      log(resumingAt !== "fix" ? "finding.resumed" : attempt > 1 ? "finding.retry" : "finding.started", {
        agent: "shift",
        position,
        key,
        file: finding.file,
        line: finding.line,
        rule: finding.rule,
        attempt,
        step: resumingAt
      });
      const status = ledger.status(key);
      ledger.update(key, { attempts: attempt, status: status === "ranked" ? "fixing" : status, startedAt: ledger.entry(key).startedAt ?? new Date().toISOString() });

      const onStepDone = (stepId, checkpoint) => {
        ledger.update(key, { status: STEPS[stepId].status, lastStep: stepId });
        log("step.done", { agent: STEPS[stepId].agent, position, key, attempt, step: stepId, superstep: checkpoint.superstep });
      };

      let output;
      try {
        ({ output } = await runFinding(config, findingsByKey, finding, { attempt, onStepDone, ctx }));
      } catch (error) {
        output = { status: "failed", statusReason: String(error?.message ?? error) };
      }

      if (output.status === "succeeded") {
        return finish(key, "pr_opened", { result: output.output }, "finding.done", { agent: "gatekeeper", position, attempt });
      }

      const entry = ledger.entry(key);
      const rejection = entry.lastRejection?.attempt === attempt ? entry.lastRejection : null;
      if (!rejection) {
        // Infrastructure trouble (scanner, network, git): one clean re-run of this attempt, then give up.
        const reason = String(failureReason(config, key, attempt, output)).slice(0, 1000);
        if ((entry.infraRetries ?? 0) < 1) {
          ledger.update(key, { infraRetries: (entry.infraRetries ?? 0) + 1, lastError: reason });
          log("finding.error", { agent: "shift", position, key, attempt, reason, message: "retrying this attempt once" });
          rmSync(checkpointPath(config, key, attempt), { force: true });
          rmSync(join(config.journalDir, `${key.replaceAll(/[^\w-]/g, "_")}.a${attempt}.json`), { force: true });
          await sleepFn(config.mode === "live" ? 120_000 : 10);
          continue;
        }
        return finish(key, "failed", { reason: `error: ${reason}` }, "finding.failed", { agent: "shift", position, attempt });
      }

      log("gate.rejected", { agent: "gatekeeper", position, key, attempt, stage: rejection.stage, kind: rejection.kind, reason: rejection.reason.slice(0, 500) });
      if (rejection.kind === "needs_human") {
        return finish(key, "skipped", { reason: `needs a human: ${rejection.reason}` }, "finding.skipped", { agent: "fixer", position, attempt });
      }
      if (rejection.kind !== "gate") {
        return finish(key, "failed", { reason: rejection.reason }, "finding.failed", { agent: "shift", position, attempt });
      }
      const why =
        attempt >= config.maxAttempts
          ? `rejected ${attempt} times; last: ${rejection.reason}`
          : (entry.costUsd ?? 0) >= config.maxUsdPerFinding
            ? `finding budget of $${config.maxUsdPerFinding} spent; last rejection: ${rejection.reason}`
            : stopReason();
      if (why) return finish(key, "failed", { reason: why.slice(0, 1000) }, "finding.failed", { agent: "gatekeeper", position, attempt });
      ledger.update(key, { attempts: attempt + 1, status: "fixing" });
    }
  }

  async function workQueue() {
    for (const finding of ledger.pending()) {
      const stop = stopReason();
      if (stop) {
        ledger.data.stoppedReason = stop;
        finish(finding.key, "skipped", { reason: stop }, "finding.skipped", { agent: "shift" });
        continue;
      }
      await workFinding(finding);
    }
  }

  await workQueue();

  // On duty until dutyUntil: patrol SonarQube for findings that were not there when the shift began.
  while (Date.now() < Date.parse(ledger.data.dutyUntil) && !stopReason()) {
    const wait = Math.min(config.patrolMinutes * 60_000, Date.parse(ledger.data.dutyUntil) - Date.now());
    log("patrol.waiting", { agent: "scout", minutes: Math.round(wait / 60_000), message: `on patrol, next check in ${Math.round(wait / 60_000)} min` });
    await sleepFn(Math.max(0, wait));
    try {
      const fresh = ledger.append(await source());
      for (const f of fresh) findingsByKey.set(f.key, f);
      log("patrol.checked", { agent: "scout", newFindings: fresh.length, message: `${fresh.length} new finding(s)` });
      if (fresh.length) await workQueue();
    } catch (error) {
      log("patrol.error", { agent: "scout", reason: String(error?.message ?? error).slice(0, 500) });
    }
  }

  const counts = {};
  for (const f of ledger.queue) {
    const s = ledger.status(f.key);
    counts[s] = (counts[s] ?? 0) + 1;
  }
  log("shift.finished", { agent: "shift", counts, costUsd: ledger.data.costUsd, restarts: ledger.data.restarts, message: JSON.stringify(counts) });

  try {
    const report = await writeMorningReport(config, ledger.data, runLog.file);
    log("report.written", { agent: "scribe", markdown: report.markdownFile, html: report.htmlFile, delivered: report.delivered, message: report.markdownFile });
  } catch (error) {
    log("report.failed", { agent: "scribe", reason: String(error?.message ?? error).slice(0, 500) });
  }
  // Marked finished only after the report: a crash while writing it resumes straight into the report.
  ledger.finish();

  return { ledger: ledger.data, counts, allFinal: ledger.queue.every((f) => FINAL_STATUSES.has(ledger.status(f.key))) };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  runShift().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
