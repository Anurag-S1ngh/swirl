import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FINAL_STATUSES, Ledger } from "../src/ledger.js";
import { appendJsonLine, readJson, readJsonLines, writeJsonAtomic } from "../src/store.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "swirl-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const queue = [
  { key: "f1", file: "server/auth/login.js", line: 10, rule: "javascript:S2486", score: 70 },
  { key: "f2", file: "server/model/monitor.js", line: 20, rule: "javascript:S2486", score: 85 },
  { key: "f3", file: "server/database.js", line: 30, rule: "javascript:S2486", score: 60 },
  { key: "f4", file: "server/lib/logging.js", line: 40, rule: "javascript:S2486", score: 10 },
  { key: "f5", file: "server/util/format.js", line: 50, rule: "javascript:S9999", score: 20 }
];

test("FINAL_STATUSES is exactly the set of terminal statuses", () => {
  assert.ok(FINAL_STATUSES instanceof Set);
  assert.deepEqual([...FINAL_STATUSES].sort(), ["failed", "pr_opened", "skipped"]);
});

test("Ledger.start seeds a ranked queue, zero restarts, metadata, and persists to disk", (t) => {
  const file = join(tempDir(t), "nested", "state", "ledger.json");
  const ledger = new Ledger(file);
  assert.equal(ledger.exists, false);
  assert.equal(ledger.data, null);

  const data = ledger.start(queue, { mode: "stub", target: "/tmp/target", sonarProject: "org_proj" });

  assert.equal(ledger.exists, true);
  assert.match(data.shiftId, /^shift-\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{8}$/);
  assert.equal(data.restarts, 0);
  assert.equal(data.finishedAt, undefined);
  assert.equal(data.mode, "stub");
  assert.equal(data.target, "/tmp/target");
  assert.equal(data.sonarProject, "org_proj");
  assert.ok(!Number.isNaN(Date.parse(data.startedAt)));
  assert.deepEqual(data.queue, queue);
  assert.deepEqual(Object.keys(data.findings), ["f1", "f2", "f3", "f4", "f5"]);
  for (const finding of queue) assert.deepEqual(ledger.data.findings[finding.key], { status: "ranked" });
  assert.equal(ledger.shiftId, data.shiftId);
  assert.deepEqual(ledger.queue, queue);
  assert.equal(ledger.status("f1"), "ranked");

  assert.ok(existsSync(file), "start() should write the ledger file");
  assert.deepEqual(readJson(file), data);
  // Meta cannot clobber the queue or per-finding map.
  const other = new Ledger(join(tempDir(t), "ledger.json"));
  const seeded = other.start(queue.slice(0, 1), { mode: "live" });
  assert.deepEqual(seeded.queue, queue.slice(0, 1));
  assert.equal(seeded.findings.f1.status, "ranked");
});

test("Ledger.start generates distinct shift ids", (t) => {
  const dir = tempDir(t);
  const ids = new Set();
  for (let i = 0; i < 5; i += 1) {
    ids.add(new Ledger(join(dir, `l${i}.json`)).start(queue).shiftId);
  }
  assert.equal(ids.size, 5);
});

test("Ledger.update merges a patch, stamps updatedAt, and persists", (t) => {
  const file = join(tempDir(t), "ledger.json");
  const ledger = new Ledger(file);
  ledger.start(queue);
  const before = Date.now();

  ledger.update("f2", { status: "fixing", startedAt: "2026-01-01T00:00:00.000Z" });
  ledger.update("f2", { status: "fixed", lastStep: "fix" });

  const entry = ledger.data.findings.f2;
  assert.equal(entry.status, "fixed");
  assert.equal(entry.lastStep, "fix");
  assert.equal(entry.startedAt, "2026-01-01T00:00:00.000Z", "earlier fields must be preserved across updates");
  assert.ok(Date.parse(entry.updatedAt) >= before - 1000 && Date.parse(entry.updatedAt) <= Date.now() + 1000);
  assert.equal(ledger.status("f1"), "ranked", "other findings are untouched");

  const onDisk = readJson(file);
  assert.equal(onDisk.findings.f2.status, "fixed");
  assert.equal(onDisk.findings.f2.lastStep, "fix");
  assert.equal(onDisk.findings.f1.status, "ranked");
});

test("Ledger.pending returns unfinished findings in queue order, skipping every FINAL_STATUS", (t) => {
  const ledger = new Ledger(join(tempDir(t), "ledger.json"));
  ledger.start(queue);
  assert.deepEqual(ledger.pending().map((f) => f.key), ["f1", "f2", "f3", "f4", "f5"]);

  // Finish findings out of queue order; transitions through non-final states keep them pending.
  ledger.update("f4", { status: "failed" });
  ledger.update("f3", { status: "fixing" });
  ledger.update("f1", { status: "pr_opened" });
  ledger.update("f2", { status: "fixed" });
  assert.deepEqual(ledger.pending().map((f) => f.key), ["f2", "f3", "f5"]);

  ledger.update("f5", { status: "skipped" });
  ledger.update("f2", { status: "failed" });
  assert.deepEqual(ledger.pending().map((f) => f.key), ["f3"]);

  // pending() returns the actual queue entries, not copies, and never reorders the queue.
  assert.strictEqual(ledger.pending()[0], queue[2]);
  ledger.update("f3", { status: "pr_opened" });
  assert.deepEqual(ledger.pending(), []);
  assert.deepEqual(ledger.queue.map((f) => f.key), ["f1", "f2", "f3", "f4", "f5"]);
});

