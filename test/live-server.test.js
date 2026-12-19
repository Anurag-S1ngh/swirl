import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = {
  shiftId: "shift-dash",
  mode: "stub",
  startedAt: "2026-12-19T10:00:00.000Z",
  finishedAt: null,
  costUsd: 0.4,
  budgets: { maxUsdPerShift: 10 },
  restarts: 0,
  queue: [
    { key: "a", file: "src/a.js", line: 1 },
    { key: "b", file: "src/b.js", line: 2 }
  ],
  findings: {
    a: { status: "fixing", lastStep: "fix", attempts: 1, costUsd: 0.4 },
    b: { status: "ranked" }
  }
};

function startServer(t) {
  const base = mkdtempSync(join(tmpdir(), "live-dash-"));
  const stateDir = join(base, "state");
  const runsDir = join(base, "runs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(stateDir, "ledger.json"), JSON.stringify(LEDGER));
  writeFileSync(join(runsDir, "shift-dash.jsonl"), `${JSON.stringify({ ts: "2026-12-19T10:01:00.000Z", event: "finding.started", key: "a", step: "fix" })}\n`);
  const child = spawn(process.execPath, ["scripts/live-server.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: "0", SHIFT_STATE_DIR: stateDir, SHIFT_RUNS_DIR: runsDir },
    stdio: ["ignore", "pipe", "pipe"]
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(base, { recursive: true, force: true });
  });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (err += chunk));
  const portReady = new Promise((resolvePort, rejectPort) => {
    const timer = setTimeout(() => rejectPort(new Error(`server did not start: ${out} ${err}`)), 10_000);
    child.stdout.on("data", () => {
      const match = /http:\/\/127\.0\.0\.1:(\d+)\/live/.exec(out);
      if (match) {
        clearTimeout(timer);
        resolvePort(Number(match[1]));
      }
    });
    child.once("exit", (code) => {
      if (!/http:\/\/127/.test(out)) {
        clearTimeout(timer);
        rejectPort(new Error(`server exited ${code}: ${out} ${err}`));
      }
    });
  });
  return { base, stateDir, runsDir, child, portReady };
}

async function post(port, body) {
  const res = await fetch(`http://127.0.0.1:${port}/api/control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: res.status, data: await res.json() };
}

async function nextData(reader, decoder, state) {
  const end = Date.now() + 5000;
  for (;;) {
    const index = state.buffer.indexOf("\n\n");
    if (index >= 0) {
      const block = state.buffer.slice(0, index);
      state.buffer = state.buffer.slice(index + 2);
      const line = block.split("\n").find((item) => item.startsWith("data: "));
      if (line) return JSON.parse(line.slice(6));
      continue;
    }
    if (Date.now() > end) throw new Error("timed out waiting for an SSE event");
    const { value, done } = await reader.read();
    if (done) throw new Error("SSE stream closed");
    state.buffer += decoder.decode(value, { stream: true });
  }
}

test("live snapshot and page expose SSE and control buttons", { timeout: 30_000 }, async (t) => {
  const s = startServer(t);
  const port = await s.portReady;
  const snapshot = await (await fetch(`http://127.0.0.1:${port}/api/live`)).json();
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.shiftId, "shift-dash");
  assert.equal(snapshot.paused, false);
  assert.equal(snapshot.stopRequested, false);
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.current.key, "a");
  assert.equal(snapshot.current.step, "fix");
  assert.equal(snapshot.done, 0);
  assert.equal(snapshot.total, 2);

  const page = await (await fetch(`http://127.0.0.1:${port}/live`)).text();
  assert.ok(page.includes('new EventSource("/api/events")'));
  assert.ok(page.includes('fetch("/api/control"'));
  assert.ok(page.includes('id="btn-pause"'));
  assert.ok(page.includes('id="btn-stop"'));
  assert.ok(page.includes("Pause holds before the next step"));
  const start = page.indexOf("<script>") + "<script>".length;
  const end = page.lastIndexOf("</script>");
  const { Script } = await import("node:vm");
  assert.doesNotThrow(() => new Script(page.slice(start, end)));
});

test("control API pauses and unpauses via sentinels and rejects bad requests", { timeout: 30_000 }, async (t) => {
  const s = startServer(t);
  const port = await s.portReady;
  const pause = await post(port, { action: "pause" });
  assert.equal(pause.status, 200);
  assert.equal(pause.data.ok, true);
  assert.equal(pause.data.paused, true);
  assert.equal(pause.data.snapshot.paused, true);
  assert.equal(existsSync(join(s.stateDir, "PAUSE")), true);
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/live`)).json()).paused, true);

  const unpause = await post(port, { action: "unpause" });
  assert.equal(unpause.status, 200);
  assert.equal(unpause.data.paused, false);
  assert.equal(existsSync(join(s.stateDir, "PAUSE")), false);
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/live`)).json()).paused, false);

  const unknown = await post(port, { action: "explode" });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.ok, false);
  assert.equal((await post(port, {})).status, 400);
  const getControl = await fetch(`http://127.0.0.1:${port}/api/control`);
  assert.equal(getControl.status, 405);
  const badJson = await fetch(`http://127.0.0.1:${port}/api/control`, { method: "POST", body: "{nope" });
  assert.equal(badJson.status, 400);
  const huge = await fetch(`http://127.0.0.1:${port}/api/control`, { method: "POST", body: "x".repeat(5000) });
  assert.equal(huge.status, 413);
});

