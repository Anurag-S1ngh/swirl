#!/usr/bin/env node
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { scout } from "./agents/scout.js";
import { PROJECT, syncLogFingerprint, writeMorningReport } from "./agents/scribe.js";
import { loadConfig } from "./config.js";
import {
  RETRY_FILE,
  SKIP_FILE,
  clearLock,
  clearQueuedKeys,
  clearStop,
  dequeueKey,
  isPaused,
  pauseReason,
  pidAlive,
  readLock,
  readQueuedKeys,
  requestPause,
  stopFileExists,
  writeLock
} from "./control.js";
import { FINAL_STATUSES, Ledger } from "./ledger.js";
import { notifyLifecycle } from "./notify.js";
import { clearAttemptState, invalidatePreviousAudit, resetEntryForRetry } from "./requeue.js";
import { createRunLog } from "./runlog.js";
import { openPrBranches } from "./live/github.js";
import { readJson } from "./store.js";
import { STEPS, checkpointPath, failureReason, nextStepOf, runFinding } from "./workflow.js";

const HOUR = 3_600_000;
const RETRY = "retry";
const DONE = "done";
const STOPPED = "stopped";
const WORK = "work";

/**
 * One night shift. Scout ranks the findings; each finding goes through Omega workflows (Fixer →
 * Gatekeeper), one per attempt, with the Gatekeeper's feedback going back to the Fixer on a retry.
 * The ledger and per-attempt checkpoints make the whole shift restartable: kill it at any moment,
 * start it again, and it carries on where it stopped. When the queue is empty the crew stays on
 * patrol (re-checking SonarQube for new findings) until its duty time is over, then the Scribe
 * writes the morning report.
 */
class Shift {
  stopSignal = null;

  constructor(config, { findings, sleepFn }) {
    this.config = config;
    this.injected = findings;
    this.sleep = sleepFn;
    mkdirSync(config.stateDir, { recursive: true });
    this.ledger = new Ledger(config.ledgerFile);
  }

  source() {
    if (this.injected) return this.injected;
    return this.config.findingsFile ? readJson(this.config.findingsFile) : scout(this.config);
  }

  openRunLog() {
    this.runLog = createRunLog(this.config.runsDir, this.ledger.shiftId, { secrets: [this.config.sonar.token] });
    this.log = this.runLog.log;
  }

  /* ---------- operator controls: lock, pause and graceful stop ---------- */

