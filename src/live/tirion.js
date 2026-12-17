import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export const TIRION_BIN = process.env.TIRION_BIN ?? join(homedir(), ".local", "bin", "tirion");

/**
 * Run Tirion headless in `cwd` and collect its JSONL stream: final answer text, session id, cost
 * and outcome. Tirion edits files itself; the caller inspects the worktree afterwards.
 */
export function runTirion({ cwd, prompt, timeoutSeconds = 900, maxModelRequests = 80, sessionId, resume, onEvent }) {
  const args = [
    "--prompt",
    prompt,
    "--format",
    "jsonl",
    "--access",
    "workspace",
    "--timeout",
    String(timeoutSeconds),
    "--max-model-requests",
    String(maxModelRequests)
  ];
  if (resume) args.push("--resume", resume);
  else if (sessionId) args.push("--session-id", sessionId);

  return new Promise((resolve, reject) => {
    const child = spawn(TIRION_BIN, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let buffer = "";
    let stderr = "";
    const result = { text: "", sessionId: null, costUsd: null, outcome: null, toolCalls: 0, exitCode: null };

    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === "stream_header") result.sessionId = event.data?.session_id ?? result.sessionId;
        else if (event.type === "text_delta" && typeof event.data === "string") result.text += event.data;
        else if (event.type === "session_usage") {
          const micros = event.data?.cost?.estimated_usd_micros;
          if (typeof micros === "number") result.costUsd = micros / 1e6;
          const covered = event.data?.cost?.subscription_covered_usd_micros;
          if (typeof covered === "number") result.subscriptionCoveredUsd = covered / 1e6;
        }
        else if (event.type === "run_outcome") result.outcome = event.data?.outcome?.status ?? null;
        else if (event.type === "tool_call_started" || event.type === "tool_started") result.toolCalls += 1;
        onEvent?.(event);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      result.exitCode = code;
      result.stderrTail = stderr.slice(-2000);
      resolve(result);
    });
  });
}

/** The fixer is asked to end its answer with one line: SWIRL_RESULT: {json}. */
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
