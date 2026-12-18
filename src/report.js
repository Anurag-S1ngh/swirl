/**
 * Morning report for an overnight agent shift.
 *
 * Every number comes from the ledger and the run-log events. The only model-written parts are the
 * optional `prose` paragraph (a string, or `{ text, scariest }`) and `prose.scariest`.
 */

const FOOTER = "All numbers from the shift ledger; only the summary prose is model-written.";
const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const LIST_SECTIONS = [
  ["Needs a human", "skipped"],
  ["Failed", "failed"],
  ["Reverted", "reverted"],
  ["Unfinished", "unfinished"]
];

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

export function formatDuration(minutes) {
  const n = Number(minutes);
  const total = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  const h = Math.floor(total / 60);
  return h > 0 ? `${h}h ${total % 60}m` : `${total}m`;
}

const isHttps = (url) => typeof url === "string" && /^https:\/\//i.test(url.trim());
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function location(item) {
  if (!item.file) return "";
  if (item.line == null) return item.file;
  return `${item.file}:${item.line}`;
}

/* ---------- facts ---------- */

const findingBase = (item) => ({ key: item.key, file: item.file ?? "", line: item.line ?? null });

function prEntry(item, fd) {
  let url = "";
  if (typeof fd.pr?.url === "string") url = fd.pr.url;
  const attempts = Number.isFinite(fd.attempts) ? fd.attempts : 0;
  return {
    ...findingBase(item),
    rule: item.rule ?? "",
    url,
    attempts,
    strategy: fd.strategy ?? "",
    summary: fd.summary ?? ""
  };
}

function collectFindings(queue, findings) {
  const counts = { pr_opened: 0, skipped: 0, failed: 0, reverted: 0, unfinished: 0 };
  const lists = { pr_opened: [], skipped: [], failed: [], reverted: [], unfinished: [] };
  for (const item of queue) {
    const fd = findings[item.key] ?? {};
    let status = "unfinished";
    if (Object.hasOwn(counts, fd.status)) status = fd.status;
    counts[status] += 1;
    if (status === "pr_opened") {
      lists.pr_opened.push(prEntry(item, fd));
    } else {
      lists[status].push({ ...findingBase(item), reason: fd.reason ?? "" });
    }
  }
  return { counts, lists };
}

function summedCost(findings) {
  return Object.values(findings).reduce((sum, fd) => {
    const cost = Number(fd?.costUsd);
    if (Number.isFinite(cost)) return sum + cost;
    return sum;
  }, 0);
}

function resolveCost(ledger, findings) {
  if (ledger.costUsd != null) {
    const cost = Number(ledger.costUsd);
    if (Number.isFinite(cost)) return cost;
  }
  return summedCost(findings);
}

function compareResumeTime(a, b) {
  const bothKnown = Number.isFinite(a.ms) && Number.isFinite(b.ms);
  if (bothKnown) return a.ms - b.ms;
  return 0;
}

function eventResumes(log) {
  const resumes = [];
  for (const entry of log) {
    if (entry?.event !== "shift.resumed") continue;
    resumes.push({ ts: entry.ts, message: entry.message ?? "", ms: Date.parse(entry.ts) });
  }
  resumes.sort(compareResumeTime);
  return resumes.map(({ ts, message }) => ({ ts, message }));
}

function waitMinutes(entry) {
  const wait = Number(entry.waitMinutes);
  return Number.isFinite(wait) ? wait : 0;
}

function backoffMinutesOf(log) {
  let total = 0;
  for (const entry of log) {
    if (entry?.event === "tirion.backoff") total += waitMinutes(entry);
  }
  return round2(total);
}

function gateRejectionsIn(log) {
  return log.filter((entry) => entry?.event === "gate.rejected").length;
}

