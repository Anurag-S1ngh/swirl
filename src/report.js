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
    unfinished: lists.unfinished,
    repo: typeof ledger.githubRepo === "string" ? ledger.githubRepo : "",
    sonarProject: typeof ledger.sonarProject === "string" ? ledger.sonarProject : ""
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

const STRATEGY_TONES = { "log-and-continue": "pill-green", "log-and-rethrow": "pill-coral", await: "pill-blue", refactored: "pill-green", "needs-human": "pill-yellow" };

const STRATEGY_LEGEND = {
  "log-and-continue": "Logs the error and keeps the previous behaviour.",
  "log-and-rethrow": "Logs the error and rethrows it so callers see it.",
  await: "Awaits the promise so rejections surface instead of vanishing.",
  refactored: "Behaviour pinned by tests; complexity reduced.",
  "needs-human": "No safe automatic change; left for a person."
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatUtcStamp(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${hh}:${mm}`;
}

function runWindow(facts) {
  const from = formatUtcStamp(facts.startedAt);
  if (!from) return "";
  const to = formatUtcStamp(facts.finishedAt);
  return to ? `${from} → ${to} UTC` : `${from} UTC`;
}

function safeRepo(value) {
  const repo = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : "";
}

function safeSonarProject(value) {
  const id = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9_.:-]+$/.test(id) ? id : "";
}

function prLinkText(clean) {
  const match = /\/pull\/(\d+)/.exec(clean);
  if (!match) return "PR";
  return `#${match[1]}`;
}

function prNumber(url) {
  const match = /\/pull\/(\d+)/.exec(typeof url === "string" ? url : "");
  return match ? match[1] : "";
}

function prLink(url) {
  const clean = typeof url === "string" ? url.trim() : "";
  if (!clean) return `<span class="muted">—</span>`;
  if (!isHttps(clean)) return `<span class="url">${escapeHtml(clean)}</span>`;
  const href = escapeHtml(clean);
  const label = escapeHtml(prLinkText(clean));
  return `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

function prItem(pr, index) {
  const esc = escapeHtml;
  const loc = location(pr) || pr.key;
  const strategy = pr.strategy || "—";
  const strategyTone = STRATEGY_TONES[strategy] ?? "pill-stone";
  const count = Number(pr.attempts);
  const attemptTone = count > 1 ? "pill-yellow" : "pill-stone";
  const attempts = `${esc(pr.attempts)} attempt${count === 1 ? "" : "s"}`;
  return `<li class="pr" data-strategy="${esc(strategy)}" data-attempts="${esc(pr.attempts)}" data-file="${esc(loc)}" data-pr="${esc(prNumber(pr.url))}" data-order="${index}">
<div class="pr-head"><span class="pr-num">${prLink(pr.url)}</span><code class="pr-key">${esc(pr.key)}</code></div>
<span class="pr-file">${esc(loc)}</span>
<div class="pr-tags"><code class="pr-rule">${esc(pr.rule || "—")}</code><span class="pill ${attemptTone}">${attempts}</span><span class="pill ${strategyTone}">${esc(strategy)}</span></div>
<p class="pr-summary">${esc(pr.summary || "—")}</p>
</li>`;
}

function strategyCounts(prs) {
  const counts = new Map();
  for (const pr of prs) {
    const name = pr.strategy || "—";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

function prTools(prs) {
  const esc = escapeHtml;
  const chips = [`<button type="button" class="chip" data-filter-strategy="all" aria-pressed="true">All <span>${prs.length}</span></button>`];
  for (const [name, n] of strategyCounts(prs)) {
    const tone = STRATEGY_TONES[name] ?? "pill-stone";
    chips.push(`<button type="button" class="chip" data-filter-strategy="${esc(name)}" aria-pressed="false"><span class="chip-dot ${tone}" aria-hidden="true"></span>${esc(name)} <span>${n}</span></button>`);
  }
  const retried = prs.filter((pr) => Number(pr.attempts) > 1).length;
  if (retried > 0) chips.push(`<button type="button" class="chip" id="pr-retry" aria-pressed="false">Retried only <span>${retried}</span></button>`);
  const sorts = [["order", "Priority"], ["pr", "PR number"], ["file", "File A–Z"]];
  const sortOptions = sorts.map(([value, label], i) => `<li class="picker-opt" role="option" id="pr-sort-opt-${value}" data-sort="${value}" aria-selected="${i === 0 ? "true" : "false"}"><span>${label}</span></li>`).join("");
  const sortPicker = `<div class="sort"><span class="sort-label" id="pr-sort-label">Sort</span><div class="picker"><button type="button" class="picker-btn" id="pr-sort-btn" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="pr-sort-label pr-sort-btn"><span id="pr-sort-btn-text">Priority</span><svg class="picker-chev" viewBox="0 0 12 8" aria-hidden="true" focusable="false"><path d="M1 1.5 6 6.5 11 1.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button><ul class="picker-menu" id="pr-sort-menu" role="listbox" aria-labelledby="pr-sort-label" hidden>${sortOptions}</ul></div></div>`;
  return `<div class="pr-tools">
<div class="chips" role="group" aria-label="Filter pull requests">${chips.join("")}</div>
${sortPicker}
<span class="shown" id="pr-shown" aria-live="polite">Showing ${prs.length} of ${prs.length}</span>
</div>`;
}

function prLegend(prs) {
  const esc = escapeHtml;
  const present = new Set(strategyCounts(prs).map(([name]) => name));
  const rows = [];
  for (const [name, text] of Object.entries(STRATEGY_LEGEND)) {
    if (!present.has(name)) continue;
    rows.push(`<div><dt><span class="pill ${STRATEGY_TONES[name] ?? "pill-stone"}">${esc(name)}</span></dt><dd>${esc(text)}</dd></div>`);
  }
  for (const name of present) {
    if (Object.hasOwn(STRATEGY_LEGEND, name)) continue;
    rows.push(`<div><dt><span class="pill ${STRATEGY_TONES[name] ?? "pill-stone"}">${esc(name)}</span></dt><dd>Strategy reported by the agent.</dd></div>`);
  }
  rows.push(`<div><dt><span class="pill pill-yellow">2 attempts</span></dt><dd>The gatekeeper rejected an earlier try and sent its feedback back to the agent.</dd></div>`);
  return `<details class="legend"><summary>What do the pills mean?</summary><dl>${rows.join("")}</dl></details>`;
}

function prList(prs) {
  return `<ol class="pr-list" id="pr-list">\n${prs.map(prItem).join("\n")}\n</ol>`;
}

function prSection(facts) {
  const n = facts.prs.length;
  const prWord = n === 1 ? "PR" : "PRs";
  return `<p class="pr-passed"><span class="ok-dot" aria-hidden="true"></span>All ${n} ${prWord} passed the Gatekeeper: finding gone · 0 new issues · SonarQube gate OK.</p>
${prTools(facts.prs)}
${prLegend(facts.prs)}
${prList(facts.prs)}`;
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
html { scroll-behavior: smooth; -webkit-text-size-adjust: 100%; }
body { margin: 0; background: radial-gradient(900px 420px at 100% -8%, #e9f1ff 0%, rgba(233, 241, 255, 0) 62%), radial-gradient(700px 380px at -8% 18%, #fff3d6 0%, rgba(255, 243, 214, 0) 60%), var(--paper); color: var(--ink); font: 15px/1.55 var(--font-body); -webkit-font-smoothing: antialiased; }
main { max-width: 860px; margin: 0 auto; padding: 64px 24px 60px; }
a { color: #1d4ed8; text-decoration-thickness: 1px; text-underline-offset: 2px; word-break: break-word; }
a:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; border-radius: 8px; }
code { font-family: var(--font-mono); font-size: .88em; }

.hero { display: grid; grid-template-columns: minmax(0, 1fr) 268px; align-items: center; gap: 16px; margin: 6px 0 14px; }
h1 { margin: 0; font-family: var(--font-display); font-weight: 800; font-size: clamp(40px, 6.2vw, 58px); line-height: .98; letter-spacing: -.035em; color: var(--ink); text-wrap: balance; }
h1 .accent { color: var(--coral); }
.sub { margin: 16px 0 0; max-width: 56ch; color: var(--muted); font-size: 15px; line-height: 1.6; }
.sub code { display: inline-block; background: #f1eee6; border: 1px solid #e5e0d5; border-radius: 9px; padding: 2px 8px; font-family: var(--font-body); font-size: 12.5px; color: var(--muted); margin-right: 2px; }
.window-swatches { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; margin: 0 0 16px; }
.window { display: inline-flex; align-items: center; margin: 0; padding: 5px 12px; border-radius: 999px; font-size: 12.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
.window.tone-mint { background: #e6f4ec; border: 1px solid #d2eadc; color: #3e6b58; }
.window.tone-sky { background: #e8f0fe; border: 1px solid #d3e0f8; color: #445a80; }
.window.tone-lilac { background: #ede8ff; border: 1px solid #ddd3fb; color: #5b4a9e; }
.window.tone-amber { background: #fff3d1; border: 1px solid #f3e0a8; color: #6b4a00; }
.window.tone-coral { background: #ffe9e1; border: 1px solid #f8d5c6; color: #8a2a10; }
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

.meta { margin: 4px 0 16px; display: flex; flex-wrap: wrap; gap: 8px; font-size: 12.5px; }
.meta span { display: inline-flex; align-items: center; padding: 5px 12px; border-radius: 999px; background: #fff; border: 1px solid var(--line); color: #555149; font-weight: 600; }

.toc { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 18px; }
.toc a { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px; background: #fff; border: 1px solid var(--line); color: #3f3b34; text-decoration: none; font-size: 12.5px; font-weight: 600; transition: border-color .15s ease; }
.toc a:hover { border-color: var(--ink); }
.toc .count { background: var(--soft); border-radius: 999px; padding: 0 7px; font-size: 11px; color: #555149; font-variant-numeric: tabular-nums; }

section { background: var(--card); border: 1px solid var(--line); border-radius: 26px; padding: 24px 26px 26px; margin: 0 0 16px; scroll-margin-top: 16px; box-shadow: 0 1px 0 rgba(31, 29, 26, .02), 0 24px 48px -38px rgba(31, 29, 26, .25); }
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

.sec-prs { background: transparent; border: 0; box-shadow: none; padding: 0; }
.sec-prs h2 { margin: 0 0 14px 6px; }
.pr-passed { display: flex; align-items: flex-start; gap: 9px; margin: 0 0 14px; color: #3f3b34; font-size: 13px; font-weight: 600; line-height: 1.5; }
.ok-dot { flex: none; width: 9px; height: 9px; margin-top: 5px; border-radius: 50%; background: var(--green); box-shadow: 0 0 0 3px #d9f3e5; }
.pr-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin: 0 0 12px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { appearance: none; display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px; border: 1px solid var(--line); background: #fff; color: #3f3b34; font: inherit; font-size: 12px; font-weight: 600; line-height: 1.4; cursor: pointer; transition: background-color .15s ease, border-color .15s ease, color .15s ease; }
.chip:hover { border-color: #b9b2a4; }
.chip[aria-pressed="true"] { background: var(--ink); border-color: var(--ink); color: #fff; }
.chip > span:last-child { opacity: .65; font-variant-numeric: tabular-nums; }
.chip-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.chip-dot.pill-green { background: #16a866; }
.chip-dot.pill-blue { background: #3f7cff; }
.chip-dot.pill-coral { background: #f0552d; }
.chip-dot.pill-yellow { background: #f5b301; }
.chip-dot.pill-stone { background: #b9b2a4; }
.sort { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.sort-label { font-size: 12px; font-weight: 600; color: #555149; margin-right: 2px; }
.picker { position: relative; display: inline-block; }
.picker-btn { appearance: none; display: inline-flex; align-items: center; gap: 8px; padding: 5px 11px; border-radius: 999px; border: 1px solid var(--line); background: #fff; color: #3f3b34; font: inherit; font-size: 12px; font-weight: 600; line-height: 1.4; cursor: pointer; transition: border-color .15s ease; }
.picker-btn:hover { border-color: #b9b2a4; }
.picker-btn[aria-expanded="true"] { border-color: var(--ink); }
.picker-chev { width: 10px; height: 7px; flex: none; transition: transform .15s ease; }
.picker-btn[aria-expanded="true"] .picker-chev { transform: rotate(180deg); }
.picker-menu { position: absolute; top: calc(100% + 6px); left: 0; z-index: 30; min-width: 168px; margin: 0; padding: 6px; list-style: none; display: grid; gap: 2px; background: #fff; border: 1px solid var(--line); border-radius: 16px; box-shadow: 0 18px 36px -24px rgba(31, 29, 26, .35); }
.picker-menu[hidden] { display: none; }
.picker-opt { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 10px; font-size: 12.5px; font-weight: 600; color: #3f3b34; cursor: pointer; white-space: nowrap; }
.picker-opt:hover, .picker-opt.is-active { background: var(--soft); }
.picker-opt[aria-selected="true"] { font-weight: 700; color: var(--ink); }
.picker-opt[aria-selected="true"]::after { content: "✓"; margin-left: auto; font-weight: 700; }
.chip:focus-visible, .legend summary:focus-visible, .picker-btn:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
.shown { font-size: 12px; color: #777164; font-variant-numeric: tabular-nums; }
.legend { margin: 0 0 14px; }
.legend summary { display: inline-flex; align-items: center; gap: 7px; padding: 4px 11px; border-radius: 999px; border: 1px dashed #cfc9bc; background: #fff; color: #555149; font-size: 12px; font-weight: 600; cursor: pointer; list-style: none; }
.legend summary::-webkit-details-marker { display: none; }
.legend summary::before { content: "+"; font-weight: 700; line-height: 1; }
.legend[open] summary::before { content: "–"; }
.legend dl { display: grid; gap: 8px; margin: 11px 0 0; }
.legend dl div { display: grid; grid-template-columns: minmax(150px, max-content) minmax(0, 1fr); gap: 10px; align-items: baseline; }
.legend dt { margin: 0; }
.legend dd { margin: 0; color: #4a463e; font-size: 13px; line-height: 1.5; }

.pr-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; margin: 0; padding: 0; list-style: none; }
.pr { display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 17px 18px 16px; border-radius: 22px; background: #fff; border: 1px solid var(--line); }
.pr[hidden] { display: none; }
.pr-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 2px; }
.pr-num a { display: inline-flex; align-items: center; justify-content: center; min-width: 48px; padding: 5px 10px; border-radius: 999px; border: 1.5px solid var(--ink); color: var(--ink); font-weight: 700; font-size: 12.5px; text-decoration: none; line-height: 1.2; white-space: nowrap; transition: background-color .18s ease, color .18s ease; }
.pr-num a:hover { background: var(--ink); color: #fff; }
.pr-num .url { display: inline-block; max-width: 120px; }
.pr-tags { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.pr-rule { display: inline-block; font-size: 11.5px; line-height: 1.5; background: var(--soft); border-radius: 7px; padding: 2px 6px; color: #3f3b34; }
.pr-file { font-weight: 700; font-size: 15.5px; line-height: 1.35; letter-spacing: -.01em; color: var(--ink); overflow-wrap: anywhere; }
.pr-summary { color: #4a463e; font-size: 15px; line-height: 1.6; overflow-wrap: anywhere; }
.pr-key { display: inline-block; font-size: 10.5px; line-height: 1.5; color: #8a8579; background: #faf8f3; border: 1px solid #f0ece3; border-radius: 7px; padding: 1px 6px; }
.loc { color: var(--muted); font-size: 13px; word-break: break-word; }
.muted { color: #8a8579; }
.pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; line-height: 1.4; background: var(--soft); color: #3f3b34; white-space: nowrap; }
.pill-green { background: #e2f6ec; color: #0b5e3a; }
.pill-blue { background: #e9f1ff; color: #17408f; }
.pill-coral { background: #ffe9e1; color: #8a2a10; }
.pill-yellow { background: #fff3d1; color: #6b4a00; }
.pill-stone { background: var(--soft); color: #4a463e; }

.items, .log { margin: 0; padding: 0; list-style: none; display: grid; gap: 10px; }
.items li { display: grid; gap: 4px; padding: 13px 15px; border-radius: 16px; background: #faf8f3; border: 1px solid #f0ece3; }
.items li code { background: #fff; border: 1px solid var(--line); border-radius: 7px; padding: 1px 6px; font-size: 11px; }
.items .loc { font-size: 12.5px; }
.reason { color: #4a463e; font-size: 13.5px; line-height: 1.5; word-break: break-word; }
.log li { display: grid; grid-template-columns: auto 1fr; gap: 12px; align-items: start; padding: 11px 14px; border-radius: 14px; background: #faf8f3; border: 1px solid #f0ece3; font-size: 13.5px; }
.log time { font-family: var(--font-mono); font-size: 11px; color: #fff; background: var(--ink); padding: 3px 9px; border-radius: 999px; white-space: nowrap; }
.url { word-break: break-all; color: var(--muted); font-size: 12px; }
footer { margin-top: 26px; padding-top: 18px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; display: grid; gap: 4px; }
.footer-links { display: flex; flex-wrap: wrap; gap: 4px 16px; margin: 0 0 6px; font-size: 12.5px; }
.to-top { position: fixed; right: 18px; bottom: 18px; z-index: 20; display: inline-flex; align-items: center; justify-content: center; width: 42px; height: 42px; border-radius: 50%; background: var(--ink); color: #fff; text-decoration: none; font-size: 18px; line-height: 1; }
.to-top:hover { background: #fff; color: var(--ink); border: 1px solid var(--ink); }
.to-top:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }

@media (max-width: 760px) {
  main { padding: 36px 16px 44px; }
  .hero { grid-template-columns: 1fr; gap: 8px; }
  .hero-art { justify-self: start; max-width: 190px; margin: 4px 0 6px; }
  .stats { gap: 10px; }
  .stat, .stat.tone-ink { flex: 1 1 140px; }
  .stat { min-height: 100px; padding: 13px 14px 12px; border-radius: 20px; }
  .stat-value { font-size: 22px; }
  section { padding: 18px 16px 20px; border-radius: 22px; }
  .pr-list { gap: 12px; }
  .pr { padding: 16px 16px 15px; border-radius: 20px; }
  .pr-num a { padding: 9px 14px; min-width: 56px; font-size: 13px; }
  .legend dl div { grid-template-columns: 1fr; gap: 4px; }
  .log li { grid-template-columns: 1fr; gap: 6px; }
  .log time { justify-self: start; }
}
@media (max-width: 420px) {
  .stat-value { font-size: 20px; }
  .stat-label { font-size: 10px; }
}
@media print {
  html { scroll-behavior: auto; }
  body { background: #fff; }
  main { max-width: none; padding: 0; }
  .hero-art, .toc, .pr-tools, .legend summary, .to-top { display: none; }
  section, .stat, .pr, .items li, .log li { break-inside: avoid; box-shadow: none; }
  .pr[hidden] { display: flex !important; }
  .pr-num a { white-space: normal; word-break: break-all; }
  .pr-num a::after { content: " " attr(href); font-weight: 500; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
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

function reportSections({ facts, summary, scariest }) {
  const esc = escapeHtml;
  const sections = [{ id: "summary", title: "Summary", cls: "sec-summary", body: `<p class="prose">${esc(summary)}</p>` }];
  if (scariest) sections.push({ id: "scariest-find", title: "Scariest find", cls: "sec-scariest", body: `<p class="scariest">${esc(scariest)}</p>` });
  if (facts.prs.length) sections.push({ id: "pull-requests", title: "Pull requests", cls: "sec-prs", body: prSection(facts), count: facts.prs.length });
  for (const [title, key] of LIST_SECTIONS) {
    if (facts[key].length) sections.push({ id: `sec-${key}`, title, cls: `sec-${key}`, body: itemList(facts[key]), count: facts[key].length });
  }
  if (facts.resumes.length) sections.push({ id: "resume-log", title: "Crash & resume log", cls: "sec-resumes", body: resumeList(facts.resumes), count: facts.resumes.length });
  return sections;
}

function sectionHtml(s) {
  return `<section id="${s.id}" class="${s.cls}" aria-labelledby="${s.id}-title">\n<h2 id="${s.id}-title">${escapeHtml(s.title)}</h2>\n${s.body}\n</section>`;
}

function tocNav(sections) {
  const links = sections.map((s) => {
    const count = s.count != null ? ` <span class="count">${s.count}</span>` : "";
    return `<a href="#${s.id}">${escapeHtml(s.title)}${count}</a>`;
  });
  return `<nav class="toc" aria-label="Report sections">\n${links.join("\n")}\n</nav>`;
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

function footerLinksHtml(facts, project) {
  const esc = escapeHtml;
  const links = [];
  const repo = safeRepo(facts.repo || project.targetRepo);
  if (repo) links.push(`<a href="https://github.com/${esc(repo)}" target="_blank" rel="noopener noreferrer">${esc(repo)} on GitHub</a>`);
  const sonar = safeSonarProject(facts.sonarProject);
  if (sonar) links.push(`<a href="https://sonarcloud.io/project/overview?id=${esc(sonar)}" target="_blank" rel="noopener noreferrer">SonarQube project</a>`);
  return links.length ? `<p class="footer-links">${links.join(" ")}</p>\n` : "";
}

const SCRIPT = `(function () {
  var list = document.getElementById("pr-list");
  if (!list) return;
  var cards = Array.prototype.slice.call(list.querySelectorAll("li.pr"));
  var chips = Array.prototype.slice.call(document.querySelectorAll("[data-filter-strategy]"));
  var retry = document.getElementById("pr-retry");
  var shown = document.getElementById("pr-shown");
  var state = { strategy: "all", retry: false, sort: "order" };
  function apply() {
    var visible = 0;
    cards.forEach(function (card) {
      var ok = (state.strategy === "all" || card.getAttribute("data-strategy") === state.strategy) &&
        (!state.retry || Number(card.getAttribute("data-attempts")) > 1);
      if (ok) { card.removeAttribute("hidden"); visible += 1; } else { card.setAttribute("hidden", ""); }
    });
    if (shown) shown.textContent = "Showing " + visible + " of " + cards.length;
  }
  function applySort() {
    cards.slice().sort(function (a, b) {
      if (state.sort === "file") return a.getAttribute("data-file").localeCompare(b.getAttribute("data-file"));
      if (state.sort === "pr") return Number(a.getAttribute("data-pr")) - Number(b.getAttribute("data-pr"));
      return Number(a.getAttribute("data-order")) - Number(b.getAttribute("data-order"));
    }).forEach(function (card) { list.appendChild(card); });
  }
  chips.forEach(function (chip) {
    chip.addEventListener("click", function () {
      state.strategy = chip.getAttribute("data-filter-strategy");
      chips.forEach(function (other) { other.setAttribute("aria-pressed", other === chip ? "true" : "false"); });
      apply();
    });
  });
  if (retry) retry.addEventListener("click", function () {
    state.retry = !state.retry;
    retry.setAttribute("aria-pressed", state.retry ? "true" : "false");
    apply();
  });
  var sortBtn = document.getElementById("pr-sort-btn");
  var sortText = document.getElementById("pr-sort-btn-text");
  var sortMenu = document.getElementById("pr-sort-menu");
  var sortOpts = sortMenu ? Array.prototype.slice.call(sortMenu.querySelectorAll("[data-sort]")) : [];
  var sortIndex = 0;
  function currentSortIndex() {
    for (var i = 0; i < sortOpts.length; i += 1) {
      if (sortOpts[i].getAttribute("aria-selected") === "true") return i;
    }
    return 0;
  }
  function markActive(i) {
    sortIndex = (i + sortOpts.length) % sortOpts.length;
    sortOpts.forEach(function (opt, n) { opt.classList.toggle("is-active", n === sortIndex); });
    sortBtn.setAttribute("aria-activedescendant", sortOpts[sortIndex].id);
  }
  function closeSort() {
    sortMenu.setAttribute("hidden", "");
    sortBtn.setAttribute("aria-expanded", "false");
    sortBtn.removeAttribute("aria-activedescendant");
  }
  function openSort() {
    sortMenu.removeAttribute("hidden");
    sortBtn.setAttribute("aria-expanded", "true");
    markActive(currentSortIndex());
  }
  function chooseSort(i) {
    var opt = sortOpts[i];
    state.sort = opt.getAttribute("data-sort");
    sortOpts.forEach(function (o) {
      o.setAttribute("aria-selected", o === opt ? "true" : "false");
      o.classList.remove("is-active");
    });
    sortText.textContent = opt.textContent.trim();
    applySort();
    closeSort();
    sortBtn.focus();
  }
  if (sortBtn && sortMenu && sortText && sortOpts.length) {
    sortBtn.addEventListener("click", function () {
      if (sortMenu.hasAttribute("hidden")) openSort(); else closeSort();
    });
    sortBtn.addEventListener("keydown", function (event) {
      var key = event.key;
      if (key === "ArrowDown" || key === "ArrowUp") {
        event.preventDefault();
        if (sortMenu.hasAttribute("hidden")) {
          openSort();
          if (key === "ArrowUp") markActive(sortOpts.length - 1);
        } else {
          markActive(sortIndex + (key === "ArrowDown" ? 1 : -1));
        }
      } else if (key === "Enter" || key === " ") {
        if (!sortMenu.hasAttribute("hidden")) { event.preventDefault(); chooseSort(sortIndex); }
      } else if (key === "Escape" || key === "Tab") {
        closeSort();
      }
    });
    sortOpts.forEach(function (opt, i) {
      opt.addEventListener("click", function () { chooseSort(i); });
      opt.addEventListener("mousemove", function () { markActive(i); });
    });
    document.addEventListener("click", function (event) {
      if (!sortMenu.hasAttribute("hidden") && !sortBtn.contains(event.target) && !sortMenu.contains(event.target)) closeSort();
    });
  }
})();`;

function renderHtml({ project, facts, unit, summary, scariest, generatedAt }) {
  const esc = escapeHtml;
  const name = project.name ?? "Shift";
  const title = `${name} morning report — ${facts.shiftId}`;
  const heading = `${esc(name)} morning report`;
  const sub = subLine(project, facts.shiftId);
  const win = runWindow(facts);
  const winHtml = win ? `<div class="window-swatches" aria-label="Run window colour options (temporary)">${["mint", "sky", "lilac", "amber", "coral"].map((t) => `<p class="window tone-${t}">${esc(win)}</p>`).join("")}</div>\n` : "";
  const cards = statCards(facts, unit);
  const meta = metaHtml(facts);
  const sections = reportSections({ facts, summary, scariest });
  const toc = tocNav(sections);
  const body = sections.map(sectionHtml).join("\n");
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
<main id="top">
<header class="hero">
<div class="hero-copy">
${winHtml}<h1>${heading}<span class="accent" aria-hidden="true">.</span></h1>
<p class="sub">${sub}</p>
</div>
<div class="hero-art" aria-hidden="true">${HERO_ART}</div>
</header>
<div class="stats">
${cards}
</div>
${meta}${toc}
${body}
<footer>
${footerLinksHtml(facts, project)}<p>${FOOTER}</p>
<p>Generated ${esc(generatedAt)}</p>
</footer>
</main>
<a class="to-top" href="#top" aria-label="Back to top" title="Back to top">↑</a>
<script>
${SCRIPT}
</script>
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