  /** Claim .state/shift.pid; a live pid from another process blocks a second shift on the same state. */
  acquireLock() {
    const existing = readLock(this.config.stateDir);
    if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) {
      throw new Error(`another shift is already running (pid ${existing.pid}); stop it first or use a different state dir`);
    }
    writeLock(this.config.stateDir, { shiftId: this.ledger.data?.shiftId ?? null, startedAt: this.ledger.data?.startedAt ?? null });
  }

  releaseLock() {
    clearLock(this.config.stateDir);
  }

  requestStop(signal) {
    this.stopSignal = signal;
  }

  stopRequested() {
    return Boolean(this.stopSignal) || stopFileExists(this.config.stateDir);
  }

  pauseRequested() {
    return isPaused(this.config.stateDir);
  }

  /** Best-effort lifecycle webhook ping; a broken webhook never stops the shift. */
  async notify(event, message) {
    if (!this.config.webhookUrl) return "no webhook configured";
    const result = await notifyLifecycle(this.config.webhookUrl, PROJECT.name, event, message);
    if (result.startsWith("failed")) this.log("webhook.failed", { agent: "shift", event, reason: result.slice(0, 200) });
    return result;
  }

  /** Apply dashboard RETRY requests to the live ledger with the same reset as `npm run retry`. */
  processRetryRequests() {
    let processed = 0;
    for (const key of readQueuedKeys(this.config.stateDir, RETRY_FILE)) {
      dequeueKey(this.config.stateDir, RETRY_FILE, key);
      let result = null;
      try {
        result = resetEntryForRetry(this.ledger.data, key, { note: "dashboard" }, { now: new Date(), maxHours: this.config.maxHours });
      } catch {
        continue; // raced with the shift finishing this key: drop the stale request
      }
      clearAttemptState(this.config, this.ledger.shiftId, key);
      this.ledger.save();
      const prior = result.previous.reason ? `: ${String(result.previous.reason).slice(0, 120)}` : "";
      const message = `requeued ${key} for retry (was ${result.previous.status}${prior})`;
      this.log("finding.requeued", {
        agent: "operator",
        key,
        position: result.position,
        from: result.previous.status,
        attempt: result.previous.attempts,
        reason: result.previous.reason,
        note: "dashboard",
        message
      });
      invalidatePreviousAudit(this.config, this.ledger.shiftId);
      processed += 1;
    }
    return processed;
  }

  /** Consume a dashboard SKIP request; an in-flight attempt still finishes first. */
  takeSkipRequest(key) {
    if (!readQueuedKeys(this.config.stateDir, SKIP_FILE).includes(key)) return false;
    dequeueKey(this.config.stateDir, SKIP_FILE, key);
    return true;
  }

  /** Circuit breaker: auto-pause before new work after repeated misses or at the budget alert line. */
  async checkCircuit() {
    if (this.pauseRequested() || this.stopRequested() || this.stopReason()) return false;
    if (await this.tripFailureBreaker()) return true;
    return this.tripBudgetAlert();
  }

  async tripFailureBreaker() {
    const { ledger, config } = this;
    const streak = Number(ledger.data.consecutiveFailures) || 0;
    const maxFailures = Number(config.maxConsecutiveFailures) || 0;
    if (maxFailures <= 0 || streak < maxFailures) return false;
    ledger.data.consecutiveFailures = 0;
    ledger.data.circuitTrips = (Number(ledger.data.circuitTrips) || 0) + 1;
    ledger.save();
    const reason = `circuit breaker: ${streak} consecutive failed ${PROJECT.unit}s — inspect, then \`npm run unpause\` to continue`;
    requestPause(config.stateDir, reason);
    this.log("circuit.open", { agent: "shift", kind: "failures", streak, trips: ledger.data.circuitTrips, reason, message: reason });
    await this.notify("alert", reason);
    return true;
  }

  async tripBudgetAlert() {
    const { ledger, config } = this;
    const budgetCap = Number(config.maxUsdPerShift) || 0;
    const pct = Number(config.budgetAlertPercent) || 0;
    const cost = Number(ledger.data.costUsd) || 0;
    if (pct <= 0 || budgetCap <= 0 || ledger.data.budgetAlertedAt || cost < (budgetCap * pct) / 100 || cost >= budgetCap) return false;
    ledger.data.budgetAlertedAt = new Date().toISOString();
    ledger.data.circuitTrips = (Number(ledger.data.circuitTrips) || 0) + 1;
    ledger.save();
    const usedPct = Math.round((cost / budgetCap) * 100);
    const reason = `budget alert: $${cost.toFixed(2)} of $${budgetCap.toFixed(2)} cap (${usedPct}%) — \`npm run unpause\` to continue or \`npm run stop\``;
    requestPause(config.stateDir, reason);
    this.log("budget.alert", { agent: "shift", costUsd: cost, budgetUsd: budgetCap, percent: usedPct, thresholdPercent: pct, reason, message: reason });
    await this.notify("alert", reason);
    return true;
  }

  /** Where the shift is (or would resume), for pause/unpause log lines. */
  where(finding) {
    if (!finding) return "on patrol";
    const key = finding.key;
    const attempt = this.ledger.entry(key).attempts ?? 1;
    return `finding ${this.position(finding)} (${key}), attempt ${attempt}, step=${nextStepOf(this.config, key, attempt)}`;
  }

  /** Hold before starting work while the PAUSE sentinel exists; a stop request ends the hold. */
  async waitWhilePaused(finding) {
    if (!this.pauseRequested() || this.stopRequested()) return;
    const where = this.where(finding);
    const why = pauseReason(this.config.stateDir);
    const reasonPart = why ? " — " + why : "";
    const message = `Paused at ${where}${reasonPart}`;
    const base = { agent: "shift", key: finding?.key, position: finding ? this.position(finding) : undefined };
    this.log("shift.paused", { ...base, reason: why || undefined, message });
    await this.notify("paused", message);
    while (this.pauseRequested() && !this.stopRequested()) await sleep(250);
    if (!this.stopRequested()) {
      const resumed = `Unpaused at ${where}`;
      this.log("shift.unpaused", { ...base, message: resumed });
      await this.notify("resumed", resumed);
    }
  }

  /** Interruptible wait: STOPPED on a stop request, holds through a pause, WORK when wake() asks. */
  async resting(ms, wake = null) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.stopRequested()) return STOPPED;
      if (this.pauseRequested()) {
        await this.waitWhilePaused(null);
        continue;
      }
      if (wake?.()) return WORK;
      await sleep(Math.min(250, end - Date.now()));
    }
    return DONE;
  }

  /** Resume an unfinished shift from its ledger, or start a new one. */
  async open() {
    this.acquireLock();
    clearStop(this.config.stateDir);
    if (this.ledger.exists && !this.ledger.data.finishedAt) this.resume();
    else await this.start();
    // Checkpoints and the tool journal belong to this shift: a new shift must never inherit
    // "already done" from an old one.
    const shiftDir = join(this.config.stateDir, "shifts", this.ledger.shiftId);
    this.config = { ...this.config, checkpointDir: join(shiftDir, "checkpoints"), journalDir: join(shiftDir, "journal") };
    this.findingsByKey = new Map(this.ledger.queue.map((f) => [f.key, f]));
    const { ledger, log } = this;
    this.ctx = {
      entry: (key) => ledger.entry(key),
      patch: (key, patch) => ledger.update(key, patch),
      addCost: (key, usd) => ledger.addCost(key, usd),
      reject: (key, rejection) => ledger.reject(key, rejection),
      log
    };
    writeLock(this.config.stateDir, { shiftId: this.ledger.shiftId, startedAt: this.ledger.data.startedAt });
  }

  resume() {
    const { ledger } = this;
    ledger.noteRestart();
    // A graceful stop leaves a reason for the unfinished report; resuming clears it.
    ledger.data.stoppedReason = null;
    ledger.save();
    this.openRunLog();
    const pending = ledger.pending();
    const next = pending[0];
    const done = ledger.queue.length - pending.length;
    let message = "Resumed with nothing left to do";
    if (next) {
      const attempt = ledger.entry(next.key).attempts ?? 1;
      const peek = { ...this.config, checkpointDir: join(this.config.stateDir, "shifts", ledger.shiftId, "checkpoints") };
      const position = ledger.queue.findIndex((item) => item.key === next.key) + 1;
      message = `Resumed at finding ${position}/${ledger.queue.length} (${next.key}), attempt ${attempt}, step=${nextStepOf(peek, next.key, attempt)}`;
    }
    this.log("shift.resumed", { agent: "shift", restarts: ledger.data.restarts, done, total: ledger.queue.length, message });
  }

  /** Findings whose branch already has an open draft PR (from an earlier shift) wait for review, not for more work. */
  async withoutOpenPrs(found) {
    if (this.config.mode !== "live") return { queue: found, existing: [] };
    const open = await openPrBranches(this.config);
    const prefix = this.config.scan.branchPrefix;
    const existing = found.filter((f) => open.has(`${prefix}/${f.key}`)).map((f) => ({ key: f.key, file: f.file, url: open.get(`${prefix}/${f.key}`) }));
    return { queue: found.filter((f) => !open.has(`${prefix}/${f.key}`)), existing };
  }

  async start() {
    const { config } = this;
    clearQueuedKeys(config.stateDir);
    const { queue, existing } = await this.withoutOpenPrs(await this.source());
    const now = Date.now();
    this.ledger.start(queue, {
      mode: config.mode,
      target: config.targetDir,
      sonarProject: config.sonar.project,
      githubRepo: config.github.repo,
      deadline: new Date(now + config.maxHours * HOUR).toISOString(),
      dutyUntil: new Date(now + config.dutyHours * HOUR).toISOString(),
      budgets: { maxUsdPerFinding: config.maxUsdPerFinding, maxUsdPerShift: config.maxUsdPerShift, maxHours: config.maxHours, maxAttempts: config.maxAttempts }
    });
    this.openRunLog();
    if (existing.length) this.log("queue.skipped_open_prs", { agent: "shift", count: existing.length, prs: existing, message: `${existing.length} already have an open draft PR awaiting review` });
    this.log("shift.started", { agent: "shift", mode: config.mode, total: queue.length, dutyUntil: this.ledger.data.dutyUntil, message: `${queue.length} findings queued` });
    this.log("scout.ranked", { agent: "scout", top: queue.slice(0, 5).map((f) => ({ key: f.key, file: f.file, score: f.score, reasons: f.reasons })) });
    await this.notify("started", `${queue.length} findings queued · budget $${config.maxUsdPerShift} · deadline ${this.ledger.data.deadline}`);
  }

  /** Why no new work may start (a budget or the time limit), or null. */
  stopReason() {
    const { ledger, config } = this;
    if ((ledger.data.costUsd ?? 0) >= config.maxUsdPerShift) return `shift budget of $${config.maxUsdPerShift} reached`;
    if (Date.now() >= Date.parse(ledger.data.deadline)) return `time limit of ${config.maxHours}h reached`;
    return null;
  }

  finish(key, status, extra, event, data = {}) {
    this.ledger.update(key, { status, finishedAt: new Date().toISOString(), ...extra });
    this.ledger.noteOutcome(status);
    this.log(event, { key, ...data, ...extra });
    return DONE;
  }

  position(finding) {
    return `${this.ledger.queue.indexOf(finding) + 1}/${this.ledger.queue.length}`;
  }

  startEvent(attempt, step) {
    if (step !== "fix") return "finding.resumed";
    return attempt > 1 ? "finding.retry" : "finding.started";
  }

  async runAttempt(finding, attempt) {
    const { ledger, log } = this;
    const key = finding.key;
    const position = this.position(finding);
    const step = nextStepOf(this.config, key, attempt);
    log(this.startEvent(attempt, step), { agent: "shift", position, key, file: finding.file, line: finding.line, rule: finding.rule, attempt, step });
    const status = ledger.status(key);
    ledger.update(key, { attempts: attempt, status: status === "ranked" ? "fixing" : status, startedAt: ledger.entry(key).startedAt ?? new Date().toISOString() });

    const onStepDone = (stepId, checkpoint) => {
      ledger.update(key, { status: STEPS[stepId].status, lastStep: stepId });
      log("step.done", { agent: STEPS[stepId].agent, position, key, attempt, step: stepId, superstep: checkpoint.superstep });
    };
    try {
      const { output } = await runFinding(this.config, this.findingsByKey, finding, { attempt, onStepDone, ctx: this.ctx });
      return output;
    } catch (error) {
      return { status: "failed", statusReason: String(error?.message ?? error) };
    }
  }

  /** Infrastructure trouble (scanner, network, git): one clean re-run of this attempt, then give up. */
  async onError(finding, attempt, output) {
    const key = finding.key;
    const entry = this.ledger.entry(key);
    const reason = String(failureReason(this.config, key, attempt, output)).slice(0, 1000);
    const position = this.position(finding);
    if ((entry.infraRetries ?? 0) >= 1) return this.finish(key, "failed", { reason: `error: ${reason}` }, "finding.failed", { agent: "shift", position, attempt });
    this.ledger.update(key, { infraRetries: (entry.infraRetries ?? 0) + 1, lastError: reason });
    this.log("finding.error", { agent: "shift", position, key, attempt, reason, message: "retrying this attempt once" });
    rmSync(checkpointPath(this.config, key, attempt), { force: true });
    rmSync(join(this.config.journalDir, `${key.replaceAll(/[^\w-]/g, "_")}.a${attempt}.json`), { force: true });
    const rested = await this.resting(this.config.mode === "live" ? 120_000 : 10);
    return rested === STOPPED ? STOPPED : RETRY;
  }

  /** Why a rejected finding must stop here (attempts, budget, time), or null to retry. */
  giveUpReason(entry, attempt, rejection) {
    if (attempt >= this.config.maxAttempts) return `rejected ${attempt} times; last: ${rejection.reason}`;
    if ((entry.costUsd ?? 0) >= this.config.maxUsdPerFinding) return `finding budget of $${this.config.maxUsdPerFinding} spent; last rejection: ${rejection.reason}`;
    return this.stopReason();
  }

  onRejection(finding, attempt, rejection) {
    const key = finding.key;
    const position = this.position(finding);
    this.log("gate.rejected", { agent: "gatekeeper", position, key, attempt, stage: rejection.stage, kind: rejection.kind, reason: rejection.reason.slice(0, 500) });
    if (rejection.kind === "needs_human") return this.finish(key, "skipped", { reason: `needs a human: ${rejection.reason}` }, "finding.skipped", { agent: "fixer", position, attempt });
    if (rejection.kind !== "gate") return this.finish(key, "failed", { reason: rejection.reason }, "finding.failed", { agent: "shift", position, attempt });
    const why = this.giveUpReason(this.ledger.entry(key), attempt, rejection);
    if (why) return this.finish(key, "failed", { reason: why.slice(0, 1000) }, "finding.failed", { agent: "gatekeeper", position, attempt });
    this.ledger.update(key, { attempts: attempt + 1, status: "fixing" });
    return RETRY;
  }

  async workFinding(finding) {
    const key = finding.key;
    for (;;) {
      await this.checkCircuit();
      await this.waitWhilePaused(finding);
      if (this.stopRequested()) return STOPPED;
      if (this.takeSkipRequest(key)) {
        const reason = "skipped by operator";
        return this.finish(key, "skipped", { reason }, "finding.skipped", { agent: "operator", position: this.position(finding), reason });
      }
      const attempt = this.ledger.entry(key).attempts ?? 1;
      const output = await this.runAttempt(finding, attempt);
      if (output.status === "succeeded") {
        return this.finish(key, "pr_opened", { result: output.output }, "finding.done", { agent: "gatekeeper", position: this.position(finding), attempt });
      }
      const entry = this.ledger.entry(key);
      const rejection = entry.lastRejection?.attempt === attempt ? entry.lastRejection : null;
      const next = rejection ? this.onRejection(finding, attempt, rejection) : await this.onError(finding, attempt, output);
      if (next === STOPPED) return STOPPED;
      if (next === DONE) return DONE;
    }
  }

  async workQueue() {
    for (;;) {
      this.processRetryRequests();
      const finding = this.ledger.pending()[0];
      if (!finding) return;
      await this.checkCircuit();
      await this.waitWhilePaused(finding);
      if (this.stopRequested()) return;
      const stop = this.stopReason();
      if (stop) {
        this.ledger.data.stoppedReason = stop;
        this.finish(finding.key, "skipped", { reason: stop }, "finding.skipped", { agent: "shift" });
        continue;
      }
      const outcome = await this.workFinding(finding);
      if (outcome === STOPPED) return;
    }
  }

  /** On duty until dutyUntil: patrol SonarQube for findings that were not there when the shift began. */
  async patrol() {
    const until = () => Date.parse(this.ledger.data.dutyUntil);
    while (Date.now() < until() && !this.stopReason() && !this.stopRequested()) {
      this.processRetryRequests();
      if (this.ledger.pending().length) {
        await this.workQueue();
        continue;
      }
      await this.checkCircuit();
      await this.waitWhilePaused(null);
      if (this.stopRequested()) return;
      const wait = Math.max(0, Math.min(this.config.patrolMinutes * 60_000, until() - Date.now()));
      this.log("patrol.waiting", { agent: "scout", minutes: Math.round(wait / 60_000), message: `on patrol, next check in ${Math.round(wait / 60_000)} min` });
      const outcome = await this.resting(wait, () => readQueuedKeys(this.config.stateDir, RETRY_FILE).length > 0);
      if (outcome === STOPPED) return;
      if (outcome === WORK) continue;
      await this.patrolOnce();
    }
  }

  async patrolOnce() {
    try {
      // Only genuinely new work: findings whose branch already has an open draft PR (from an earlier
      // shift, or unmerged on the target) are waiting for review, not for another run.
      const { queue, existing } = await this.withoutOpenPrs(await this.source());
      const fresh = this.ledger.append(queue);
      for (const f of fresh) this.findingsByKey.set(f.key, f);
      const awaiting = existing.length ? ` (${existing.length} already have an open draft PR)` : "";
      this.log("patrol.checked", { agent: "scout", newFindings: fresh.length, awaitingReview: existing.length, message: `${fresh.length} new finding(s)${awaiting}` });
      if (fresh.length) await this.workQueue();
    } catch (error) {
      this.log("patrol.error", { agent: "scout", reason: String(error?.message ?? error).slice(0, 500) });
    }
  }

  counts() {
    const counts = {};
    for (const f of this.ledger.queue) {
      const s = this.ledger.status(f.key);
      counts[s] = (counts[s] ?? 0) + 1;
    }
    return counts;
  }

  async writeReport() {
    const { ledger, log } = this;
    try {
      const report = await writeMorningReport(this.config, ledger.data, this.runLog.file);
      log("report.written", { agent: "scribe", markdown: report.markdownFile, html: report.htmlFile, delivered: report.delivered, message: report.markdownFile });
      // report.written is appended after the report was rendered; keep the HTML fingerprint equal to the final log.
      syncLogFingerprint(this.runLog.file, report.facts?.logSha256);
    } catch (error) {
      log("report.failed", { agent: "scribe", reason: String(error?.message ?? error).slice(0, 500) });
    }
  }

  async close() {
    const { ledger, log } = this;
    const counts = this.counts();
    log("shift.finished", { agent: "shift", counts, costUsd: ledger.data.costUsd, restarts: ledger.data.restarts, message: JSON.stringify(counts) });
    const summary = Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(", ") || "no items";
    await this.notify("finished", `${ledger.shiftId} · ${summary} · $${(Number(ledger.data.costUsd) || 0).toFixed(2)} · report: ${ledger.shiftId}.report.html`);
    await this.writeReport();
    clearQueuedKeys(this.config.stateDir);
    // Marked finished only after the report: a crash while writing it resumes straight into the report.
    ledger.finish();
    return { ledger: ledger.data, counts, allFinal: ledger.queue.every((f) => FINAL_STATUSES.has(ledger.status(f.key))) };
  }

  /** Operator stop: keep the ledger resumable, note why, and still write the morning report. */
  async stopGracefully() {
    const { ledger, log } = this;
    const reason = `stopped by operator (${this.stopSignal ?? "STOP sentinel"})`;
    ledger.data.stoppedReason = reason;
    ledger.save();
    const done = ledger.queue.length - ledger.pending().length;
    log("shift.stopped", { agent: "shift", reason, done, total: ledger.queue.length, pending: ledger.pending().length, message: reason });
    await this.notify("stopped", `${reason} · ${done}/${ledger.queue.length} done`);
    await this.writeReport();
    return { ledger: ledger.data, counts: this.counts(), stopped: true, allFinal: false };
  }
}

export async function runShift(config = loadConfig(), { findings, sleepFn = sleep } = {}) {
  const shift = new Shift(config, { findings, sleepFn });
  const onSignal = (signal) => shift.requestStop(signal);
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  try {
    await shift.open();
    await shift.workQueue();
    if (shift.stopRequested()) return await shift.stopGracefully();
    await shift.patrol();
    if (shift.stopRequested()) return await shift.stopGracefully();
    return await shift.close();
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    shift.releaseLock();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runShift();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
