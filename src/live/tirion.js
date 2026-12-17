import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const TIRION_BIN = process.env.TIRION_BIN ?? join(homedir(), ".local", "bin", "tirion");

const RATE_LIMIT = /rate.?limit|\b429\b|overloaded|usage limit|quota|too many requests|limit reached|try again later/i;

/**
 * Run Tirion headless in `cwd` and collect its JSONL stream: final answer text, session id, cost
 * and outcome. Tirion edits files itself; the caller inspects the worktree afterwards.
 */
export function runTirion({ cwd, prompt, timeoutSeconds = 900, maxModelRequests = 80, sessionId, resume, onEvent, access = "workspace", extraArgs = [] }) {
  const args = [
    "--prompt",
    prompt,
    "--format",
    "jsonl",
    "--access",
    access,
    "--timeout",
    String(timeoutSeconds),
    "--max-model-requests",
    String(maxModelRequests),
    ...extraArgs
  ];
  if (resume) args.push("--resume", resume);
  else if (sessionId) args.push("--session-id", sessionId);

  return new Promise((resolve, reject) => {
    const child = spawn(TIRION_BIN, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    // Tirion enforces --timeout itself; this is the backstop if it ever hangs.
    const killer = setTimeout(() => child.kill("SIGKILL"), (timeoutSeconds + 120) * 1000);
    let buffer = "";
    let stderr = "";
    const result = {
      text: "",
      sessionId: resume ?? null,
      costUsd: null,
      sessionCostUsd: null,
      outcome: null,
      toolCalls: 0,
      errors: [],
      exitCode: null
    };

    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const event = parseLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (!event) continue;
        applyEvent(result, event);
        onEvent?.(event);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.on("error", (error) => {
      clearTimeout(killer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      result.exitCode = code;
      result.stderrTail = stderr.slice(-2000);
      resolve(result);
    });
  });
}

function parseLine(line) {
  if (!line.trim()) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** How each JSONL event updates the run's result. */
const HANDLERS = {
  stream_header: (result, data) => {
    result.sessionId = data?.session_id ?? result.sessionId;
  },
  text_delta: (result, data) => {
    if (typeof data === "string") result.text += data;
  },
  // Session totals: on a resumed session they include earlier runs, so callers take the delta.
  session_usage: (result, data) => {
    const micros = data?.cost?.estimated_usd_micros;
    if (typeof micros === "number") result.sessionCostUsd = micros / 1e6;
  },
  run_outcome: (result, data) => {
    result.outcome = data?.outcome?.status ?? null;
  },
  tool_call_started: (result) => {
    result.toolCalls += 1;
  },
  tool_started: (result) => {
    result.toolCalls += 1;
  }
};

export function applyEvent(result, event) {
  const handler = HANDLERS[event.type];
  if (handler) handler(result, event.data);
  else if (/error|fail/i.test(event.type)) result.errors.push(JSON.stringify(event.data ?? event).slice(0, 500));
}

/** True when a run produced nothing because the model provider pushed back (rate or usage limit). */
export function isRateLimited(run) {
  if (run.outcome === "completed" && run.text.trim()) return false;
  return RATE_LIMIT.test([run.stderrTail, ...run.errors, run.outcome ?? ""].join("\n"));
}

/**
 * runTirion with backoff for rate limits: waits 1, 2, 4, 8, 16, 30, 30… minutes until the total wait
 * reaches maxWaitMinutes, then gives up and returns the last (rate-limited) run marked as such.
 * `previousSessionCostUsd` lets a resumed session report only this run's cost.
 */
export async function runTirionWithBackoff(options, { maxWaitMinutes = 180, onBackoff, previousSessionCostUsd = 0, sleepFn = sleep } = {}) {
  let waited = 0;
  for (let attempt = 0; ; attempt += 1) {
    const run = await runTirion(options);
    run.costUsd = run.sessionCostUsd === null ? null : Math.max(0, run.sessionCostUsd - previousSessionCostUsd);
    if (!isRateLimited(run)) return { ...run, rateLimited: false, waitedMinutes: waited };
    const wait = Math.min(30, 2 ** attempt);
    if (waited + wait > maxWaitMinutes) return { ...run, rateLimited: true, waitedMinutes: waited };
    onBackoff?.({ attempt: attempt + 1, waitMinutes: wait, reason: (run.errors.at(-1) ?? run.stderrTail ?? "").slice(0, 300) });
    await sleepFn(wait * 60_000);
    waited += wait;
  }
}

/** The crew is asked to end its answer with one line: <MARKER> {json}. */
export function parseResult(text, marker = "SWIRL_RESULT:") {
  const index = text.lastIndexOf(marker);
  if (index < 0) return null;
  const rest = text.slice(index + marker.length).trim();
  const end = rest.lastIndexOf("}");
  if (end < 0) return null;
  try {
    return JSON.parse(rest.slice(0, end + 1));
  } catch {
    return null;
  }
}
