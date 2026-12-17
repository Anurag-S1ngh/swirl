import { join } from "node:path";
import { appendJsonLine } from "./store.js";

/**
 * Timestamped JSONL log of every step, one file per shift in runs/. This is the hackathon's
 * "run log showing the agents worked on their own for at least 6 hours".
 */
export function createRunLog(runsDir, shiftId, { echo = true } = {}) {
  const file = join(runsDir, `${shiftId}.jsonl`);
  return {
    file,
    log(event, data = {}) {
      const entry = { ts: new Date().toISOString(), pid: process.pid, event, ...data };
      appendJsonLine(file, entry);
      if (echo) console.log(`${entry.ts.slice(11, 19)} ${event}${summary(data)}`);
      return entry;
    }
  };
}

function summary(data) {
  const parts = [];
  if (data.agent) parts.push(`[${data.agent}]`);
  if (data.position) parts.push(data.position);
  if (data.key) parts.push(data.key);
  if (data.step) parts.push(`step=${data.step}`);
  if (data.message) parts.push(data.message);
  return parts.length ? ` ${parts.join(" ")}` : "";
}