test("Ledger.noteRestart increments restarts and persists each time", (t) => {
  const file = join(tempDir(t), "ledger.json");
  const ledger = new Ledger(file);
  ledger.start(queue);
  assert.equal(ledger.data.restarts, 0);

  ledger.noteRestart();
  assert.equal(ledger.data.restarts, 1);
  assert.equal(readJson(file).restarts, 1);

  ledger.noteRestart();
  assert.equal(ledger.data.restarts, 2);
  assert.equal(new Ledger(file).data.restarts, 2);
});

test("Ledger.finish stamps finishedAt and persists it", (t) => {
  const file = join(tempDir(t), "ledger.json");
  const ledger = new Ledger(file);
  ledger.start(queue);
  ledger.finish();
  assert.ok(!Number.isNaN(Date.parse(ledger.data.finishedAt)));
  assert.equal(readJson(file).finishedAt, ledger.data.finishedAt);
});

test("Ledger state survives across new Ledger(file) instances", (t) => {
  const file = join(tempDir(t), "state", "ledger.json");
  const writer = new Ledger(file);
  writer.start(queue, { mode: "stub" });
  writer.update("f1", { status: "pr_opened", lastStep: "open_pr" });
  writer.update("f2", { status: "fixing", lastStep: "fix" });
  writer.noteRestart();

  const reader = new Ledger(file);
  assert.equal(reader.exists, true);
  assert.equal(reader.shiftId, writer.shiftId);
  assert.equal(reader.data.mode, "stub");
  assert.equal(reader.data.restarts, 1);
  assert.equal(reader.status("f1"), "pr_opened");
  assert.equal(reader.status("f2"), "fixing");
  assert.equal(reader.data.findings.f2.lastStep, "fix");
  assert.deepEqual(reader.pending().map((f) => f.key), ["f2", "f3", "f4", "f5"]);

  reader.update("f2", { status: "pr_opened" });
  reader.finish();
  const third = new Ledger(file);
  assert.equal(third.status("f2"), "pr_opened");
  assert.equal(third.data.restarts, 1);
  assert.ok(typeof third.data.finishedAt === "string");
});

test("store.writeJsonAtomic creates parent dirs, writes pretty JSON with newline, and leaves no temp file", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "a", "b", "data.json");

  writeJsonAtomic(file, { hello: "world", n: 1 });

  assert.equal(readFileSync(file, "utf8"), `${JSON.stringify({ hello: "world", n: 1 }, null, 2)}\n`);
  assert.deepEqual(readdirSync(join(dir, "a", "b")), ["data.json"]);

  // Overwrite replaces the previous version in place without leftover temp files.
  writeJsonAtomic(file, [1, 2, 3]);
  assert.deepEqual(readJson(file), [1, 2, 3]);
  assert.deepEqual(readdirSync(join(dir, "a", "b")), ["data.json"]);
});

test("store.readJson returns parsed JSON, falls back only when the file is missing", (t) => {
  const dir = tempDir(t);
  const missing = join(dir, "missing.json");
  assert.equal(readJson(missing), null);
  assert.deepEqual(readJson(missing, { fallback: true }), { fallback: true });

  const file = join(dir, "values.json");
  for (const value of [{ a: 1 }, [1, "two"], "string", 42, false, 0, null, ""]) {
    writeJsonAtomic(file, value);
    assert.deepEqual(readJson(file, "sentinel"), value);
  }

  const corrupt = join(dir, "corrupt.json");
  writeFileSync(corrupt, "{not json");
  assert.throws(() => readJson(corrupt), SyntaxError);
});

test("store.appendJsonLine and readJsonLines round-trip JSONL, ignoring blank lines", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "deep", "effects.jsonl");

  assert.deepEqual(readJsonLines(file), [], "missing file reads as empty list");

  appendJsonLine(file, { phase: "start", key: "a", n: 1 });
  appendJsonLine(file, { phase: "end", key: "a", text: "héllo ✓" });
  assert.deepEqual(readJsonLines(file), [
    { phase: "start", key: "a", n: 1 },
    { phase: "end", key: "a", text: "héllo ✓" }
  ]);
  assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 2, "each append writes one line");

  writeFileSync(file, '{"a":1}\n\n{"b":2}\n\n');
  assert.deepEqual(readJsonLines(file), [{ a: 1 }, { b: 2 }]);
});
