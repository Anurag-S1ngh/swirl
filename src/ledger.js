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
