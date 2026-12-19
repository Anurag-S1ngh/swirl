import { join } from "node:path";
import { appendJsonLine } from "./store.js";

/** Token shapes that must never reach a log: SonarQube, GitHub, Anthropic/OpenAI-style keys. */
const TOKEN_SHAPES = /\b(?:sq[upa]|gh[pousr]|github_pat|sk-ant|sk)_[\w-]{8,}/g;
const isPrintable = (ch) => ch === "\n" || ch === "\t" || (ch >= " " && ch !== "\u007f");
const LEAK_SHAPES = new RegExp(TOKEN_SHAPES.source);

/** True when text contains a token-shaped string or one of the given secret values. */
export function hasSecret(text, secrets = []) {
  const value = String(text ?? "");
  if (LEAK_SHAPES.test(value)) return true;
  return secrets.some((secret) => secret && secret.length >= 8 && value.includes(secret));
}

/**
 * Strip secrets and control characters from text that goes to the console or the committed run
 * log. `secrets` are exact values to mask (the configured SonarQube token).
 */
export function redact(text, secrets = []) {
  let clean = [...String(text).replaceAll(TOKEN_SHAPES, "[redacted]")].filter(isPrintable).join("");
  for (const secret of secrets) {
    if (secret && secret.length >= 8) clean = clean.split(secret).join("[redacted]");
  }
  return clean;
}

/**
 * Timestamped JSONL log of every step, one file per shift in runs/. This is the hackathon's
 * "run log showing the agents worked on their own for at least 6 hours".
 */
export function createRunLog(runsDir, shiftId, { echo = true, secrets = [] } = {}) {
  const file = join(runsDir, `${shiftId}.jsonl`);
  return {
    file,
    log(event, data = {}) {
      const entry = JSON.parse(redact(JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...data }), secrets));
      appendJsonLine(file, entry);
      if (echo) console.log(redact(`${entry.ts.slice(11, 19)} ${event}${summary(entry)}`, secrets));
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
