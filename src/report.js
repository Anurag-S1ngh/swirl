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

function card(label, value, note, tone) {
  const labelHtml = `<span class="stat-label">${escapeHtml(label)}</span>`;
  const valueHtml = `<strong class="stat-value">${escapeHtml(value)}</strong>`;
  const toneClass = tone ? ` ${tone}` : "";
  return `<div class="stat${toneClass}">${labelHtml}${valueHtml}${cardNote(note)}</div>`;
}

const section = (title, body, cls) => {
  const attr = cls ? ` class="${cls}"` : "";
  return `<section${attr}>\n<h2>${escapeHtml(title)}</h2>\n${body}\n</section>`;
};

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

const STRATEGY_TONES = { "log-and-continue": "pill-green", "log-and-rethrow": "pill-coral", await: "pill-blue", refactored: "pill-green", "needs-human": "pill-yellow" };

function prRow(pr) {
  const esc = escapeHtml;
  const loc = location(pr) || pr.key;
  const strategy = pr.strategy || "—";
  const strategyTone = STRATEGY_TONES[strategy] ?? "pill-stone";
  const attempts = Number(pr.attempts) > 1 ? "num num-multi" : "num";
  const cells = [
    `<td><code>${esc(pr.key)}</code><span class="file">${esc(loc)}</span></td>`,
    `<td><code>${esc(pr.rule || "—")}</code></td>`,
    `<td><span class="${attempts}">${esc(pr.attempts)}</span></td>`,
    `<td><span class="pill ${strategyTone}">${esc(strategy)}</span></td>`,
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
:root {
  color-scheme: light;
  --paper: #f7f5ef;
  --card: #ffffff;
  --ink: #1f1d1a;
  --muted: #6b665d;
  --line: #e8e3d8;
  --soft: #f4f1ea;
  --blue: #3f7cff;
  --coral: #f0552d;
  --yellow: #f5b301;
  --green: #16a866;
  --lilac: #7a5af8;
  --font-display: ui-rounded, "SF Pro Rounded", "Avenir Next", "Segoe UI", system-ui, -apple-system, sans-serif;
  --font-body: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, Helvetica, Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
body { margin: 0; background: radial-gradient(900px 420px at 100% -8%, #e9f1ff 0%, rgba(233, 241, 255, 0) 62%), radial-gradient(700px 380px at -8% 18%, #fff3d6 0%, rgba(255, 243, 214, 0) 60%), var(--paper); color: var(--ink); font: 15px/1.55 var(--font-body); -webkit-font-smoothing: antialiased; }
main { max-width: 860px; margin: 0 auto; padding: 30px 24px 60px; }
a { color: #1d4ed8; text-decoration-thickness: 1px; text-underline-offset: 2px; word-break: break-word; }
a:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; border-radius: 8px; }
code { font-family: var(--font-mono); font-size: .88em; }

.hero { display: grid; grid-template-columns: minmax(0, 1fr) 268px; align-items: center; gap: 16px; margin: 6px 0 14px; }
.eyebrow { display: inline-flex; align-items: center; gap: 8px; margin: 0 0 16px; padding: 6px 12px 6px 10px; border-radius: 999px; background: #fff; border: 1px solid var(--line); font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #555149; }
.eyebrow::before { content: ""; width: 9px; height: 9px; border-radius: 50%; background: var(--blue); box-shadow: 0 0 0 3px #e3edff; }
h1 { margin: 0; font-family: var(--font-display); font-weight: 800; font-size: clamp(40px, 6.2vw, 58px); line-height: .98; letter-spacing: -.035em; color: var(--ink); text-wrap: balance; }
h1 .accent { color: var(--coral); }
.sub { margin: 16px 0 0; max-width: 56ch; color: var(--muted); font-size: 15px; line-height: 1.6; }
.sub code { display: inline-block; background: #fff; border: 1px solid var(--line); border-radius: 9px; padding: 2px 8px; font-size: 12.5px; color: var(--ink); margin-right: 2px; }
.hero-art { justify-self: end; width: 100%; max-width: 268px; }
.hero-art svg { display: block; width: 100%; height: auto; }

.stats { display: flex; flex-wrap: wrap; gap: 12px; margin: 26px 0 12px; }
.stat { --tile: #ffffff; --tile-ink: var(--ink); --accent: #d8d2c5; flex: 1 1 150px; display: flex; flex-direction: column; gap: 2px; min-height: 112px; padding: 15px 16px 14px; border-radius: 22px; background: var(--tile); color: var(--tile-ink); border: 1px solid rgba(31, 29, 26, .07); }
.stat::before { content: ""; width: 18px; height: 18px; border-radius: 7px; background: var(--accent); margin-bottom: 9px; }
.stat-label { font-size: 10.5px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; opacity: .72; }
.stat-value { font-family: var(--font-display); font-size: 25px; line-height: 1.12; font-weight: 800; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.stat-note { font-size: 11.5px; opacity: .7; margin-top: 2px; }
.stat.tone-blue { --tile: #e9f1ff; --accent: #3f7cff; }
.stat.tone-ink { --tile: #1f1d1a; --tile-ink: #ffffff; --accent: #ffc63d; border-color: #1f1d1a; flex: 2 1 300px; }
.stat.tone-yellow { --tile: #fff3d1; --accent: #f5b301; }
.stat.tone-coral { --tile: #ffe9e1; --accent: #f0552d; }
.stat.tone-lilac { --tile: #ede8ff; --accent: #7a5af8; }
.stat.tone-stone { --tile: #efede7; --accent: #b9b2a4; }
.stat.tone-mint { --tile: #e2f6ec; --accent: #16a866; }

.meta { margin: 4px 0 24px; display: flex; flex-wrap: wrap; gap: 8px; font-size: 12.5px; }
.meta span { display: inline-flex; align-items: center; padding: 5px 12px; border-radius: 999px; background: #fff; border: 1px solid var(--line); color: #555149; font-weight: 600; }

section { background: var(--card); border: 1px solid var(--line); border-radius: 26px; padding: 24px 26px 26px; margin: 0 0 16px; box-shadow: 0 1px 0 rgba(31, 29, 26, .02), 0 24px 48px -38px rgba(31, 29, 26, .25); }
h2 { display: flex; align-items: center; gap: 9px; margin: 0 0 16px; font-family: var(--font-display); font-size: 12.5px; font-weight: 800; letter-spacing: .09em; text-transform: uppercase; color: #6b665d; }
h2::before { content: ""; width: 9px; height: 9px; border-radius: 3px; background: #cfc9bc; flex: none; }
.sec-summary h2::before { background: var(--yellow); }
.sec-scariest h2::before { background: var(--coral); }
.sec-prs h2::before { background: var(--blue); }
.sec-skipped h2::before { background: var(--yellow); }
.sec-failed h2::before { background: var(--coral); }
.sec-reverted h2::before { background: var(--lilac); }
.sec-resumes h2::before { background: var(--green); }
p { margin: 0; }
.prose { font-family: var(--font-display); font-size: clamp(19px, 2.4vw, 24px); line-height: 1.35; font-weight: 700; letter-spacing: -.015em; color: var(--ink); white-space: pre-line; }
.scariest { border-left: 4px solid var(--coral); border-radius: 4px 14px 14px 4px; background: #fff4ee; padding: 12px 16px; font-weight: 550; font-size: 15px; line-height: 1.55; }

.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13px; table-layout: fixed; }
thead th { text-align: left; font-size: 10px; letter-spacing: .09em; text-transform: uppercase; color: #777164; font-weight: 700; padding: 0 10px 10px 4px; border-bottom: 1px solid var(--line); white-space: nowrap; }
tbody td { vertical-align: top; padding: 13px 10px 13px 4px; border-bottom: 1px solid #f0ece3; overflow-wrap: anywhere; }
tbody tr:last-child td { border-bottom: 0; }
th:nth-child(1), td:nth-child(1) { width: 21%; }
th:nth-child(2), td:nth-child(2) { width: 18%; }
th:nth-child(3), td:nth-child(3) { width: 9%; }
th:nth-child(4), td:nth-child(4) { width: 12%; }
th:nth-child(5), td:nth-child(5) { width: 31%; }
th:nth-child(6), td:nth-child(6) { width: 9%; }
tbody td code { display: inline-block; max-width: 100%; font-size: 11px; line-height: 1.5; background: var(--soft); border-radius: 7px; padding: 2px 5px; color: #3f3b34; white-space: normal; overflow-wrap: anywhere; }
.file { display: block; margin-top: 6px; color: var(--muted); font-size: 12.5px; line-height: 1.45; word-break: break-word; }
.loc { color: var(--muted); font-size: 13px; word-break: break-word; }
.muted { color: #8a8579; }
.num { display: inline-flex; align-items: center; justify-content: center; min-width: 26px; height: 26px; padding: 0 6px; border-radius: 9px; background: var(--soft); font-weight: 700; font-size: 12px; color: #3f3b34; }
.num-multi { background: #fff3d1; color: #6b4a00; }
.pill { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 700; line-height: 1.4; background: var(--soft); color: #3f3b34; overflow-wrap: anywhere; }
.pill-green { background: #e2f6ec; color: #0b5e3a; }
.pill-blue { background: #e9f1ff; color: #17408f; }
.pill-coral { background: #ffe9e1; color: #8a2a10; }
.pill-yellow { background: #fff3d1; color: #6b4a00; }
.pill-stone { background: var(--soft); color: #4a463e; }
td:last-child a { display: inline-flex; align-items: center; justify-content: center; min-width: 40px; padding: 5px 8px; white-space: nowrap; border-radius: 999px; border: 1.5px solid var(--ink); color: var(--ink); font-weight: 700; font-size: 12px; text-decoration: none; line-height: 1.2; transition: background-color .18s ease, color .18s ease; }
td:last-child a:hover { background: var(--ink); color: #fff; }

.items, .log { margin: 0; padding: 0; list-style: none; display: grid; gap: 10px; }
.items li { display: grid; gap: 4px; padding: 13px 15px; border-radius: 16px; background: #faf8f3; border: 1px solid #f0ece3; }
.items li code { background: #fff; border: 1px solid var(--line); border-radius: 7px; padding: 1px 6px; font-size: 11px; }
.items .loc { font-size: 12.5px; }
.reason { color: #4a463e; font-size: 13.5px; line-height: 1.5; word-break: break-word; }
.log li { display: grid; grid-template-columns: auto 1fr; gap: 12px; align-items: start; padding: 11px 14px; border-radius: 14px; background: #faf8f3; border: 1px solid #f0ece3; font-size: 13.5px; }
.log time { font-family: var(--font-mono); font-size: 11px; color: #fff; background: var(--ink); padding: 3px 9px; border-radius: 999px; white-space: nowrap; }
.url { word-break: break-all; color: var(--muted); font-size: 12px; }
footer { margin-top: 26px; padding-top: 18px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; display: grid; gap: 4px; }

@media (max-width: 760px) {
  main { padding: 20px 16px 44px; }
  .hero { grid-template-columns: 1fr; gap: 8px; }
  .hero-art { justify-self: start; max-width: 190px; margin: 4px 0 6px; }
  .stats { gap: 10px; }
  .stat, .stat.tone-ink { flex: 1 1 140px; }
  .stat { min-height: 100px; padding: 13px 14px 12px; border-radius: 20px; }
  .stat-value { font-size: 22px; }
  section { padding: 18px 16px 20px; border-radius: 22px; }
  .table-wrap { overflow: visible; }
  table, tbody, tr, td { display: block; width: 100%; }
  thead { display: none; }
  th:nth-child(n), td:nth-child(n) { width: auto; }
  tbody tr { border: 1px solid var(--line); border-radius: 18px; background: #fbfaf7; padding: 13px 14px; margin: 0 0 10px; }
  tbody tr:last-child { margin-bottom: 0; }
  tbody td { border: 0; padding: 5px 0; }
  tbody td::before { display: block; margin-bottom: 3px; font-size: 10px; font-weight: 700; letter-spacing: .09em; text-transform: uppercase; color: #777164; }
  tbody td:nth-child(1)::before { content: "Finding"; }
  tbody td:nth-child(2)::before { content: "Rule"; }
  tbody td:nth-child(3)::before { content: "Attempts"; }
  tbody td:nth-child(4)::before { content: "Strategy"; }
  tbody td:nth-child(5)::before { content: "Summary"; }
  tbody td:nth-child(6)::before { content: "PR"; }
  tbody td:last-child { padding-top: 8px; }
  tbody td:last-child a { padding: 8px 14px; }
  .log li { grid-template-columns: 1fr; gap: 6px; }
  .log time { justify-self: start; }
}
@media (max-width: 420px) {
  .stat-value { font-size: 20px; }
  .stat-label { font-size: 10px; }
}
@media print {
  body { background: #fff; }
  main { max-width: none; padding: 0; }
  .hero-art { display: none; }
  section, .stat, .items li, .log li { break-inside: avoid; box-shadow: none; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; }
}
`.trim();

function statCards(facts, unit) {
  const c = facts.counts;
  const cards = [
    card("Duration", formatDuration(facts.durationMinutes), "", "tone-blue"),
    card("Fixed", `${c.pr_opened} of ${facts.total}`, `${unit}s`, "tone-ink"),
    card("Skipped", String(c.skipped), "", "tone-yellow"),
    card("Failed", String(c.failed), "", "tone-coral")
  ];
  if (c.reverted > 0) cards.push(card("Reverted", String(c.reverted), "", "tone-lilac"));
  if (c.unfinished > 0) cards.push(card("Unfinished", String(c.unfinished), "", "tone-stone"));
  cards.push(card("Cost", `$${facts.costUsd.toFixed(2)}`, "estimated", "tone-mint"), card("Restarts", String(facts.restarts)));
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
  const sections = [section("Summary", `<p class="prose">${esc(summary)}</p>`, "sec-summary")];
  if (scariest) sections.push(section("Scariest find", `<p class="scariest">${esc(scariest)}</p>`, "sec-scariest"));
  if (facts.prs.length) sections.push(section("Pull requests", prTable(facts.prs), "sec-prs"));
  for (const [title, key] of LIST_SECTIONS) {
    if (facts[key].length) sections.push(section(title, itemList(facts[key]), `sec-${key}`));
  }
  if (facts.resumes.length) sections.push(section("Crash & resume log", resumeList(facts.resumes), "sec-resumes"));
  return sections.join("\n");
}

function subLine(project, shiftId) {
  const idHtml = `<code>${escapeHtml(shiftId)}</code>`;
  if (!project.tagline) return idHtml;
  const tag = escapeHtml(project.tagline);
  return `${idHtml} · ${tag}`;
}

const HERO_ART = `<svg viewBox="0 0 340 236" aria-hidden="true" focusable="false">
<ellipse cx="174" cy="124" rx="152" ry="98" fill="#f1ede3"/>
<circle cx="48" cy="52" r="26" fill="#f4f1e9"/>
<circle cx="300" cy="178" r="20" fill="#f4f1e9"/>
<path d="M290 28a27 27 0 1 0 23 42 22 22 0 0 1-23-42z" fill="#ffc63d"/>
<path d="M52 30c2.6 11.4 6.4 15.2 17.8 17.8C58.4 50.4 54.6 54.2 52 65.6 49.4 54.2 45.6 50.4 34.2 47.8 45.6 45.2 49.4 41.4 52 30z" fill="#ffc63d"/>
<path d="M304 128c1.8 7.8 4.4 10.4 12.2 12.2-7.8 1.8-10.4 4.4-12.2 12.2-1.8-7.8-4.4-10.4-12.2-12.2 7.8-1.8 10.4-4.4 12.2-12.2z" fill="#ffc63d"/>
<path d="M230 62c8-18 32-18 40 0" fill="none" stroke="#2fc97e" stroke-width="8" stroke-linecap="round"/>
<path transform="translate(246 146) scale(.8)" d="M34 12C24-4 0 4 0 24c0 15 20 26 34 38 14-12 34-23 34-38C68 4 44-4 34 12z" fill="#ff5a2d"/>
<rect x="20" y="86" width="22" height="30" rx="8" fill="#ddd7c9" transform="rotate(-12 31 101)"/>
<circle cx="42" cy="162" r="10" fill="#ff5a2d"/>
<circle cx="250" cy="212" r="6" fill="#a58bff"/>
<circle cx="310" cy="204" r="6" fill="#34c77b"/>
<circle cx="80" cy="28" r="7" fill="#9fc7ff"/>
<circle cx="66" cy="204" r="12" fill="#e9f1ff" stroke="#4c8dff" stroke-width="7"/>
<circle cx="150" cy="82" r="31" fill="#7fadff"/>
<circle cx="190" cy="104" r="31" fill="#7fadff"/>
<circle cx="190" cy="144" r="31" fill="#7fadff"/>
<circle cx="150" cy="166" r="31" fill="#7fadff"/>
<circle cx="110" cy="144" r="31" fill="#7fadff"/>
<circle cx="110" cy="104" r="31" fill="#7fadff"/>
<path d="M134 186c-3 12-9 18-20 22M166 186c3 12 9 18 20 22" fill="none" stroke="#1f1d1a" stroke-width="8" stroke-linecap="round"/>
<path d="M116 208h-12M184 208h12" fill="none" stroke="#ffc63d" stroke-width="9" stroke-linecap="round"/>
<path d="M94 154c-12 5-19 13-22 25M206 154c12 5 19 13 22 25" fill="none" stroke="#1f1d1a" stroke-width="8" stroke-linecap="round"/>
<rect x="117" y="93" width="66" height="66" rx="22" fill="#3f7cff"/>
<rect x="137" y="116" width="9" height="17" rx="4.5" fill="#1f1d1a"/>
<rect x="155" y="116" width="9" height="17" rx="4.5" fill="#1f1d1a"/>
</svg>`;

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
<header class="hero">
<div class="hero-copy">
<p class="eyebrow">${eyebrow}</p>
<h1>${heading}<span class="accent" aria-hidden="true">.</span></h1>
<p class="sub">${sub}</p>
</div>
<div class="hero-art" aria-hidden="true">${HERO_ART}</div>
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