test("control stop writes STOP and SIGTERMs the locked pid", { timeout: 30_000 }, async (t) => {
  const s = startServer(t);
  const port = await s.portReady;
  const worker = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
  });
  const exited = new Promise((resolveExit) => worker.once("exit", (code, signal) => resolveExit({ code, signal })));
  writeFileSync(join(s.stateDir, "shift.pid"), JSON.stringify({ pid: worker.pid, shiftId: "shift-dash", startedAt: "2026-12-19T10:00:00.000Z" }));
  const before = await (await fetch(`http://127.0.0.1:${port}/api/live`)).json();
  assert.equal(before.running, true);
  const stop = await post(port, { action: "stop" });
  assert.equal(stop.status, 200);
  assert.equal(stop.data.ok, true);
  assert.equal(stop.data.stopRequested, true);
  assert.equal(stop.data.signalled, true);
  assert.equal(stop.data.pid, worker.pid);
  assert.equal(stop.data.snapshot.stopRequested, true);
  assert.equal(existsSync(join(s.stateDir, "STOP")), true);
  const result = await Promise.race([exited, sleep(3000).then(() => null)]);
  assert.ok(result, "SIGTERM should end the locked worker");
});

test("SSE sends an initial snapshot and pushes updates after a control action", { timeout: 30_000 }, async (t) => {
  const s = startServer(t);
  const port = await s.portReady;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const state = { buffer: "" };
  const first = await nextData(reader, decoder, state);
  assert.equal(first.ok, true);
  assert.equal(first.shiftId, "shift-dash");
  assert.equal(first.paused, false);

  await post(port, { action: "pause" });
  let pushed = await nextData(reader, decoder, state);
  if (pushed.paused !== true) pushed = await nextData(reader, decoder, state);
  assert.equal(pushed.paused, true);
  controller.abort();
  await reader.cancel().catch(() => {});
});

test("control API queues skip/retry keys for a running shift and snapshots retryable items", { timeout: 30_000 }, async (t) => {
  const s = startServer(t);
  const port = await s.portReady;
  const idle = await post(port, { action: "skip", key: "a" });
  assert.equal(idle.status, 409);
  assert.match(idle.data.error, /no shift is running/);

  const worker = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
  });
  writeFileSync(join(s.stateDir, "shift.pid"), JSON.stringify({ pid: worker.pid, shiftId: "shift-dash" }));
  const snap = await (await fetch(`http://127.0.0.1:${port}/api/live`)).json();
  assert.equal(snap.running, true);
  assert.deepEqual(snap.retryable, []);

  assert.equal((await post(port, { action: "skip", key: "bad key!" })).status, 400);
  assert.equal((await post(port, { action: "skip", key: "missing" })).status, 404);
  const skip = await post(port, { action: "skip", key: "a" });
  assert.equal(skip.status, 200);
  assert.equal(skip.data.ok, true);
  assert.equal(skip.data.action, "skip");
  assert.equal(skip.data.key, "a");
  assert.equal(skip.data.queued, true);
  assert.deepEqual(JSON.parse(readFileSync(join(s.stateDir, "SKIP"), "utf8")), ["a"]);
  await post(port, { action: "skip", key: "a" });
  assert.deepEqual(JSON.parse(readFileSync(join(s.stateDir, "SKIP"), "utf8")), ["a"], "queued keys are deduplicated");

  const notYet = await post(port, { action: "retry", key: "b" });
  assert.equal(notYet.status, 409);
  assert.match(notYet.data.error, /only failed, skipped or reverted/);
  const changed = JSON.parse(JSON.stringify(LEDGER));
  changed.findings.b = { status: "failed", attempts: 1, reason: "rejected" };
  writeFileSync(join(s.stateDir, "ledger.json"), JSON.stringify(changed));
  const snap2 = await (await fetch(`http://127.0.0.1:${port}/api/live`)).json();
  assert.equal(snap2.retryable.length, 1);
  assert.equal(snap2.retryable[0].key, "b");
  assert.equal(snap2.retryable[0].status, "failed");
  const retry = await post(port, { action: "retry", key: "b" });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.ok, true);
  assert.equal(retry.data.action, "retry");
  assert.deepEqual(JSON.parse(readFileSync(join(s.stateDir, "RETRY"), "utf8")), ["b"]);

  const page = await (await fetch(`http://127.0.0.1:${port}/live`)).text();
  assert.ok(page.includes('id="ops-card"'));
  assert.ok(page.includes('id="btn-skip"'));
  assert.ok(page.includes("Skip current"));
  assert.ok(page.includes("data-retry-key"));
});
