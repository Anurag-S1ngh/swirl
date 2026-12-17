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
const location = (item) => (item.file ? (item.line != null ? `${item.file}:${item.line}` : item.file) : "");

function buildFacts(ledger, events, nowMs) {
  const queue = Array.isArray(ledger.queue) ? ledger.queue : [];
  const findings = ledger.findings ?? {};
  const counts = { pr_opened: 0, skipped: 0, failed: 0, reverted: 0, unfinished: 0 };
  const lists = { pr_opened: [], skipped: [], failed: [], reverted: [], unfinished: [] };

  for (const item of queue) {
    const fd = findings[item.key] ?? {};
    const status = Object.hasOwn(counts, fd.status) ? fd.status : "unfinished";
    counts[status] += 1;
    const base = { key: item.key, file: item.file ?? "", line: item.line ?? null };
    if (status === "pr_opened") {
      lists.pr_opened.push({
        ...base,
        rule: item.rule ?? "",
        url: typeof fd.pr?.url === "string" ? fd.pr.url : "",
        attempts: Number.isFinite(fd.attempts) ? fd.attempts : 0,
        strategy: fd.strategy ?? "",
        summary: fd.summary ?? ""
      });
    } else {
      lists[status].push({ ...base, reason: fd.reason ?? "" });
    }
  }

  let cost = ledger.costUsd == null ? NaN : Number(ledger.costUsd);
  if (!Number.isFinite(cost)) {
    cost = Object.values(findings).reduce((sum, fd) => {
      const c = Number(fd?.costUsd);
      return sum + (Number.isFinite(c) ? c : 0);
    }, 0);
  }

  const log = Array.isArray(events) ? events : [];
  const stamps = log.map((e) => Date.parse(e?.ts)).filter(Number.isFinite).sort((a, b) => a - b);
  const lastStamp = stamps.at(-1);
  const resumes = log
    .filter((e) => e?.event === "shift.resumed")
    .map((e) => ({ ts: e.ts, message: e.message ?? "", ms: Date.parse(e.ts) }))
    .sort((a, b) => (Number.isFinite(a.ms) && Number.isFinite(b.ms) ? a.ms - b.ms : 0))
    .map(({ ts, message }) => ({ ts, message }));
  const backoffMinutes = round2(
    log
      .filter((e) => e?.event === "tirion.backoff")
      .reduce((sum, e) => sum + (Number.isFinite(Number(e.waitMinutes)) ? Number(e.waitMinutes) : 0), 0)
  );
  const gateRejections = log.filter((e) => e?.event === "gate.rejected").length;

  const startedAt = ledger.startedAt ?? null;
  const startMs = Date.parse(startedAt);
  const finishedAt = ledger.finishedAt ?? (lastStamp != null ? new Date(lastStamp).toISOString() : null);
  const endMs = ledger.finishedAt ? Date.parse(ledger.finishedAt) : lastStamp ?? nowMs;
  const durationMinutes =
    Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, Math.round((endMs - startMs) / 60000)) : 0;

  return {
    shiftId: ledger.shiftId ?? "",
    startedAt,
    finishedAt,
    durationMinutes,
    total: queue.length,
    counts,
    costUsd: round2(cost),
    restarts: ledger.restarts ?? 0,
    resumes,
    backoffMinutes,
    gateRejections,
    stoppedReason: ledger.stoppedReason ?? null,
    prs: lists.pr_opened,
    skipped: lists.skipped,
    failed: lists.failed,
    reverted: lists.reverted,
    unfinished: lists.unfinished
  };
}