function resolveTiming(ledger, lastStamp, nowMs) {
  const startedAt = ledger.startedAt ?? null;
  const startMs = Date.parse(startedAt);
  let finishedAt = null;
  if (ledger.finishedAt != null) finishedAt = ledger.finishedAt;
  else if (lastStamp != null) finishedAt = new Date(lastStamp).toISOString();
  let endMs = lastStamp ?? nowMs;
  if (ledger.finishedAt) endMs = Date.parse(ledger.finishedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return { startedAt, finishedAt, durationMinutes: 0 };
  const minutes = Math.max(0, Math.round((endMs - startMs) / 60000));
  return { startedAt, finishedAt, durationMinutes: minutes };
}

function buildFacts(ledger, events, nowMs) {
  const queue = Array.isArray(ledger.queue) ? ledger.queue : [];
  const findings = ledger.findings ?? {};
  const { counts, lists } = collectFindings(queue, findings);
  const log = Array.isArray(events) ? events : [];
  const stamps = log.map((e) => Date.parse(e?.ts)).filter(Number.isFinite).sort((a, b) => a - b);
  const timing = resolveTiming(ledger, stamps.at(-1), nowMs);
  return {
    shiftId: ledger.shiftId ?? "",
    startedAt: timing.startedAt,
    finishedAt: timing.finishedAt,
    durationMinutes: timing.durationMinutes,
    total: queue.length,
    counts,
    costUsd: round2(resolveCost(ledger, findings)),
    restarts: ledger.restarts ?? 0,
    resumes: eventResumes(log),
    backoffMinutes: backoffMinutesOf(log),
    gateRejections: gateRejectionsIn(log),
    stoppedReason: ledger.stoppedReason ?? null,
    prs: lists.pr_opened,
    skipped: lists.skipped,
    failed: lists.failed,
    reverted: lists.reverted,
    unfinished: lists.unfinished
  };
}

/* ---------- prose ---------- */

const stringOrEmpty = (value) => (typeof value === "string" ? value : "");

function trimmedOrNull(value) {
  const trimmed = value.trim();
  return trimmed || null;
}

function resolveProse(prose) {
  if (typeof prose === "string") return { text: trimmedOrNull(prose), scariest: null };
  if (!prose || typeof prose !== "object") return { text: null, scariest: null };
  const rawText = typeof prose.text === "string" ? prose.text : stringOrEmpty(prose.summary);
  const scary = trimmedOrNull(stringOrEmpty(prose.scariest));
  return { text: trimmedOrNull(rawText), scariest: scary || null };
}

const fixedPhrase = (facts, unit) => `${facts.counts.pr_opened} of ${facts.total} ${unit}${facts.total === 1 ? "" : "s"} fixed`;

function fallbackSummary(facts, unit) {
  const c = facts.counts;
  const parts = [fixedPhrase(facts, unit)];
  if (c.skipped) parts.push(`${c.skipped} need${c.skipped === 1 ? "s" : ""} a human`);
  if (c.failed) parts.push(`${c.failed} failed`);
  if (c.reverted) parts.push(`${c.reverted} reverted`);
  if (c.unfinished) parts.push(`${c.unfinished} unfinished`);
  return `${parts.join("; ")}.`;
}

/* ---------- markdown ---------- */

function statsLine(facts, unit) {
  const c = facts.counts;
  const stats = [
    `**${formatDuration(facts.durationMinutes)}**`,
    fixedPhrase(facts, unit),
    `${c.skipped} skipped`,
    `${c.failed} failed`
  ];
  if (c.reverted > 0) stats.push(`${c.reverted} reverted`);
  if (c.unfinished > 0) stats.push(`${c.unfinished} unfinished`);
  stats.push(`$${facts.costUsd.toFixed(2)} (estimated)`, plural(facts.restarts, "restart"));
  return stats.join(" · ");
}

function markdownPrTitle(pr) {
  const loc = location(pr) || pr.key;
  if (isHttps(pr.url)) {
    const url = pr.url.trim();
    return `[\`${loc}\`](${url})`;
  }
  let title = `\`${loc}\``;
  if (pr.url) title += ` (${pr.url})`;
  return title;
}

function markdownPrMeta(pr) {
  const parts = [plural(pr.attempts, "attempt")];
  if (pr.rule) parts.unshift(`\`${pr.rule}\``);
  if (pr.strategy) parts.push(`strategy: ${pr.strategy}`);
  return parts.join(" · ");
}

function markdownPrLine(pr) {
  let line = `- ${markdownPrTitle(pr)} — ${markdownPrMeta(pr)}`;
  if (pr.summary) line += ` — ${pr.summary}`;
  return line;
}

function markdownPrSection(facts) {
  if (!facts.prs.length) return [];
  const lines = ["## Pull requests", ""];
  for (const pr of facts.prs) lines.push(markdownPrLine(pr));
  lines.push("");
  return lines;
}

function markdownItemLine(item) {
  const loc = location(item) || item.key;
  let line = `- \`${item.key}\` — \`${loc}\``;
  if (item.reason) line += ` — ${item.reason}`;
  return line;
}

function markdownListSection(title, items) {
  if (!items.length) return [];
  const lines = [`## ${title}`, ""];
  for (const item of items) lines.push(markdownItemLine(item));
  lines.push("");
  return lines;
}

function markdownResumeSection(resumes) {
  if (!resumes.length) return [];
  const lines = ["## Crash & resume log", ""];
  for (const resume of resumes) lines.push(`- \`${resume.ts}\` — ${resume.message || "resumed"}`);
  lines.push("");
  return lines;
}

function renderMarkdown({ project, facts, unit, summary, scariest }) {
  const name = project.name ?? "Shift";
  const lines = [`# ${name} morning report — ${facts.shiftId}`, "", statsLine(facts, unit), "", "## Summary", "", summary, ""];
  if (scariest) lines.push("## Scariest find", "", scariest, "");
  lines.push(...markdownPrSection(facts));
  for (const [title, key] of LIST_SECTIONS) {
    lines.push(...markdownListSection(title, facts[key]));
  }
  lines.push(...markdownResumeSection(facts.resumes), "---", "", FOOTER);
  return `${lines.join("\n")}\n`;
}

/* ---------- html ---------- */

function cardNote(note) {
  if (!note) return "";
  return `<span class="stat-note">${escapeHtml(note)}</span>`;
}

function card(label, value, note) {
  const labelHtml = `<span class="stat-label">${escapeHtml(label)}</span>`;
  const valueHtml = `<strong class="stat-value">${escapeHtml(value)}</strong>`;
  return `<div class="stat">${labelHtml}${valueHtml}${cardNote(note)}</div>`;
}

const section = (title, body) => `<section>\n<h2>${escapeHtml(title)}</h2>\n${body}\n</section>`;

function prLinkText(clean) {
  const match = /\/pull\/(\d+)/.exec(clean);
  if (!match) return "PR";
  return `#${match[1]}`;
}

function prLink(url) {
  const clean = typeof url === "string" ? url.trim() : "";
  if (!clean) return `<span class="muted">—</span>`;
  if (!isHttps(clean)) return `<span class="url">${escapeHtml(clean)}</span>`;
  const href = escapeHtml(clean);
  const label = escapeHtml(prLinkText(clean));
  return `<a href="${href}" rel="noopener noreferrer">${label}</a>`;
}

function prRow(pr) {
  const esc = escapeHtml;
  const loc = location(pr) || pr.key;
  const cells = [
    `<td><code>${esc(pr.key)}</code><span class="file">${esc(loc)}</span></td>`,
    `<td><code>${esc(pr.rule || "—")}</code></td>`,
    `<td>${esc(pr.attempts)}</td>`,
    `<td>${esc(pr.strategy || "—")}</td>`,
    `<td>${esc(pr.summary || "—")}</td>`,
    `<td>${prLink(pr.url)}</td>`
  ];
  return `<tr>\n${cells.join("\n")}\n</tr>`;
}

function prTable(prs) {
  const rows = prs.map(prRow).join("\n");
  const head = "<thead><tr><th>Finding</th><th>Rule</th><th>Attempts</th><th>Strategy</th><th>Summary</th><th>PR</th></tr></thead>";
  return `<div class="table-wrap"><table>\n${head}\n<tbody>\n${rows}\n</tbody></table></div>`;
}

function itemLocHtml(loc) {
  if (!loc) return "";
  return ` <span class="loc">${escapeHtml(loc)}</span>`;
}

function itemReasonHtml(reason) {
  if (!reason) return "";
  return `<span class="reason">${escapeHtml(reason)}</span>`;
}

function itemRow(item) {
  const keyHtml = `<code>${escapeHtml(item.key)}</code>`;
  const locHtml = itemLocHtml(location(item));
  const reasonHtml = itemReasonHtml(item.reason);
  return `<li><span>${keyHtml}${locHtml}</span>${reasonHtml}</li>`;
}

function itemList(items) {
  const rows = items.map(itemRow).join("\n");
  return `<ul class="items">\n${rows}\n</ul>`;
}

function resumeRow(resume) {
  const ts = escapeHtml(resume.ts ?? "");
  const message = escapeHtml(resume.message || "resumed");
  return `<li><time>${ts}</time><span>${message}</span></li>`;
}

function resumeList(resumes) {
  const rows = resumes.map(resumeRow).join("\n");
  return `<ul class="log">\n${rows}\n</ul>`;
}

const STYLE = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; background: #f6f5f1; color: #1d1c19; font: 15px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 44px 24px 56px; }
.eyebrow { margin: 0 0 6px; font-size: 12px; font-weight: 600; letter-spacing: .08em; text-transform: uppercase; color: #6b665c; }
h1 { margin: 0; font-size: 30px; line-height: 1.15; letter-spacing: -.02em; }
.sub { margin: 8px 0 0; color: #5d584f; font-size: 14px; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em; background: #ecebe5; padding: 1px 5px; border-radius: 4px; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(104px, 1fr)); gap: 10px; margin: 24px 0 12px; }
.stat { background: #fff; border: 1px solid #e2dfd6; border-radius: 10px; padding: 10px 12px 11px; display: flex; flex-direction: column; gap: 1px; }
.stat-label { font-size: 11px; font-weight: 600; letter-spacing: .07em; text-transform: uppercase; color: #6b665c; }
.stat-value { font-size: 20px; line-height: 1.25; font-weight: 650; font-variant-numeric: tabular-nums; }
.stat-note { font-size: 11px; color: #7a756a; }
.meta { margin: 0 0 20px; font-size: 13px; color: #5d584f; display: flex; flex-wrap: wrap; gap: 4px 16px; }
section { background: #fff; border: 1px solid #e2dfd6; border-radius: 12px; padding: 20px 22px; margin: 0 0 16px; }
h2 { margin: 0 0 12px; font-size: 13px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #4c483f; }
p { margin: 0; }
.prose { white-space: pre-line; }
.scariest { border-left: 3px solid #b4452f; padding-left: 12px; font-weight: 550; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13px; table-layout: fixed; }
th { text-align: left; font-size: 10.5px; letter-spacing: .05em; text-transform: uppercase; color: #6b665c; font-weight: 600; padding: 0 6px 8px 4px; border-bottom: 1px solid #ddd9cf; white-space: nowrap; }
td { vertical-align: top; padding: 10px 10px 10px 4px; border-bottom: 1px solid #efede6; overflow-wrap: anywhere; }
td code { font-size: 11px; overflow-wrap: anywhere; }
th:nth-child(1), td:nth-child(1) { width: 22%; }
th:nth-child(2), td:nth-child(2) { width: 17%; }
th:nth-child(3), td:nth-child(3) { width: 9%; }
th:nth-child(4), td:nth-child(4) { width: 11%; }
th:nth-child(5), td:nth-child(5) { width: 33%; }
th:nth-child(6), td:nth-child(6) { width: 8%; }
tr:last-child td { border-bottom: 0; }
.file { display: block; color: #4c483f; font-size: 12.5px; word-break: break-word; }
.loc { color: #4c483f; font-size: 13px; word-break: break-word; }
.muted { color: #8a8579; }
.items, .log { margin: 0; padding: 0; list-style: none; display: grid; gap: 10px; }
.items li { display: grid; gap: 2px; padding-left: 12px; border-left: 2px solid #e2dfd6; }
.reason { color: #3c3933; word-break: break-word; }
.log li { display: grid; grid-template-columns: auto 1fr; gap: 10px; align-items: baseline; }
.log time { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: #6b665c; white-space: nowrap; }
a { color: #1d4ed8; text-decoration-thickness: 1px; text-underline-offset: 2px; word-break: break-word; }
.url { word-break: break-all; color: #5d584f; }
footer { margin-top: 22px; color: #6b665c; font-size: 12.5px; display: grid; gap: 3px; }
@media print { body { background: #fff; } section, .stat { break-inside: avoid; } }
`.trim();

function statCards(facts, unit) {
  const c = facts.counts;
  const cards = [
    card("Duration", formatDuration(facts.durationMinutes)),
    card("Fixed", `${c.pr_opened} of ${facts.total}`, `${unit}s`),
    card("Skipped", String(c.skipped)),
    card("Failed", String(c.failed))
  ];
  if (c.reverted > 0) cards.push(card("Reverted", String(c.reverted)));
  if (c.unfinished > 0) cards.push(card("Unfinished", String(c.unfinished)));
  cards.push(card("Cost", `$${facts.costUsd.toFixed(2)}`, "estimated"), card("Restarts", String(facts.restarts)));
  return cards.join("\n");
}

function metaHtml(facts) {
  const meta = [];
  if (facts.stoppedReason) meta.push(`Stopped: ${facts.stoppedReason}`);
  if (facts.backoffMinutes > 0) meta.push(`Rate-limit backoff: ${facts.backoffMinutes}m`);
  if (facts.gateRejections > 0) meta.push(`Gate rejections: ${facts.gateRejections}`);
  if (!meta.length) return "";
  const spans = meta.map((m) => `<span>${escapeHtml(m)}</span>`).join("");
  return `<p class="meta">${spans}</p>\n`;
}

function htmlSections({ facts, summary, scariest }) {
  const esc = escapeHtml;
  const sections = [section("Summary", `<p class="prose">${esc(summary)}</p>`)];
  if (scariest) sections.push(section("Scariest find", `<p class="scariest">${esc(scariest)}</p>`));
  if (facts.prs.length) sections.push(section("Pull requests", prTable(facts.prs)));
  for (const [title, key] of LIST_SECTIONS) {
    if (facts[key].length) sections.push(section(title, itemList(facts[key])));
  }
  if (facts.resumes.length) sections.push(section("Crash & resume log", resumeList(facts.resumes)));
  return sections.join("\n");
}

function subLine(project, shiftId) {
  const idHtml = `<code>${escapeHtml(shiftId)}</code>`;
  if (!project.tagline) return idHtml;
  const tag = escapeHtml(project.tagline);
  return `${idHtml} · ${tag}`;
}

function renderHtml({ project, facts, unit, summary, scariest, generatedAt }) {
  const esc = escapeHtml;
  const name = project.name ?? "Shift";
  const title = `${name} morning report — ${facts.shiftId}`;
  const eyebrow = `${esc(name)} · morning report`;
  const heading = `${esc(name)} morning report`;
  const sub = subLine(project, facts.shiftId);
  const cards = statCards(facts, unit);
  const meta = metaHtml(facts);
  const sections = htmlSections({ facts, summary, scariest });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
${STYLE}
</style>
</head>
<body>
<main>
<header>
<p class="eyebrow">${eyebrow}</p>
<h1>${heading}</h1>
<p class="sub">${sub}</p>
</header>
<div class="stats">
${cards}
</div>
${meta}${sections}
<footer>
<p>${FOOTER}</p>
<p>Generated ${esc(generatedAt)}</p>
</footer>
</main>
</body>
</html>
`;
}

/* ---------- entry point ---------- */

function nowMillis(now) {
  const parsed = now instanceof Date ? now.getTime() : Date.parse(now);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export function buildReport({ project, ledger, events = [], prose = null, now = new Date() }) {
  const nowMs = nowMillis(now);
  const facts = buildFacts(ledger, events, nowMs);
  const unit = project.unit === "target" ? "target" : "finding";
  const resolved = resolveProse(prose);
  const summary = resolved.text ?? fallbackSummary(facts, unit);
  const ctx = { project, facts, unit, summary, scariest: resolved.scariest };
  return {
    facts,
    markdown: renderMarkdown(ctx),
    html: renderHtml({ ...ctx, generatedAt: new Date(nowMs).toISOString() })
  };
}
