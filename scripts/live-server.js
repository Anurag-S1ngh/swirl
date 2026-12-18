#!/usr/bin/env node
/**
 * Local live dashboard for a running shift.
 *   /live      -> dashboard page (polls /api/live every 2.5s)
 *   /api/live  -> JSON snapshot from .state/ledger.json + latest events in runs/*.jsonl
 *   /report    -> redirect to the latest report in runs/ (once written)
 *   /runs/<f>  -> serves files from runs/
 * Run with: npm run live   (PORT=4317 by default)
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATE = join(ROOT, ".state");
const RUNS = join(ROOT, "runs");
const PORT = Number(process.env.PORT || process.argv[2] || 4317);
const DONE_STATUSES = new Set(["pr_opened", "fixed", "refactored", "skipped", "failed", "reverted"]);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function projectName() {
  const pkg = readJson(join(ROOT, "package.json"));
  const name = pkg && typeof pkg.name === "string" ? pkg.name : "Shift";
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function latestLogEvents(limit) {
  const files = existsSync(RUNS) ? readdirSync(RUNS).filter((f) => f.endsWith(".jsonl")).sort() : [];
  const newest = files.at(-1);
  if (!newest) return { file: "", events: [] };
  const rows = readFileSync(join(RUNS, newest), "utf8")
    .split("\n")
    .filter(Boolean)
    .slice(-120)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  return { file: newest, events: rows.slice(-limit) };
}

function findCurrent(queue, findings) {
  let current = null;
  let done = 0;
  const counts = {};
  for (const item of queue) {
    const fd = findings[item.key] ?? {};
    const status = fd.status ?? "ranked";
    counts[status] = (counts[status] ?? 0) + 1;
    if (DONE_STATUSES.has(status)) {
      done += 1;
      continue;
    }
    if (!current && status !== "ranked") {
      current = {
        key: item.key,
        file: item.file ?? "",
        line: item.line ?? null,
        rule: item.rule ?? "",
        status,
        step: fd.lastStep ?? "",
        attempt: fd.attempts ?? 0
      };
    }
  }
  return { current, done, counts };
}

function buildSnapshot() {
  const ledger = readJson(join(STATE, "ledger.json"));
  if (!ledger) return { ok: false, error: "No ledger in .state yet — start a shift first (npm run start:live or npm run night-shift)." };
  const queue = Array.isArray(ledger.queue) ? ledger.queue : [];
  const findings = ledger.findings ?? {};
  const { current, done, counts } = findCurrent(queue, findings);
  const log = latestLogEvents(12);
  const cost = Number(ledger.costUsd) || 0;
  const budget = Number(ledger.budgets?.maxUsdPerShift) || 0;
  return {
    ok: true,
    shiftId: ledger.shiftId ?? "",
    mode: ledger.mode ?? "",
    startedAt: ledger.startedAt ?? "",
    finishedAt: ledger.finishedAt ?? null,
    stoppedReason: ledger.stoppedReason ?? null,
    done,
    total: queue.length,
    counts,
    costUsd: Math.round(cost * 100) / 100,
    budgetUsd: budget,
    restarts: ledger.restarts ?? 0,
    current,
    events: log.events,
    logFile: log.file,
    updatedAt: new Date().toISOString()
  };
}

function latestReport() {
  if (!existsSync(RUNS)) return "";
  const files = readdirSync(RUNS).filter((f) => f.endsWith(".report.html")).sort();
  return files.at(-1) ?? "";
}

function renderPage(name) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name} — live shift</title>
<style>
:root { color-scheme: light; --paper: #f7f5ef; --card: #fff; --ink: #1f1d1a; --muted: #6b665d; --line: #e8e3d8; --soft: #f4f1ea; }
* { box-sizing: border-box; }
body { margin: 0; background: radial-gradient(900px 420px at 100% -8%, #e9f1ff 0%, rgba(233, 241, 255, 0) 62%), radial-gradient(700px 380px at -8% 18%, #fff3d6 0%, rgba(255, 243, 214, 0) 60%), var(--paper); color: var(--ink); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; }
main { max-width: 860px; margin: 0 auto; padding: 56px 24px 72px; }
h1 { margin: 0; font-family: ui-rounded, "SF Pro Rounded", "Avenir Next", "Segoe UI", system-ui, sans-serif; font-size: clamp(34px, 5.4vw, 52px); font-weight: 800; letter-spacing: -.03em; line-height: 1; }
h1 .accent { color: #f0552d; }
.sub { margin: 14px 0 24px; color: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 24px; padding: 20px 22px; margin-bottom: 16px; box-shadow: 0 1px 0 rgba(31, 29, 26, .02), 0 24px 48px -38px rgba(31, 29, 26, .25); }
.card h2 { margin: 0 0 12px; font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #777164; }
.row { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 10px; }
.row b { font-family: ui-rounded, "SF Pro Rounded", "Avenir Next", system-ui, sans-serif; font-size: 26px; font-weight: 800; letter-spacing: -.02em; }
.row span { color: var(--muted); font-size: 12.5px; font-weight: 600; }
.bar { height: 10px; border-radius: 999px; background: var(--soft); overflow: hidden; }
.bar i { display: block; height: 100%; border-radius: 999px; background: #16a866; transition: width .4s ease; }
.stats { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 16px; }
.tile { flex: 1 1 150px; background: #fff; border: 1px solid var(--line); border-radius: 20px; padding: 14px 16px 13px; display: flex; flex-direction: column; gap: 2px; }
.tile span { font-size: 10.5px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #777164; }
.tile b { font-family: ui-rounded, "SF Pro Rounded", "Avenir Next", system-ui, sans-serif; font-size: 24px; font-weight: 800; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.tile small { color: var(--muted); font-size: 11.5px; }
#current { margin: 0; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
#events { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
#events li { display: grid; grid-template-columns: auto 1fr; gap: 10px; align-items: baseline; font-size: 12.5px; color: #4a463e; }
#events time { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: #fff; background: var(--ink); padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
.links { margin: 22px 0 0; font-size: 13px; font-weight: 600; }
.links a { color: #1d4ed8; text-decoration-thickness: 1px; text-underline-offset: 2px; }
@media (max-width: 600px) { main { padding: 36px 16px 52px; } .card { padding: 18px 16px; border-radius: 20px; } }
</style>
</head>
<body>
<main>
<header>
<h1>${name} live shift<span class="accent">.</span></h1>
<p class="sub" id="status-line">Connecting…</p>
</header>
<section class="card">
<div class="row"><b id="progress-count">– / –</b><span id="elapsed"></span></div>
<div class="bar"><i id="progress-fill" style="width:0%"></i></div>
</section>
<div class="stats">
<div class="tile"><span>Fixed</span><b id="t-fixed">0</b></div>
<div class="tile"><span>Needs a human</span><b id="t-human">0</b></div>
<div class="tile"><span>Failed / reverted</span><b id="t-bad">0</b></div>
<div class="tile"><span>Cost</span><b id="t-cost">$0.00</b><small id="t-budget"></small></div>
</div>
<section class="card"><h2>Current step</h2><p id="current">Waiting for the first snapshot…</p></section>
<section class="card"><h2>Latest events</h2><ul id="events"></ul></section>
<p class="links"><a href="/report">Open latest report →</a></p>
</main>
<script>
(function () {
  function $(id) { return document.getElementById(id); }
  function esc(value) {
    return String(value == null ? "" : value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function fmtSpan(start, end) {
    if (!start || !end) return "";
    var seconds = Math.max(0, Math.floor((Date.parse(end) - Date.parse(start)) / 1000));
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    return h + "h " + m + "m";
  }
  function fmtElapsed(start) {
    return start ? fmtSpan(start, new Date().toISOString()) + " elapsed" : "";
  }
  function shortTime(ts) { return ts ? String(ts).slice(11, 19) : ""; }
  function render(d) {
    if (!d || !d.ok) {
      $("status-line").textContent = d && d.error ? d.error : "Waiting for the first snapshot…";
      return;
    }
    var running = !d.finishedAt && !d.stoppedReason;
    var state = running ? "Running" : d.stoppedReason ? "Stopped: " + d.stoppedReason : "Finished";
    $("status-line").textContent = state + " · " + d.shiftId + " · updated " + new Date(d.updatedAt).toLocaleTimeString();
    $("progress-count").textContent = d.done + " / " + d.total + " done";
    $("elapsed").textContent = d.finishedAt ? fmtSpan(d.startedAt, d.finishedAt) + " total" : fmtElapsed(d.startedAt);
    $("progress-fill").style.width = (d.total ? Math.round((d.done / d.total) * 100) : 0) + "%";
    $("t-fixed").textContent = String(d.counts.pr_opened || 0);
    $("t-human").textContent = String(d.counts.skipped || 0);
    $("t-bad").textContent = String((d.counts.failed || 0) + (d.counts.reverted || 0));
    $("t-cost").textContent = "$" + Number(d.costUsd || 0).toFixed(2);
    $("t-budget").textContent = d.budgetUsd ? Math.round((d.costUsd / d.budgetUsd) * 100) + "% of $" + d.budgetUsd + " cap" : "estimated";
    var cur = d.current;
    $("current").textContent = cur
      ? cur.file + (cur.line ? ":" + cur.line : "") + " · " + cur.status + (cur.step ? " · step " + cur.step : "") + (cur.attempt ? " · attempt " + cur.attempt : "")
      : (running ? "Between findings…" : "No finding in progress.");
    var list = $("events");
    var rows = (d.events || []).slice().reverse().map(function (e) {
      var line = e.event + (e.key ? " · " + e.key : "") + (e.agent ? " · " + e.agent : "") + (e.message ? " — " + e.message : e.reason ? " — " + e.reason : "");
      return "<li><time>" + esc(shortTime(e.ts)) + "</time><span>" + esc(line.slice(0, 170)) + "</span></li>";
    });
    list.innerHTML = rows.join("");
  }
  function poll() {
    fetch("/api/live").then(function (r) { return r.json(); }).then(render).catch(function (error) {
      $("status-line").textContent = "Lost connection to the shift: " + error;
    });
  }
  poll();
  setInterval(poll, 2500);
})();
</script>
</body>
</html>
`;
}

function send(res, status, type, body) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

function serveRunFile(name, res) {
  if (!name || name.includes("/") || name.includes("..") || name.includes("\\")) return send(res, 404, "text/plain; charset=utf-8", "Not found");
  const file = join(RUNS, name);
  if (!existsSync(file)) return send(res, 404, "text/plain; charset=utf-8", "Not found");
  let type = "text/plain; charset=utf-8";
  if (name.endsWith(".html")) type = "text/html; charset=utf-8";
  else if (name.endsWith(".svg")) type = "image/svg+xml";
  else if (name.endsWith(".json")) type = "application/json";
  let body = readFileSync(file);
  if (name.endsWith(".jsonl") || name.endsWith(".md")) body = body.toString("utf8");
  send(res, 200, type, body);
}

const server = createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path === "/api/live") return send(res, 200, "application/json; charset=utf-8", JSON.stringify(buildSnapshot()));
  if (path === "/" || path === "/live" || path === "/live.html") return send(res, 200, "text/html; charset=utf-8", renderPage(projectName()));
  if (path === "/report") {
    const latest = latestReport();
    if (!latest) return send(res, 404, "text/plain; charset=utf-8", "No report yet — it is written when the shift finishes.");
    res.writeHead(302, { Location: "/runs/" + encodeURIComponent(latest) });
    res.end();
    return;
  }
  if (path.startsWith("/runs/")) {
    let decoded = "";
    try { decoded = decodeURIComponent(path.slice(6)); } catch { decoded = ""; }
    return serveRunFile(decoded, res);
  }
  send(res, 404, "text/plain; charset=utf-8", "Not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`${projectName()} live dashboard: http://127.0.0.1:${PORT}/live`);
});