function resolveProse(prose) {
  if (typeof prose === "string") return { text: prose.trim() || null, scariest: null };
  if (prose && typeof prose === "object") {
    const text = typeof prose.text === "string" ? prose.text : typeof prose.summary === "string" ? prose.summary : "";
    const scary = typeof prose.scariest === "string" ? prose.scariest.trim() : "";
    return { text: text.trim() || null, scariest: scary || null };
  }
  return { text: null, scariest: null };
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

function renderMarkdown({ project, facts, unit, summary, scariest }) {
  const c = facts.counts;
  const name = project.name ?? "Shift";
  const stats = [
    `**${formatDuration(facts.durationMinutes)}**`,
    fixedPhrase(facts, unit),
    `${c.skipped} skipped`,
    `${c.failed} failed`
  ];
  if (c.reverted > 0) stats.push(`${c.reverted} reverted`);
  if (c.unfinished > 0) stats.push(`${c.unfinished} unfinished`);
  stats.push(`$${facts.costUsd.toFixed(2)} (estimated)`, plural(facts.restarts, "restart"));

  const lines = [`# ${name} morning report — ${facts.shiftId}`, "", stats.join(" · "), "", "## Summary", "", summary, ""];
  if (scariest) lines.push("## Scariest find", "", scariest, "");

  if (facts.prs.length) {
    lines.push("## Pull requests", "");
    for (const pr of facts.prs) {
      const loc = location(pr) || pr.key;
      const title = isHttps(pr.url) ? `[\`${loc}\`](${pr.url.trim()})` : `\`${loc}\`${pr.url ? ` (${pr.url})` : ""}`;
      const meta = [pr.rule && `\`${pr.rule}\``, plural(pr.attempts, "attempt"), pr.strategy && `strategy: ${pr.strategy}`]
        .filter(Boolean)
        .join(" · ");
      lines.push(`- ${title} — ${meta}${pr.summary ? ` — ${pr.summary}` : ""}`);
    }
    lines.push("");
  }

  for (const [title, key] of LIST_SECTIONS) {
    if (!facts[key].length) continue;
    lines.push(`## ${title}`, "");
    for (const it of facts[key]) {
      lines.push(`- \`${it.key}\` — \`${location(it) || it.key}\`${it.reason ? ` — ${it.reason}` : ""}`);
    }
    lines.push("");
  }

  if (facts.resumes.length) {
    lines.push("## Crash & resume log", "");
    for (const r of facts.resumes) lines.push(`- \`${r.ts}\` — ${r.message || "resumed"}`);
    lines.push("");
  }

  lines.push("---", "", FOOTER);
  return `${lines.join("\n")}\n`;
}

const card = (label, value, note) =>
  `<div class="stat"><span class="stat-label">${escapeHtml(label)}</span><strong class="stat-value">${escapeHtml(value)}</strong>${
    note ? `<span class="stat-note">${escapeHtml(note)}</span>` : ""
  }</div>`;

const section = (title, body) => `<section>\n<h2>${escapeHtml(title)}</h2>\n${body}\n</section>`;

function prLink(url) {
  const clean = typeof url === "string" ? url.trim() : "";
  if (!clean) return `<span class="muted">—</span>`;
  if (!isHttps(clean)) return `<span class="url">${escapeHtml(clean)}</span>`;
  const num = clean.match(/\/pull\/(\d+)/);
  return `<a href="${escapeHtml(clean)}" rel="noopener noreferrer">${escapeHtml(num ? `#${num[1]}` : "PR")}</a>`;
}

function prTable(prs) {
  const esc = escapeHtml;
  const rows = prs
    .map(
      (pr) => `<tr>
<td><code>${esc(pr.key)}</code><span class="file">${esc(location(pr) || pr.key)}</span></td>
<td><code>${esc(pr.rule || "—")}</code></td>
<td>${esc(pr.attempts)}</td>
<td>${esc(pr.strategy || "—")}</td>
<td>${esc(pr.summary || "—")}</td>
<td>${prLink(pr.url)}</td>
</tr>`
    )
    .join("\n");
  return `<div class="table-wrap"><table>
<thead><tr><th>Finding</th><th>Rule</th><th>Attempts</th><th>Strategy</th><th>Summary</th><th>PR</th></tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

function itemList(items) {
  const esc = escapeHtml;
  const rows = items
    .map((it) => {
      const loc = location(it);
      return `<li><span><code>${esc(it.key)}</code>${loc ? ` <span class="loc">${esc(loc)}</span>` : ""}</span>${
        it.reason ? `<span class="reason">${esc(it.reason)}</span>` : ""
      }</li>`;
    })
    .join("\n");
  return `<ul class="items">\n${rows}\n</ul>`;
}

function resumeList(resumes) {
  const esc = escapeHtml;
  const rows = resumes
    .map((r) => `<li><time>${esc(r.ts ?? "")}</time><span>${esc(r.message || "resumed")}</span></li>`)
    .join("\n");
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
table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
th { text-align: left; font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: #6b665c; font-weight: 600; padding: 0 10px 8px 4px; border-bottom: 1px solid #ddd9cf; white-space: nowrap; }
td { vertical-align: top; padding: 10px 10px 10px 4px; border-bottom: 1px solid #efede6; }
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

function renderHtml({ project, facts, unit, summary, scariest, generatedAt }) {
  const esc = escapeHtml;
  const c = facts.counts;
  const name = project.name ?? "Shift";
  const cards = [
    card("Duration", formatDuration(facts.durationMinutes)),
    card("Fixed", `${c.pr_opened} of ${facts.total}`, `${unit}s`),
    card("Skipped", String(c.skipped)),
    card("Failed", String(c.failed))
  ];
  if (c.reverted > 0) cards.push(card("Reverted", String(c.reverted)));
  if (c.unfinished > 0) cards.push(card("Unfinished", String(c.unfinished)));
  cards.push(card("Cost", `$${facts.costUsd.toFixed(2)}`, "estimated"), card("Restarts", String(facts.restarts)));

  const meta = [];
  if (facts.stoppedReason) meta.push(`Stopped: ${facts.stoppedReason}`);
  if (facts.backoffMinutes > 0) meta.push(`Rate-limit backoff: ${facts.backoffMinutes}m`);
  if (facts.gateRejections > 0) meta.push(`Gate rejections: ${facts.gateRejections}`);

  const sections = [section("Summary", `<p class="prose">${esc(summary)}</p>`)];
  if (scariest) sections.push(section("Scariest find", `<p class="scariest">${esc(scariest)}</p>`));
  if (facts.prs.length) sections.push(section("Pull requests", prTable(facts.prs)));
  for (const [title, key] of LIST_SECTIONS) {
    if (facts[key].length) sections.push(section(title, itemList(facts[key])));
  }
  if (facts.resumes.length) sections.push(section("Crash & resume log", resumeList(facts.resumes)));

  const title = `${name} morning report — ${facts.shiftId}`;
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
<p class="eyebrow">${esc(name)} · morning report</p>
<h1>${esc(name)} morning report</h1>
<p class="sub"><code>${esc(facts.shiftId)}</code>${project.tagline ? ` · ${esc(project.tagline)}` : ""}</p>
</header>
<div class="stats">
${cards.join("\n")}
</div>
${meta.length ? `<p class="meta">${meta.map((m) => `<span>${esc(m)}</span>`).join("")}</p>\n` : ""}${sections.join("\n")}
<footer>
<p>${FOOTER}</p>
<p>Generated ${esc(generatedAt)}</p>
</footer>
</main>
</body>
</html>
`;
}

export function buildReport({ project, ledger, events = [], prose = null, now = new Date() }) {
  const parsedNow = now instanceof Date ? now.getTime() : Date.parse(now);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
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
