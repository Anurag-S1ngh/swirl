import { randomUUID } from "node:crypto";
import { readJson, writeJsonAtomic } from "./store.js";

/** Terminal statuses: a finding in one of these is never worked on again. */
export const FINAL_STATUSES = new Set(["pr_opened", "skipped", "failed"]);

/**
 * The shift's ledger: the ranked queue and each finding's status. It is the single source of truth
 * for "what is done", so a restarted process never repeats finished work.
 */
export class Ledger {
  constructor(file) {
    this.file = file;
    this.data = readJson(file);
  }

  get exists() {
    return this.data !== null;
  }

  start(queue, meta = {}) {
    this.data = {
      shiftId: `shift-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`,
      startedAt: new Date().toISOString(),
      restarts: 0,
      costUsd: 0,
      consecutiveFailures: 0,
      circuitTrips: 0,
      budgetAlertedAt: null,
      ...meta,
      queue,
      findings: Object.fromEntries(queue.map((f) => [f.key, { status: "ranked" }]))
    };
    this.save();
    return this.data;
  }

  noteRestart() {
    this.data.restarts += 1;
    this.save();
  }

  get shiftId() {
    return this.data.shiftId;
  }

  get queue() {
    return this.data.queue;
  }

  status(key) {
    return this.data.findings[key]?.status;
  }

  update(key, patch) {
    this.data.findings[key] = { ...this.data.findings[key], ...patch, updatedAt: new Date().toISOString() };
    this.save();
  }

  entry(key) {
    return this.data.findings[key] ?? {};
  }

  /** Estimated model spend, per finding and for the shift. */
  addCost(key, usd) {
    if (!usd) return;
    const entry = this.entry(key);
    this.data.findings[key] = { ...entry, costUsd: round((entry.costUsd ?? 0) + usd) };
    this.data.costUsd = round((this.data.costUsd ?? 0) + usd);
    this.save();
  }

  /** A Gatekeeper rejection: kept as history, and the latest one drives the next attempt. */
  reject(key, rejection) {
    const entry = this.entry(key);
    const { feedback, ...summary } = rejection;
    this.update(key, { rejections: [...(entry.rejections ?? []), { ...summary, at: new Date().toISOString() }], lastRejection: rejection, feedback });
  }

  /** Consecutive hard misses (failed/reverted) drive the circuit breaker; a PR resets the streak. */
  noteOutcome(status) {
    if (status === "pr_opened") this.data.consecutiveFailures = 0;
    else if (status === "failed" || status === "reverted") this.data.consecutiveFailures = (Number(this.data.consecutiveFailures) || 0) + 1;
    else return;
    this.save();
  }

  /** New findings found while on patrol are appended to the queue. */
  append(findings) {
    const fresh = findings.filter((f) => !this.data.findings[f.key]);
    for (const f of fresh) {
      this.data.queue.push(f);
      this.data.findings[f.key] = { status: "ranked" };
    }
    if (fresh.length) this.save();
    return fresh;
  }

  /** Findings still to do, in queue order. */
  pending() {
    return this.queue.filter((f) => !FINAL_STATUSES.has(this.status(f.key)));
  }

  finish() {
    this.data.finishedAt = new Date().toISOString();
    this.save();
  }

  save() {
    writeJsonAtomic(this.file, this.data);
  }
}

const round = (n) => Math.round(n * 1e6) / 1e6;
