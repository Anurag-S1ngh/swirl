#!/usr/bin/env node
/**
 * Builds runs/index.html (shift history: totals, sparkline, per-shift delta vs previous)
 * and runs/badge.svg (README badge for the latest complete shift).
 * Reads runs/*.report.md (numbers) and the matching .jsonl (time window, finished/stopped).
 * Run with: npm run index
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNS = join(ROOT, "runs");
const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const parseCost = (cost) => Number.parseFloat(String(cost).slice(1)) || 0;

function stamp(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${hh}:${mm}`;
}

function statNumber(part) {
  return Number.parseInt(part, 10) || 0;
}

function parseStats(line) {
  const text = line.replaceAll("**", "");
  const parts = text.split(" · ").map((part) => part.trim());
  const stats = { duration: parts[0] ?? "", fixed: 0, total: 0, skipped: 0, failed: 0, reverted: 0, unfinished: 0, cost: "", restarts: 0 };
  for (const part of parts.slice(1)) {
    if (part.endsWith(" fixed") && part.includes(" of ")) {
      const bits = part.split(" ");
      stats.fixed = statNumber(bits[0]);
      stats.total = statNumber(bits[2]);
    } else if (part.endsWith(" skipped")) stats.skipped = statNumber(part);
    else if (part.endsWith(" failed")) stats.failed = statNumber(part);
    else if (part.endsWith(" reverted")) stats.reverted = statNumber(part);
    else if (part.endsWith(" unfinished")) stats.unfinished = statNumber(part);
    else if (part.startsWith("$")) stats.cost = part.split(" ")[0];
    else if (part.includes("restart")) stats.restarts = statNumber(part);
  }
  return stats;
}

function parseLogRows(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function timeRange(rows) {
  let startedAt = "";
  let endedAt = "";
  for (const row of rows) {
    if (typeof row.ts !== "string") continue;
    if (!startedAt || row.ts < startedAt) startedAt = row.ts;
    if (!endedAt || row.ts > endedAt) endedAt = row.ts;
  }
  return { startedAt, endedAt };
}

function readLog(file) {
  if (!existsSync(file)) return { startedAt: "", endedAt: "", finished: false, stopped: false, patrols: 0 };
  const rows = parseLogRows(readFileSync(file, "utf8"));
  return {
    ...timeRange(rows),
    finished: rows.some((row) => row.event === "shift.finished"),
    stopped: rows.some((row) => row.event === "shift.stopped"),
    patrols: rows.filter((row) => row.event === "patrol.checked").length
  };
}

function readShift(mdFile) {
  const md = readFileSync(join(RUNS, mdFile), "utf8");
  const lines = md.split("\n");
  const [name, shiftId] = lines[0].replace(/^# /, "").split(" morning report — ");
  const statsLine = lines.find((line) => line.startsWith("**")) ?? "";
  const base = mdFile.replace(".report.md", "");
  const log = readLog(join(RUNS, `${base}.jsonl`));
  return {
    name: name ?? "Shift",
    shiftId: shiftId ?? base,
    stats: parseStats(statsLine),
    htmlFile: `${base}.report.html`,
    mdFile,
    window: log.startedAt && log.endedAt ? `${stamp(log.startedAt)} → ${stamp(log.endedAt)} UTC` : "",
    startedAt: log.startedAt,
    finished: log.finished,
    stopped: log.stopped
  };
}

const badge = (text, tone) => `<span class="pill ${tone}">${escapeHtml(text)}</span>`;

function shiftPills(s) {
  const pills = [badge(`${s.fixed} of ${s.total} fixed`, "pill-green")];
  if (s.skipped) pills.push(badge(`${s.skipped} skipped`, "pill-yellow"));
  if (s.failed) pills.push(badge(`${s.failed} failed`, "pill-coral"));
  if (s.reverted) pills.push(badge(`${s.reverted} reverted`, "pill-lilac"));
  if (s.unfinished) pills.push(badge(`${s.unfinished} unfinished`, "pill-stone"));
  pills.push(badge(`${s.cost} estimated`, "pill-mint"));
  if (s.restarts) pills.push(badge(plural(s.restarts, "restart"), "pill-stone"));
  return pills.join("");
}

function deltaText(shift, prev) {
  if (!prev) return "";
  const dFixed = shift.stats.fixed - prev.stats.fixed;
  const dCost = parseCost(shift.stats.cost) - parseCost(prev.stats.cost);
  const fixedPart = `${dFixed >= 0 ? "+" : ""}${dFixed} fixed`;
  const costPart = `${dCost >= 0 ? "+" : "-"}$${Math.abs(dCost).toFixed(2)} cost`;
  return `vs previous shift: ${fixedPart}, ${costPart}`;
}

function shiftCard(shift, latest, prev) {
  const s = shift.stats;
  const early = shift.stopped && !shift.finished;
  const state = badge(early ? "stopped early" : "complete", early ? "pill-coral" : "pill-green");
  const latestHtml = latest ? badge("latest", "pill-ink") : "";
  const delta = deltaText(shift, prev);
  const deltaHtml = delta ? `\n<p class="shift-delta">${escapeHtml(delta)}</p>` : "";
  return `<li class="shift">
<div class="shift-head">${state}${latestHtml}<span class="shift-when">${escapeHtml(shift.window)}</span><span class="shift-dur">${escapeHtml(s.duration)}</span></div>
<p class="shift-id">${escapeHtml(shift.shiftId)}</p>
<div class="shift-pills">${shiftPills(s)}</div>${deltaHtml}
<div class="shift-links"><a class="open" href="${escapeHtml(shift.htmlFile)}">Open report →</a><a href="${escapeHtml(shift.mdFile)}">Markdown</a></div>
</li>`;
}

function sparkline(values) {
  if (values.length < 2) return "";
  const max = Math.max(...values, 1);
  const width = 120;
  const height = 28;
  const pad = 4;
  const step = (width - pad * 2) / (values.length - 1);
  const points = values.map((v, i) => `${Math.round(pad + i * step)},${Math.round(height - pad - (v / max) * (height - pad * 2))}`);
  const last = points.at(-1).split(",");
  return `<svg class="spark" viewBox="0 0 ${width} ${height}" role="img" aria-label="PRs per shift"><polyline points="${points.join(" ")}" fill="none" stroke="#16a866" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${last[0]}" cy="${last[1]}" r="3" fill="#16a866"/></svg>`;
}

function totalsHtml(sorted) {
  const totalPrs = sorted.reduce((sum, s) => sum + s.stats.fixed, 0);
  const totalCost = sorted.reduce((sum, s) => sum + parseCost(s.stats.cost), 0);
  const avg = totalPrs ? totalCost / totalPrs : 0;
  const chrono = sorted.slice().reverse();
  const spark = sparkline(chrono.map((s) => s.stats.fixed));
  const sparkHtml = spark ? `<div class="spark-wrap">${spark}<span>PRs per shift</span></div>` : "";
  return `<div class="totals">
<div class="total"><b>${sorted.length}</b><span>shift${sorted.length === 1 ? "" : "s"}</span></div>
<div class="total"><b>${totalPrs}</b><span>PRs opened</span></div>
<div class="total"><b>$${totalCost.toFixed(2)}</b><span>total estimated cost</span></div>
<div class="total"><b>$${avg.toFixed(2)}</b><span>avg per PR</span></div>
${sparkHtml}</div>`;
}

const STYLE = `
:root { color-scheme: light; --paper: #f7f5ef; --card: #ffffff; --ink: #1f1d1a; --muted: #6b665d; --line: #e8e3d8; --soft: #f4f1ea; }
* { box-sizing: border-box; }
body { margin: 0; background: radial-gradient(900px 420px at 100% -8%, #e9f1ff 0%, rgba(233, 241, 255, 0) 62%), radial-gradient(700px 380px at -8% 18%, #fff3d6 0%, rgba(255, 243, 214, 0) 60%), var(--paper); color: var(--ink); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; }
main { max-width: 860px; margin: 0 auto; padding: 64px 24px 72px; }
h1 { margin: 0; font-family: ui-rounded, "SF Pro Rounded", "Avenir Next", "Segoe UI", system-ui, sans-serif; font-size: clamp(36px, 5.8vw, 54px); font-weight: 800; letter-spacing: -.03em; line-height: 1; }
h1 .accent { color: #f0552d; }
.sub { margin: 14px 0 22px; color: var(--muted); font-size: 15px; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; background: var(--soft); padding: 1px 5px; border-radius: 5px; }
.totals { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 24px; margin: 0 0 22px; padding: 16px 20px; background: var(--card); border: 1px solid var(--line); border-radius: 20px; box-shadow: 0 1px 0 rgba(31, 29, 26, .02), 0 24px 48px -38px rgba(31, 29, 26, .25); }
.total { display: flex; flex-direction: column; gap: 1px; }
.total b { font-family: ui-rounded, "SF Pro Rounded", "Avenir Next", "Segoe UI", system-ui, sans-serif; font-size: 22px; font-weight: 800; letter-spacing: -.02em; line-height: 1.1; font-variant-numeric: tabular-nums; }
.total span { font-size: 11px; font-weight: 700; letter-spacing: .07em; text-transform: uppercase; color: var(--muted); }
.spark-wrap { margin-left: auto; display: flex; flex-direction: column; align-items: flex-end; gap: 2px; font-size: 11px; font-weight: 600; color: var(--muted); }
.spark { width: 120px; height: 28px; display: block; }
.list { list-style: none; margin: 0; padding: 0; display: grid; gap: 16px; }
.shift { background: var(--card); border: 1px solid var(--line); border-radius: 24px; padding: 20px 22px; box-shadow: 0 1px 0 rgba(31, 29, 26, .02), 0 24px 48px -38px rgba(31, 29, 26, .25); }
.shift-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
.shift-when { font-size: 13px; font-weight: 600; color: #3f3b34; font-variant-numeric: tabular-nums; }
.shift-dur { font-size: 12px; color: var(--muted); margin-left: auto; font-weight: 600; }
.shift-id { margin: 0 0 12px; font-size: 12px; color: #8a8579; overflow-wrap: anywhere; }
.shift-pills { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.shift-delta { margin: 0 0 12px; font-size: 12px; color: var(--muted); font-weight: 600; }
.pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; line-height: 1.4; background: var(--soft); color: #3f3b34; white-space: nowrap; }
.pill-green { background: #e2f6ec; color: #0b5e3a; }
.pill-yellow { background: #fff3d1; color: #6b4a00; }
.pill-coral { background: #ffe9e1; color: #8a2a10; }
.pill-lilac { background: #ede8ff; color: #4f3bb0; }
.pill-mint { background: #e6f4ec; color: #2f6b55; }
.pill-stone { background: var(--soft); color: #555149; }
.pill-ink { background: var(--ink); color: #fff; }
.shift-links { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; font-size: 12.5px; }
.shift-links a { color: #1d4ed8; text-decoration-thickness: 1px; text-underline-offset: 2px; font-weight: 600; }
.shift-links a.open { display: inline-flex; align-items: center; padding: 7px 14px; border-radius: 999px; background: var(--ink); color: #fff; text-decoration: none; }
.shift-links a:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; border-radius: 8px; }
footer { margin-top: 32px; padding-top: 18px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; }
@media (max-width: 600px) {
  main { padding: 36px 16px 52px; }
  .shift { padding: 18px 16px; border-radius: 20px; }
  .shift-dur { margin-left: 0; }
  .spark-wrap { margin-left: 0; }
}
`.trim();

function renderIndex(shifts, projectName) {
  const sorted = shifts.slice().sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  const latestId = sorted.length ? sorted[0].shiftId : "";
  const cards = sorted.map((s, i) => shiftCard(s, s.shiftId === latestId, sorted[i + 1])).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(projectName)} — all shifts</title>
<style>
${STYLE}
</style>
</head>
<body>
<main>
<header>
<h1>${escapeHtml(projectName)} shift history<span class="accent">.</span></h1>
<p class="sub">Every committed morning report in <code>runs/</code>, newest first.</p>
</header>
${totalsHtml(sorted)}
<ol class="list">
${cards}
</ol>
<footer>Generated from runs/*.report.md by scripts/shift-index.js.</footer>
</main>
</body>
</html>
`;
}

function badgeSvg(shift, projectName) {
  const s = shift.stats;
  const left = projectName;
  const right = `${s.fixed}/${s.total} fixed · gate OK`;
  const leftW = Math.round(22 + left.length * 8.4);
  const rightW = Math.round(26 + right.length * 7.4);
  const width = leftW + rightW;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="36" viewBox="0 0 ${width} 36" role="img" aria-label="${escapeHtml(left)}: ${escapeHtml(right)}">
<rect x="0" y="0" width="${width}" height="36" rx="18" fill="#1f1d1a"/>
<rect x="${leftW}" y="0" width="${rightW}" height="36" rx="18" fill="#16a866"/>
<rect x="${leftW}" y="0" width="18" height="36" fill="#16a866"/>
<text x="14" y="23" fill="#ffffff" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="13.5" font-weight="700">${escapeHtml(left)}</text>
<text x="${leftW + 13}" y="23" fill="#ffffff" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="13.5" font-weight="700">${escapeHtml(right)}</text>
</svg>
`;
}

const files = readdirSync(RUNS).filter((f) => f.endsWith(".report.md")).sort();
const shifts = files.map(readShift);
const projectName = shifts.length ? shifts[0].name : "Shift";
const sorted = shifts.slice().sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
writeFileSync(join(RUNS, "index.html"), renderIndex(shifts, projectName));
const latest = sorted.find((s) => s.finished) ?? sorted[0];
if (latest) {
  writeFileSync(join(RUNS, "badge.svg"), badgeSvg(latest, projectName));
  console.log("runs/badge.svg — " + projectName + " " + latest.stats.fixed + "/" + latest.stats.total + " fixed");
}
console.log(`runs/index.html — ${plural(shifts.length, "shift")}`);
