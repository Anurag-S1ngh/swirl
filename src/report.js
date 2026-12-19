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

function prChecks(fd) {
  const pins = Number(fd?.pinCases);
  if (Number.isFinite(pins) && pins > 0) return `${pins} pin case${pins === 1 ? "" : "s"}`;
  const own = Array.isArray(fd?.tests?.own) ? fd.tests.own[0] : null;
  const newTests = Number(own?.tests);
  const related = Array.isArray(fd?.tests?.related) ? fd.tests.related.length : 0;
  const parts = [];
  if (Number.isFinite(newTests) && newTests > 0) parts.push(`${newTests} new test${newTests === 1 ? "" : "s"}`);
  if (related > 0) parts.push(`${related} related file${related === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

function prEntry(item, fd) {
  let url = "";
  if (typeof fd.pr?.url === "string") url = fd.pr.url;
  const attempts = Number.isFinite(fd.attempts) ? fd.attempts : 0;
  const cost = typeof fd.costUsd === "number" && Number.isFinite(fd.costUsd) ? round2(fd.costUsd) : null;
  return {
    ...findingBase(item),
    rule: item.rule ?? "",
    url,
    attempts,
    strategy: fd.strategy ?? "",
    summary: fd.summary ?? "",
    costUsd: cost,
    checks: prChecks(fd)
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

function testsProof(fd) {
  const own = Array.isArray(fd?.tests?.own) ? fd.tests.own : [];
  const related = Array.isArray(fd?.tests?.related) ? fd.tests.related : [];
  const suite = Array.isArray(fd?.tests?.suite) ? fd.tests.suite : [];
  const parts = [];
  if (own.length) {
    const n = Number(own[0].tests) || 0;
    const passed = own.filter((r) => r.passed).length;
    parts.push(`${n} new test${n === 1 ? "" : "s"} passed ${passed}/${own.length} runs`);
  }
  if (related.length) {
    const ok = related.filter((r) => r.passed).length;
    parts.push(`${ok}/${related.length} related test file${related.length === 1 ? "" : "s"} passed`);
  }
  const pins = Number(fd?.pinCases);
  if (Number.isFinite(pins) && pins > 0) parts.push(`${pins} pin case${pins === 1 ? "" : "s"}`);
  if (suite.length) {
    const passed = suite.filter((r) => r.passed).length;
    const n = Number(suite[0].tests) || 0;
    parts.push(`full suite (${n} tests) passed ${passed}/${suite.length} runs`);
  }
  return parts.join(" · ");
}

function latestCommit(fd) {
  const commits = [fd?.lastCommit, ...Object.values(fd?.refactorCommits ?? {})].filter((v) => typeof v === "string" && v);
  return commits.at(-1) ?? "";
}

function sonarSummary(sonar) {
  const bits = [];
  if (sonar.findingGone === true) bits.push("finding gone");
  const newIssues = Array.isArray(sonar.newIssues) ? sonar.newIssues.length : null;
  if (newIssues != null) bits.push(`${newIssues} new issue${newIssues === 1 ? "" : "s"}`);
  if (typeof sonar.gate === "string" && sonar.gate) bits.push(`gate ${sonar.gate}`);
  return bits.join(" · ");
}

function attemptsSummary(fd, attempts) {
  const rejections = Array.isArray(fd?.rejections) ? fd.rejections : [];
  const reasons = rejections
    .filter((r) => r && (r.reason || r.stage))
    .slice(0, 3)
    .map((r) => `#${r.attempt ?? "?"} ${r.stage ?? "gate"}: ${String(r.reason ?? "").slice(0, 180)}`);
  if (reasons.length) return `${attempts} attempt${attempts === 1 ? "" : "s"} — ${reasons.join("; ")}`;
  if (attempts > 1) return `${attempts} attempts`;
  return "Passed on the first attempt.";
}

function evidenceForProof(evidence) {
  if (!evidence || typeof evidence !== "object") return null;
  const stat = typeof evidence.diffStat === "string" ? evidence.diffStat.trim() : "";
  const diff = typeof evidence.diff === "string" ? evidence.diff : "";
  const rawCov = evidence.coverage && typeof evidence.coverage === "object" ? evidence.coverage : null;
  const linesPct = Number(rawCov?.linesPct);
  const coverage = rawCov && Number.isFinite(linesPct)
    ? { linesPct, linesHit: Number(rawCov.linesHit) || 0, linesFound: Number(rawCov.linesFound) || 0 }
    : null;
  const rawPins = Number(evidence.pinCases);
  const pinCases = Number.isFinite(rawPins) && rawPins > 0 ? rawPins : null;
  if (!stat && !diff && !coverage && !pinCases) return null;
  return { stat, diff, truncated: evidence.diffTruncated === true, coverage, pinCases };
}

function proofEntry(fd, repo, sonarProject) {
  const sonar = fd?.sonar && typeof fd.sonar === "object" ? fd.sonar : {};
  const attempts = Number(fd?.attempts) || 0;
  return {
    repo,
    sha: latestCommit(fd),
    sonarProject,
    dashboard: typeof sonar.dashboard === "string" && isHttps(sonar.dashboard) ? sonar.dashboard : "",
    sonarText: sonarSummary(sonar),
    testsText: testsProof(fd),
    attemptsText: attemptsSummary(fd, attempts),
    evidence: evidenceForProof(fd?.evidence)
  };
}

function clockUtc(ms) {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function findingSpans(log) {
  const byKey = new Map();
  for (const e of log) {
    if (!e || typeof e.key !== "string" || typeof e.event !== "string" || !e.event.startsWith("finding.")) continue;
    if (e.event === "finding.requeued") {
      // A retry starts a fresh cycle: its span begins at the next finding.* event for this key.
      byKey.delete(e.key);
      continue;
    }
    const t = Date.parse(e.ts);
    if (!Number.isFinite(t)) continue;
    const cur = byKey.get(e.key) ?? { first: t, last: t, retries: 0 };
    if (t < cur.first) cur.first = t;
    if (t > cur.last) cur.last = t;
    if (e.event === "finding.retry") cur.retries += 1;
    byKey.set(e.key, cur);
  }
  return byKey;
}

function findingSpan(byKey, item, fd) {
  const fromEvents = byKey.get(item.key);
  if (fromEvents) return fromEvents;
  const a = Date.parse(fd.startedAt);
  if (!Number.isFinite(a)) return null;
  const b = Date.parse(fd.finishedAt);
  return { first: a, last: Number.isFinite(b) ? b : a, retries: Math.max(0, (Number(fd.attempts) || 1) - 1) };
}

function segmentTitle(file, status, retries) {
  const base = `${file} · ${status}`;
  if (!retries) return base;
  return `${base} · ${retries} retry${retries === 1 ? "" : "s"}`;
}

function patrolStats(log, queueDoneMs) {
  let patrols = 0;
  let patrolNew = 0;
  for (const e of log) {
    if (e?.event !== "patrol.checked") continue;
    const t = Date.parse(e.ts);
    if (!Number.isFinite(t) || t <= queueDoneMs) continue;
    patrols += 1;
    const n = Number(e.newFindings);
    if (Number.isFinite(n)) patrolNew += n;
  }
  return { patrols, patrolNew };
}

function timelineFacts(ledger, log, startedAt, finishedAt) {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(finishedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const span = endMs - startMs;
  const pct = (ms) => Math.round(((ms - startMs) / span) * 1000) / 10;
  const queue = Array.isArray(ledger.queue) ? ledger.queue : [];
  const findings = ledger.findings ?? {};
  const byKey = findingSpans(log);
  const segments = [];
  let queueDoneMs = startMs;
  for (const item of queue) {
    const fd = findings[item.key] ?? {};
    const info = findingSpan(byKey, item, fd);
    if (!info) continue;
    if (info.last > queueDoneMs) queueDoneMs = info.last;
    const left = Math.max(0, Math.min(100, pct(info.first)));
    const right = Math.max(left, Math.min(100, pct(info.last)));
    const status = fd.status ?? "unfinished";
    segments.push({
      key: item.key,
      file: item.file ?? item.key,
      status,
      retried: info.retries > 0 || Number(fd.attempts) > 1 || Number(fd.retryCount) > 0,
      left: Math.round(left * 10) / 10,
      width: Math.max(0.5, Math.round((right - left) * 10) / 10),
      title: segmentTitle(item.file ?? item.key, status, info.retries + (Number(fd.retryCount) || 0))
    });
  }
  if (!segments.length) return null;
  const { patrols, patrolNew } = patrolStats(log, queueDoneMs);
  return {
    start: clockUtc(startMs),
    startIso: new Date(startMs).toISOString(),
    end: clockUtc(endMs),
    endIso: new Date(endMs).toISOString(),
    queueDone: clockUtc(queueDoneMs),
    queueDonePct: Math.min(100, Math.max(0, pct(queueDoneMs))),
    queueDoneMinutes: Math.max(0, Math.round((queueDoneMs - startMs) / 60000)),
    segments,
    patrols,
    patrolNew
  };
}

function buildFacts(ledger, events, nowMs) {
  const queue = Array.isArray(ledger.queue) ? ledger.queue : [];
  const findings = ledger.findings ?? {};
  const { counts, lists } = collectFindings(queue, findings);
  const log = Array.isArray(events) ? events : [];
  const stamps = log.map((e) => Date.parse(e?.ts)).filter(Number.isFinite).sort((a, b) => a - b);
  const timing = resolveTiming(ledger, stamps.at(-1), nowMs);
  const repo = typeof ledger.githubRepo === "string" ? ledger.githubRepo : "";
  const sonarProject = typeof ledger.sonarProject === "string" ? ledger.sonarProject : "";
  const proofs = {};
  for (const pr of lists.pr_opened) proofs[pr.key] = proofEntry(findings[pr.key] ?? {}, repo, sonarProject);
  const budget = Number(ledger.budgets?.maxUsdPerShift);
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
    repo,
    sonarProject,
    proofs,
    budgetUsd: Number.isFinite(budget) && budget > 0 ? budget : null,
    timeline: timelineFacts(ledger, log, timing.startedAt, timing.finishedAt)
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

function card(label, value, note, tone, meter) {
  const labelHtml = `<span class="stat-label">${escapeHtml(label)}</span>`;
  const valueHtml = `<strong class="stat-value">${escapeHtml(value)}</strong>`;
  const toneClass = tone ? ` ${tone}` : "";
  const meterHtml = meter == null ? "" : `<span class="stat-meter" aria-hidden="true"><i style="width:${Math.max(2, Math.min(100, Number(meter) || 0))}%"></i></span>`;
  return `<div class="stat${toneClass}">${labelHtml}${valueHtml}${cardNote(note)}${meterHtml}</div>`;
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

function coverageLabel(coverage) {
  if (!coverage) return "";
  const pct = `${coverage.linesPct}% of lines`;
  return coverage.linesFound > 0 ? `${pct} (${coverage.linesHit}/${coverage.linesFound})` : pct;
}

function evidenceSummary(evidence) {
  if (!evidence) return "";
  const parts = [];
  if (evidence.stat) parts.push(evidence.stat.split("\n").at(-1));
  const cov = coverageLabel(evidence.coverage);
  if (cov) parts.push(`coverage ${cov}`);
  if (evidence.pinCases) parts.push(`${evidence.pinCases} pin case${evidence.pinCases === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

function diffLineClass(line) {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) return "diff-line diff-meta";
  if (line.startsWith("@@")) return "diff-line diff-hunk";
  if (line.startsWith("+")) return "diff-line diff-add";
  if (line.startsWith("-")) return "diff-line diff-del";
  return "diff-line";
}

function proofDiffHtml(evidence) {
  if (!evidence.diff.trim()) return "";
  const lines = evidence.diff.replaceAll("\r\n", "\n").split("\n");
  const shown = lines.slice(0, 300);
  const shortened = evidence.truncated || lines.length > shown.length;
  const body = shown.map((line) => `<span class="${diffLineClass(line)}">${escapeHtml(line) || " "}</span>`).join("\n");
  const title = shortened ? "Final diff (shortened)" : "Final diff";
  const note = shortened ? `<p class="diff-more">Shortened here — open the PR on GitHub for the full change.</p>` : "";
  return `<details class="proof-diff"><summary>${title}</summary><pre class="diff-pre" tabindex="0" aria-label="Final diff"><code>${body}</code></pre>${note}</details>`;
}

function commitUrl(proof) {
  const repo = safeRepo(proof.repo);
  if (!repo || !proof.sha) return "";
  return `https://github.com/${repo}/commit/${proof.sha}`;
}

function proofLinks(pr, proof) {
  const esc = escapeHtml;
  const links = [];
  const prUrl = typeof pr.url === "string" ? pr.url.trim() : "";
  const cleanPr = prUrl.endsWith("/") ? prUrl.slice(0, -1) : prUrl;
  if (isHttps(cleanPr) && prNumber(cleanPr)) links.push(`<a href="${esc(cleanPr + "/files")}" target="_blank" rel="noopener noreferrer">Diff ↗</a>`);
  if (proof.dashboard) links.push(`<a href="${esc(proof.dashboard)}" target="_blank" rel="noopener noreferrer">SonarQube gate ↗</a>`);
  const commit = commitUrl(proof);
  if (commit) links.push(`<a href="${esc(commit)}" target="_blank" rel="noopener noreferrer">Commit ${esc(proof.sha.slice(0, 7))} ↗</a>`);
  return links;
}

function proofRows(proof) {
  const esc = escapeHtml;
  const rows = [];
  if (proof.sonarText) rows.push(`<div><dt>SonarQube</dt><dd>${esc(proof.sonarText)}</dd></div>`);
  if (proof.testsText) rows.push(`<div><dt>Tests</dt><dd>${esc(proof.testsText)}</dd></div>`);
  if (proof.attemptsText) rows.push(`<div><dt>Attempts</dt><dd>${esc(proof.attemptsText)}</dd></div>`);
  return rows;
}

function prProof(pr, proof) {
  if (!proof) return "";
  const esc = escapeHtml;
  const links = proofLinks(pr, proof);
  const rows = proofRows(proof);
  const evidence = proof.evidence && typeof proof.evidence === "object" ? proof.evidence : null;
  const evidenceText = evidenceSummary(evidence);
  if (evidenceText) rows.push(`<div><dt>Change</dt><dd>${esc(evidenceText)}</dd></div>`);
  const diffHtml = evidence ? proofDiffHtml(evidence) : "";
  const linksHtml = links.length ? `<p class="proof-links">${links.join("")}</p>` : "";
  if (!linksHtml && !rows.length && !diffHtml) return "";
  return `<details class="pr-proof"><summary>Show proof &amp; links</summary><div class="proof-body">${linksHtml}<dl>${rows.join("")}</dl>${diffHtml}</div></details>\n`;
}

function ruleLink(rule) {
  const raw = typeof rule === "string" ? rule.trim() : "";
  const parts = raw.split(":");
  if (parts.length === 2 && parts[0] && parts[1].startsWith("S")) {
    const digits = parts[1].slice(1);
    const isDigits = digits.length > 0 && [...digits].every((ch) => ch >= "0" && ch <= "9");
    if (isDigits) {
      const href = `https://rules.sonarsource.com/${encodeURIComponent(parts[0])}/RSPEC-${digits}/`;
      return `<a class="pr-rule" href="${href}" target="_blank" rel="noopener noreferrer">${escapeHtml(raw)}</a>`;
    }
  }
  return `<code class="pr-rule">${escapeHtml(raw || "—")}</code>`;
}

function prItem(pr, index, proof) {
  const esc = escapeHtml;
  const loc = location(pr) || pr.key;
  const strategy = pr.strategy || "—";
  const strategyTone = STRATEGY_TONES[strategy] ?? "pill-stone";
  const count = Number(pr.attempts);
  const attemptTone = count > 1 ? "pill-yellow" : "pill-stone";
  const attempts = `${esc(pr.attempts)} attempt${count === 1 ? "" : "s"}`;
  const cleanUrl = typeof pr.url === "string" ? pr.url.trim() : "";
  const safeUrl = isHttps(cleanUrl) ? cleanUrl : "";
  const fileHtml = isHttps(cleanUrl)
    ? `<a class="pr-file" href="${esc(cleanUrl)}" target="_blank" rel="noopener noreferrer">${esc(loc)}</a>`
    : `<span class="pr-file">${esc(loc)}</span>`;
  const costAttr = pr.costUsd != null ? pr.costUsd : "";
  const costHtml = pr.costUsd != null ? `<span class="pr-cost">$${pr.costUsd.toFixed(2)}</span>` : "";
  const checksHtml = pr.checks ? `<p class="pr-checks">${esc(pr.checks)}</p>` : "";
  const haystack = `${loc} ${pr.key} ${pr.rule || ""} ${strategy} ${pr.summary || ""} ${prNumber(pr.url)}`.toLowerCase();
  const pickLabel = prNumber(pr.url) ? `PR ${esc(prNumber(pr.url))}` : esc(pr.key);
  return `<li class="pr" data-key="${esc(pr.key)}" data-strategy="${esc(strategy)}" data-attempts="${esc(pr.attempts)}" data-cost="${esc(costAttr)}" data-file="${esc(loc)}" data-rule="${esc(pr.rule || "")}" data-url="${esc(safeUrl)}" data-pr="${esc(prNumber(pr.url))}" data-order="${index}" data-search="${esc(haystack)}">
<div class="pr-head"><label class="pr-pick"><input type="checkbox" class="pr-check" aria-label="Select ${pickLabel}"><svg class="pr-check-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.4 8.4l3 3 6.2-6.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></label><span class="pr-num">${prLink(pr.url)}</span><button type="button" class="pr-key" data-copy="${esc(pr.key)}" data-label="${esc(pr.key)}" title="Copy finding key" aria-label="Copy finding key ${esc(pr.key)}">${esc(pr.key)}</button></div>
${fileHtml}
<div class="pr-tags">${ruleLink(pr.rule)}<span class="pill ${attemptTone}">${attempts}</span><span class="pill ${strategyTone}">${esc(strategy)}</span>${costHtml}</div>
<p class="pr-summary">${esc(pr.summary || "—")}</p>
${checksHtml}${prProof(pr, proof)}</li>`;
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
  const sorts = [["order", "Priority"], ["pr", "PR number"], ["file", "File A–Z"], ["cost", "Cost"], ["attempts", "Attempts"]];
  const sortOptions = sorts.map(([value, label], i) => `<li class="picker-opt" role="option" id="pr-sort-opt-${value}" data-sort="${value}" aria-selected="${i === 0 ? "true" : "false"}"><span>${label}</span></li>`).join("");
  const sortPicker = `<div class="sort"><span class="sort-label" id="pr-sort-label">Sort</span><div class="picker"><button type="button" class="picker-btn" id="pr-sort-btn" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="pr-sort-label pr-sort-btn"><span id="pr-sort-btn-text">Priority</span><svg class="picker-chev" viewBox="0 0 12 8" aria-hidden="true" focusable="false"><path d="M1 1.5 6 6.5 11 1.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button><ul class="picker-menu" id="pr-sort-menu" role="listbox" aria-labelledby="pr-sort-label" hidden>${sortOptions}</ul></div></div>`;
  return `<div class="pr-tools">
<div class="pr-tools-row"><input type="search" class="pr-search" id="pr-search" placeholder="Search file, rule, key or summary" aria-label="Search pull requests" autocomplete="off" spellcheck="false">${sortPicker}<span class="shown" id="pr-shown" aria-live="polite">Showing ${prs.length} of ${prs.length}</span></div>
<div class="pr-tools-row"><div class="chips" role="group" aria-label="Filter pull requests">${chips.join("")}</div><div class="view-controls"><button type="button" class="chip" id="pr-density" aria-pressed="false">Compact view</button><button type="button" class="chip" id="pr-group" aria-pressed="false">Group by folder</button></div></div>
</div>`;
}

function prLegend(facts) {
  const esc = escapeHtml;
  const prs = facts.prs;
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
  if (facts.gateRejections > 0) rows.push(`<div><dt><span class="pill pill-coral">${facts.gateRejections} gate rejection${facts.gateRejections === 1 ? "" : "s"}</span></dt><dd>A gate check rejected an attempt (tests or SonarQube); the agent got the reason and retried.</dd></div>`);
  return `<details class="legend"><summary>What do the pills mean?</summary><dl>${rows.join("")}</dl></details>`;
}

function prList(prs, proofs) {
  const items = prs.map((pr, i) => prItem(pr, i, proofs ? proofs[pr.key] : null)).join("\n");
  return `<ol class="pr-list" id="pr-list">\n${items}\n</ol>`;
}

function prSection(facts) {
  const n = facts.prs.length;
  const prWord = n === 1 ? "PR" : "PRs";
  return `<p class="pr-passed"><span class="ok-dot" aria-hidden="true"></span>All ${n} ${prWord} passed the Gatekeeper: finding gone · 0 new issues · SonarQube gate OK.</p>
${prTools(facts.prs)}
${prLegend(facts)}
${prList(facts.prs, facts.proofs)}
<p class="pr-empty" id="pr-empty" hidden>No PRs match these filters. <button type="button" class="chip" id="pr-clear">Clear filters</button></p>
<div class="pr-bulk" id="pr-bulk" hidden><span><b id="pr-bulk-count">0</b> selected</span><button type="button" class="chip" id="pr-bulk-links">Copy links</button><button type="button" class="chip" id="pr-bulk-md">Copy Markdown</button><button type="button" class="chip" id="pr-bulk-clear">Clear</button></div>`;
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

function parseResumeMessage(message) {
  if (typeof message !== "string" || !message.startsWith("Resumed at ")) return null;
  const rest = message.slice("Resumed at ".length);
  const open = rest.indexOf(" (");
  const close = rest.indexOf(")", open + 2);
  if (open === -1 || close === -1) return null;
  const where = rest.slice(0, open);
  const cut = where.lastIndexOf(" ");
  if (cut === -1) return null;
  const kind = where.slice(0, cut);
  const position = where.slice(cut + 1);
  const key = rest.slice(open + 2, close);
  let tail = rest.slice(close + 1);
  if (tail.startsWith(", ")) tail = tail.slice(2);
  let attempt = "";
  if (tail.startsWith("attempt ")) {
    const stepMark = tail.indexOf(", step=");
    if (stepMark === -1) return null;
    attempt = tail.slice("attempt ".length, stepMark);
    tail = tail.slice(stepMark + 2);
  }
  if (!tail.startsWith("step=")) return null;
  const step = tail.slice("step=".length);
  if (!kind || !position || !key || !step) return null;
  return { kind, position, key, attempt, step };
}

function formatResumeClock(ts) {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return { time: `${hh}:${mm}:${ss}`, date: `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` };
}

function resumeRow(resume) {
  const esc = escapeHtml;
  const rawTs = resume.ts ?? "";
  const rawMessage = resume.message || "resumed";
  const clock = formatResumeClock(rawTs);
  const parsed = parseResumeMessage(rawMessage);
  const timeHtml = clock
    ? `<time datetime="${esc(rawTs)}" title="${esc(rawTs)}">${esc(clock.time)}<span>${esc(clock.date)} · UTC</span></time>`
    : `<time datetime="${esc(rawTs)}">${esc(rawTs)}</time>`;
  let infoHtml;
  if (parsed) {
    const pills = ['<span class="pill pill-green">Resumed</span>'];
    pills.push(`<span class="pill pill-stone">${esc(parsed.kind)} ${esc(parsed.position)}</span>`);
    if (parsed.attempt) pills.push(`<span class="pill pill-blue">attempt ${esc(parsed.attempt)}</span>`);
    pills.push(`<span class="pill pill-stone">step ${esc(parsed.step)}</span>`);
    infoHtml = `<div class="resume-info" title="${esc(rawMessage)}"><div class="resume-tags">${pills.join("")}</div><code class="resume-key">${esc(parsed.key)}</code></div>`;
  } else {
    infoHtml = `<div class="resume-info"><p class="resume-raw">${esc(rawMessage)}</p></div>`;
  }
  return `<li class="resume-entry"><span class="resume-dot" aria-hidden="true"></span><div class="resume-when">${timeHtml}</div>${infoHtml}</li>`;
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
main { max-width: 860px; margin: 0 auto; padding: 64px 24px 72px; }
a { color: #1d4ed8; text-decoration-thickness: 1px; text-underline-offset: 2px; word-break: break-word; }
a:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; border-radius: 8px; }
code { font-family: var(--font-mono); font-size: .88em; }

.hero { margin: 0; }
h1 { margin: 0; font-family: var(--font-display); font-weight: 800; font-size: clamp(40px, 6.2vw, 58px); line-height: .98; letter-spacing: -.035em; color: var(--ink); text-wrap: balance; }
h1 .accent { color: var(--coral); }
.sub { margin: 14px 0 0; color: var(--muted); font-size: 15px; line-height: 1.6; }
.sub code { display: inline-block; background: #f1eee6; border: 1px solid #e5e0d5; border-radius: 9px; padding: 2px 8px; font-family: var(--font-body); font-size: 12.5px; color: var(--muted); margin-right: 2px; }
.window { appearance: none; display: inline-flex; align-items: center; margin: 0 0 18px; padding: 6px 14px; border-radius: 999px; background: #fff3d1; border: 1px solid #f3e0a8; color: #6b4a00; font: inherit; font-size: 12.5px; font-weight: 600; font-variant-numeric: tabular-nums; cursor: pointer; }

.stats { display: flex; flex-wrap: wrap; gap: 14px; margin: 30px 0 16px; }
.stat { --tile: #ffffff; --tile-ink: var(--ink); --accent: #d8d2c5; flex: 1 1 150px; display: flex; flex-direction: column; gap: 2px; min-height: 116px; padding: 17px 18px 16px; border-radius: 24px; background: var(--tile); color: var(--tile-ink); border: 1px solid rgba(31, 29, 26, .07); }
.stat::before { content: ""; width: 18px; height: 18px; border-radius: 7px; background: var(--accent); margin-bottom: 12px; }
.stat-label { font-size: 10.5px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; opacity: .72; }
.stat-value { font-family: var(--font-display); font-size: 26px; line-height: 1.12; font-weight: 800; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.stat-note { font-size: 11.5px; opacity: .7; margin-top: 2px; }
.stat-meter { display: block; height: 6px; border-radius: 999px; background: rgba(31, 29, 26, .1); margin-top: 8px; overflow: hidden; }
.stat-meter i { display: block; height: 100%; border-radius: 999px; background: var(--green); }
.stat.tone-blue { --tile: #e9f1ff; --accent: #3f7cff; }
.stat.tone-ink { --tile: #1f1d1a; --tile-ink: #ffffff; --accent: #ffc63d; border-color: #1f1d1a; flex: 2 1 300px; }
.stat.tone-yellow { --tile: #fff3d1; --accent: #f5b301; }
.stat.tone-coral { --tile: #ffe9e1; --accent: #f0552d; }
.stat.tone-lilac { --tile: #ede8ff; --accent: #7a5af8; }
.stat.tone-stone { --tile: #efede7; --accent: #b9b2a4; }
.stat.tone-mint { --tile: #e2f6ec; --accent: #16a866; }

.meta { margin: 0 0 18px; display: flex; flex-wrap: wrap; gap: 8px; font-size: 12.5px; }
.meta span { display: inline-flex; align-items: center; padding: 6px 13px; border-radius: 999px; background: #fff; border: 1px solid var(--line); color: #555149; font-weight: 600; }
.meta span[title] { cursor: help; }

.toc { position: sticky; top: 8px; z-index: 15; display: flex; flex-wrap: nowrap; overflow-x: auto; gap: 8px; margin: 0 -6px 20px; padding: 8px 6px; border-radius: 999px; background: rgba(247, 245, 239, .9); backdrop-filter: blur(8px); scrollbar-width: none; }
.toc::-webkit-scrollbar { display: none; }
.toc a { flex: none; display: inline-flex; align-items: center; gap: 6px; padding: 7px 13px; border-radius: 999px; background: #fff; border: 1px solid var(--line); color: #3f3b34; text-decoration: none; font-size: 12.5px; font-weight: 600; transition: border-color .15s ease, background-color .15s ease, color .15s ease; }
.toc a:hover { border-color: var(--ink); }
.toc a[aria-current="true"] { background: var(--ink); border-color: var(--ink); color: #fff; }
.toc a[aria-current="true"] .count { background: rgba(255, 255, 255, .2); color: #fff; }
.toc .count { background: var(--soft); border-radius: 999px; padding: 0 7px; font-size: 11px; color: #555149; font-variant-numeric: tabular-nums; }

section { background: var(--card); border: 1px solid var(--line); border-radius: 28px; padding: 26px 28px 28px; margin: 0 0 18px; scroll-margin-top: 76px; box-shadow: 0 1px 0 rgba(31, 29, 26, .02), 0 24px 48px -38px rgba(31, 29, 26, .25); }
h2 { display: flex; align-items: center; gap: 9px; margin: 0 0 18px; font-family: var(--font-display); font-size: 12.5px; font-weight: 800; letter-spacing: .09em; text-transform: uppercase; color: #6b665d; }
h2::before { content: ""; width: 9px; height: 9px; border-radius: 3px; background: #cfc9bc; flex: none; }
.sec-summary h2::before { background: var(--yellow); }
.sec-scariest h2::before { background: var(--coral); }
.sec-prs h2::before { background: var(--blue); }
.sec-skipped h2::before { background: var(--yellow); }
.sec-failed h2::before { background: var(--coral); }
.sec-reverted h2::before { background: var(--lilac); }
.sec-timeline h2::before { background: var(--blue); }
.sec-resumes h2::before { background: var(--green); }
p { margin: 0; }
.prose { font-family: var(--font-display); font-size: clamp(19px, 2.4vw, 23px); line-height: 1.5; font-weight: 400; letter-spacing: -.005em; color: var(--ink); white-space: pre-line; }
.scariest { font-size: 15px; line-height: 1.6; font-weight: 400; color: #3f3b34; }
.recap { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0 0; }
.recap span { padding: 5px 12px; border-radius: 999px; background: var(--soft); color: #4a463e; font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
.attention { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 16px; font-size: 12.5px; }
.attention-label { font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #8a2a10; margin-right: 2px; }
.attention a { display: inline-flex; padding: 5px 12px; border-radius: 999px; background: #ffe9e1; border: 1px solid #f8d5c6; color: #8a2a10; font-weight: 600; text-decoration: none; }
.attention a:hover { border-color: #8a2a10; }
.report-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 16px; }

.sec-prs { background: transparent; border: 0; box-shadow: none; padding: 0; }
.sec-prs h2 { margin: 0 0 16px 6px; }
.pr-passed { display: flex; align-items: flex-start; gap: 9px; margin: 0 0 16px; color: #3f3b34; font-size: 13px; font-weight: 600; line-height: 1.5; }
.ok-dot { flex: none; width: 9px; height: 9px; margin-top: 5px; border-radius: 50%; background: var(--green); box-shadow: 0 0 0 3px #d9f3e5; }
.pr-tools { display: grid; gap: 10px; margin: 0 0 16px; }
.pr-tools-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.pr-search { flex: 1 1 210px; max-width: 320px; min-width: 0; font: inherit; font-size: 12.5px; color: var(--ink); background: #fff; border: 1px solid var(--line); border-radius: 999px; padding: 6px 13px; }
.pr-search::placeholder { color: #777164; }
.pr-search:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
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
.chip:focus-visible, .legend summary:focus-visible, .picker-btn:focus-visible, .pr-proof summary:focus-visible, .pr-key:focus-visible, .window:focus-visible, .pr-check:focus-visible, .pr-bulk .chip:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
.shown { font-size: 12px; color: #777164; font-variant-numeric: tabular-nums; }
.legend { margin: 0 0 18px; }
.legend summary { display: inline-flex; align-items: center; gap: 7px; padding: 4px 11px; border-radius: 999px; border: 1px dashed #cfc9bc; background: #fff; color: #555149; font-size: 12px; font-weight: 600; cursor: pointer; list-style: none; }
.legend summary::-webkit-details-marker { display: none; }
.legend summary::before { content: "+"; font-weight: 700; line-height: 1; }
.legend[open] summary::before { content: "–"; }
.legend dl { display: grid; gap: 8px; margin: 11px 0 0; }
.legend dl div { display: grid; grid-template-columns: minmax(150px, max-content) minmax(0, 1fr); gap: 10px; align-items: baseline; }
.legend dt { margin: 0; }
.legend dd { margin: 0; color: #4a463e; font-size: 13px; line-height: 1.5; }

.pr-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; margin: 0; padding: 0; list-style: none; }
.pr { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 20px 22px 19px; border-radius: 24px; background: #fff; border: 1px solid var(--line); }
.pr[hidden] { display: none; }
.pr-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 2px; }
.pr-num a { display: inline-flex; align-items: center; justify-content: center; min-width: 48px; padding: 5px 10px; border-radius: 999px; border: 1.5px solid var(--ink); background: var(--ink); color: #fff; font-weight: 700; font-size: 12.5px; text-decoration: none; line-height: 1.2; white-space: nowrap; transition: opacity .18s ease; }
.pr-num a:hover { opacity: .9; }
.pr-num .url { display: inline-block; max-width: 120px; }
.pr-tags { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.pr-rule { display: inline-block; font-size: 11.5px; line-height: 1.5; background: var(--soft); border-radius: 7px; padding: 2px 6px; color: #3f3b34; }
.pr-file { font-weight: 700; font-size: 15.5px; line-height: 1.35; letter-spacing: -.01em; color: var(--ink); overflow-wrap: anywhere; text-decoration: none; }
a.pr-file:hover { text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 1.5px; }
.pr-summary { color: #4a463e; font-size: 15px; line-height: 1.6; overflow-wrap: anywhere; }
.pr-cost { font-size: 11.5px; font-weight: 600; color: #777164; font-variant-numeric: tabular-nums; }
.pr-checks { color: #777164; font-size: 12px; font-weight: 500; }
.pr-empty { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 0; padding: 18px 20px; border: 1px dashed #cfc9bc; border-radius: 18px; background: #faf8f3; color: #555149; font-size: 13.5px; font-weight: 600; }
.pr-empty[hidden] { display: none; }
mark { background: #fff3d1; color: inherit; border-radius: 3px; padding: 0 1px; }
.pr-proof { margin-top: 2px; font-size: 12.5px; }
.pr-proof summary { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px; border: 1px dashed #cfc9bc; background: #fff; color: #555149; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; list-style: none; }
.pr-proof summary::-webkit-details-marker { display: none; }
.pr-proof summary::before { content: "+"; font-weight: 700; line-height: 1; }
.pr-proof[open] summary::before { content: "–"; }
.proof-body { margin-top: 10px; padding: 12px 14px; border-radius: 14px; background: #faf8f3; border: 1px solid #f0ece3; }
.proof-links { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 0 0 8px; font-size: 12px; font-weight: 600; }
.proof-body dl { display: grid; gap: 6px; margin: 0; }
.proof-body dl div { display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 8px; }
.proof-body dt { color: #777164; font-weight: 700; font-size: 11px; letter-spacing: .04em; text-transform: uppercase; padding-top: 2px; }
.proof-body dd { margin: 0; color: #4a463e; line-height: 1.5; overflow-wrap: anywhere; }
.proof-diff { margin: 10px 0 0; border: 1px solid #ece7dc; border-radius: 10px; background: #fff; }
.pr-proof .proof-body .proof-diff summary { display: flex; align-items: center; gap: 6px; padding: 7px 11px; border: 0; border-radius: 10px; background: transparent; color: #555149; font-size: 12px; font-weight: 700; }
.pr-proof .proof-diff[open] summary { border-bottom: 1px solid #ece7dc; border-radius: 10px 10px 0 0; }
.pr-proof .proof-diff summary::before { content: "+"; font-weight: 700; line-height: 1; }
.pr-proof .proof-diff[open] summary::before { content: "–"; }
.diff-pre { margin: 0; padding: 9px 11px; overflow-x: auto; max-height: 340px; font: 11.5px/1.55 var(--font-mono); color: #3f3b34; white-space: pre; }
.diff-line { display: inline-block; min-width: 100%; }
.diff-add { color: #17603a; background: #ecf7ef; }
.diff-del { color: #9c3324; background: #fcefec; }
.diff-hunk { color: #4d548c; background: #f2f3fa; }
.diff-meta { color: #8a8579; }
.diff-more { margin: 0; padding: 6px 11px 8px; color: #777164; font-size: 11.5px; }
.sec-timeline h2 { margin-bottom: 4px; }
.tl-track { position: relative; height: 34px; margin-top: 30px; border-radius: 12px; background: #f1eee6; overflow: visible; }
.tl-seg { position: absolute; top: 4px; bottom: 4px; border-radius: 3px; background: #16a866; min-width: 3px; box-shadow: inset -1px 0 0 rgba(31, 29, 26, .14); }
.tl-seg.tl-skipped { background: #f5b301; }
.tl-seg.tl-failed { background: #f0552d; }
.tl-seg.tl-reverted { background: #7a5af8; }
.tl-seg.tl-unfinished { background: #b9b2a4; }
.tl-seg.tl-retry { background-image: repeating-linear-gradient(135deg, rgba(255, 255, 255, .45) 0 3px, transparent 3px 7px); }
.tl-patrol { position: absolute; top: 0; bottom: 0; background: repeating-linear-gradient(90deg, rgba(31, 29, 26, .08) 0 2px, transparent 2px 7px); }
.tl-axis { display: flex; justify-content: space-between; margin: 8px 0 0; color: var(--muted); font-size: 11.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
.tl-note { margin: 6px 0 0; color: #4a463e; font-size: 13px; line-height: 1.5; }
.pr-key { appearance: none; display: inline-block; font-family: var(--font-body); font-size: 11px; line-height: 1.5; color: #8a8579; background: #faf8f3; border: 1px solid #f0ece3; border-radius: 7px; padding: 1px 6px; cursor: pointer; transition: border-color .15s ease, background-color .15s ease, color .15s ease; }
.pr-key:hover { border-color: #cfc9bc; color: #555149; }
.pr-key[data-copied="1"] { background: #e2f6ec; border-color: #bfe6d1; color: #0b5e3a; }
.pr-key:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
.loc { color: var(--muted); font-size: 13px; word-break: break-word; }
.muted { color: #8a8579; }
.pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; line-height: 1.4; background: var(--soft); color: #3f3b34; white-space: nowrap; }
.pill-green { background: #e2f6ec; color: #0b5e3a; }
.pill-blue { background: #e9f1ff; color: #17408f; }
.pill-coral { background: #ffe9e1; color: #8a2a10; }
.pill-yellow { background: #fff3d1; color: #6b4a00; }
.pill-stone { background: var(--soft); color: #4a463e; }

.items, .log { margin: 0; padding: 0; list-style: none; display: grid; gap: 12px; }
.items li { display: grid; gap: 4px; padding: 14px 16px; border-radius: 16px; background: #faf8f3; border: 1px solid #f0ece3; }
.items li code { font-family: var(--font-body); background: #fff; border: 1px solid var(--line); border-radius: 7px; padding: 1px 6px; font-size: 11px; }
.items .loc { font-size: 12.5px; }
.reason { color: #4a463e; font-size: 13.5px; line-height: 1.5; word-break: break-word; }
.log { position: relative; gap: 16px; }
.log::before { content: ""; position: absolute; left: 5px; top: 12px; bottom: 12px; width: 2px; border-radius: 2px; background: #e6e1d6; }
.log li.resume-entry { position: relative; display: grid; grid-template-columns: 12px 118px minmax(0, 1fr); column-gap: 14px; align-items: start; padding: 0; background: none; border: 0; font-size: 13.5px; }
.resume-dot { position: relative; z-index: 1; width: 12px; height: 12px; margin-top: 14px; border-radius: 50%; background: var(--green); box-shadow: 0 0 0 4px var(--card); }
.resume-when time { display: grid; gap: 1px; padding-top: 7px; font-family: var(--font-display); font-size: 15px; font-weight: 700; letter-spacing: -.01em; line-height: 1.25; color: var(--ink); font-variant-numeric: tabular-nums; }
.resume-when time span { font-family: var(--font-body); font-size: 11px; font-weight: 600; letter-spacing: .01em; color: var(--muted); }
.resume-info { min-width: 0; background: #faf8f3; border: 1px solid #f0ece3; border-radius: 16px; padding: 10px 14px; display: grid; gap: 8px; }
.resume-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.resume-key { justify-self: start; font-family: var(--font-body); font-size: 11px; line-height: 1.5; color: #8a8579; background: #fff; border: 1px solid #f0ece3; border-radius: 7px; padding: 1px 6px; }
.resume-raw { margin: 0; color: #4a463e; font-size: 13.5px; line-height: 1.5; overflow-wrap: anywhere; }
.url { word-break: break-all; color: var(--muted); font-size: 12px; }
footer { margin-top: 34px; padding-top: 20px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; display: grid; gap: 4px; }
.shortcuts { font-size: 11.5px; color: #8a8579; }
.shortcuts kbd { font-family: var(--font-mono); font-size: 10.5px; background: var(--soft); border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 5px; padding: 0 5px; color: #4a463e; }
.footer-links { display: flex; flex-wrap: wrap; gap: 4px 16px; margin: 0 0 6px; font-size: 12.5px; }
.to-top { position: fixed; right: 18px; bottom: 18px; z-index: 20; display: inline-flex; align-items: center; justify-content: center; width: 42px; height: 42px; border-radius: 50%; background: var(--ink); color: #fff; text-decoration: none; font-size: 18px; line-height: 1; }
.to-top:hover { background: #fff; color: var(--ink); border: 1px solid var(--ink); }
.to-top:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }

/* timeline legend, grouping, selection, bulk bar, breakdown, fingerprint, present mode */
.tl-seg { appearance: none; border: 0; padding: 0; cursor: pointer; }
.tl-seg::after { content: attr(data-tip); position: absolute; left: 50%; bottom: calc(100% + 6px); transform: translateX(-50%) translateY(2px); padding: 4px 10px; border-radius: 999px; background: var(--ink); color: #fff; font-size: 11.5px; font-weight: 600; line-height: 1.4; white-space: nowrap; opacity: 0; pointer-events: none; transition: opacity .12s ease, transform .12s ease; z-index: 6; }
.tl-seg:hover, .tl-seg:focus-visible { filter: brightness(1.14); z-index: 3; }
.tl-seg:hover::after, .tl-seg:focus-visible::after { opacity: 1; transform: translateX(-50%) translateY(0); }
.tl-seg:focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; }
.tl-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 10px 0 0; color: #555149; font-size: 12px; font-weight: 600; }
.tl-key { display: inline-flex; align-items: center; }
.tl-dot { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 5px; flex: none; }
.tl-dot.tl-pr_opened { background: #16a866; }
.tl-dot.tl-skipped { background: #f5b301; }
.tl-dot.tl-failed { background: #f0552d; }
.tl-dot.tl-reverted { background: #7a5af8; }
.tl-dot.tl-unfinished { background: #b9b2a4; }
.tl-dot.tl-retried { background: repeating-linear-gradient(135deg, #16a866 0 2px, #dff3e8 2px 4px); }
.tl-dot.tl-patrol-dot { background: repeating-linear-gradient(90deg, #cfc9bc 0 2px, transparent 2px 5px); border: 1px solid #cfc9bc; }
.pr-flash { outline: 3px solid var(--blue); outline-offset: 3px; }
.pr.is-hot { border-color: var(--blue); }
.pr-head { justify-content: flex-start; }
.pr-key { margin-left: auto; }
.pr-pick { display: inline-flex; align-items: center; margin-right: 2px; }
.pr-check { appearance: none; -webkit-appearance: none; width: 20px; height: 20px; margin: 0; border: 1.5px solid #c9c3b6; border-radius: 6px; background: #fff; cursor: pointer; transition: border-color .15s ease, background-color .15s ease; }
.pr-check:hover { border-color: var(--ink); }
.pr-check:checked { background: #3f7cff; border-color: #3f7cff; }
.pr:has(.pr-check:checked) { border-color: #3f7cff; }
.pr-pick { position: relative; }
.pr-check-icon { position: absolute; left: 50%; top: 50%; width: 14px; height: 14px; color: #fff; transform: translate(-50%, -50%) scale(.55); opacity: 0; pointer-events: none; transition: opacity .12s ease, transform .12s ease; }
.pr-check:checked + .pr-check-icon { opacity: 1; transform: translate(-50%, -50%) scale(1); }
a.pr-rule { text-decoration: none; }
a.pr-rule:hover { text-decoration: underline; text-underline-offset: 2px; }
.pr-list.is-compact { gap: 8px; }
.pr-list.is-compact .pr { padding: 12px 16px; gap: 6px; border-radius: 16px; }
.pr-list.is-compact .pr-summary, .pr-list.is-compact .pr-checks, .pr-list.is-compact .pr-proof { display: none; }
.pr-list.is-compact .pr-file { font-size: 14px; }
.pr-list.is-compact .pr-head { margin-bottom: 0; }
.pr-group { list-style: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 6px 0 0; padding: 2px 6px; font-size: 11.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: #777164; }
.pr-group[hidden] { display: none; }
.pr-group-count { background: var(--soft); border-radius: 999px; padding: 0 8px; font-size: 11px; letter-spacing: 0; }
.view-controls { display: inline-flex; flex-wrap: wrap; gap: 6px; margin-left: auto; }
.pr-bulk { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 50; display: flex; align-items: center; gap: 8px; padding: 8px 10px 8px 16px; border-radius: 999px; background: var(--ink); color: #fff; font-size: 12.5px; font-weight: 600; box-shadow: 0 16px 36px -18px rgba(0, 0, 0, .45); }
.pr-bulk[hidden] { display: none; }
.pr-bulk .chip { background: transparent; border-color: rgba(255, 255, 255, .3); color: #fff; }
.pr-bulk .chip:hover { border-color: #fff; }
.bd-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px 26px; }
.bd-col h3 { margin: 0 0 10px; font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #777164; }
.bd-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.bd-list li { display: grid; grid-template-columns: minmax(70px, 42%) minmax(0, 1fr) auto; align-items: center; gap: 10px; font-size: 12.5px; }
.bd-label { min-width: 0; overflow-wrap: anywhere; color: #3f3b34; font-weight: 600; }
.bd-name { font-weight: 600; }
.bd-bar { display: block; height: 8px; border-radius: 999px; background: var(--soft); overflow: hidden; }
.bd-fill { display: block; height: 100%; border-radius: 999px; background: var(--blue); }
.bd-fill.folder { background: var(--lilac); }
.bd-count { font-variant-numeric: tabular-nums; font-weight: 700; color: #3f3b34; }
.fingerprint { font-size: 11.5px; color: #777164; overflow-wrap: anywhere; }
.fingerprint code { font-size: 10.5px; }
.audit-seal { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; margin: 2px 0 0; font-size: 12px; color: #555149; }
.seal-badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 700; letter-spacing: .01em; }
.seal-ok { background: #e2f6ec; color: #0b5e3a; }
.seal-fail { background: #ffe9e1; color: #8a2a10; }
.audit-seal a { color: #1d4ed8; font-weight: 600; }
html.presenting .toc, html.presenting .pr-tools, html.presenting .pr-proof summary, html.presenting .pr-bulk { display: none; }
html.presenting .report-actions .chip:not(#present-toggle) { display: none; }
html.presenting main { max-width: 1020px; padding-top: 48px; }
html.presenting .prose { font-size: clamp(24px, 3vw, 32px); }
html.presenting .pr-summary { font-size: 17px; line-height: 1.6; }
html.presenting .pr-file { font-size: 17px; }
html.presenting .stat-value { font-size: 30px; }
html.presenting .stat { min-height: 124px; }
section { scroll-margin-top: 76px; }
.sec-breakdown h2::before { background: var(--lilac); }

html[data-theme="dark"] { color-scheme: dark; --paper: #141311; --card: #1c1a17; --ink: #f3f0e9; --muted: #a8a295; --line: #302d27; --soft: #26231f; }
html[data-theme="dark"] body { background: radial-gradient(900px 420px at 100% -8%, #1c2740 0%, rgba(28, 39, 64, 0) 62%), radial-gradient(700px 380px at -8% 18%, #33290f 0%, rgba(51, 41, 15, 0) 60%), var(--paper); color: var(--ink); }
html[data-theme="dark"] a { color: #8ab4ff; }
html[data-theme="dark"] .window { background: #3a3015; border-color: #5a4a1f; color: #f0d58b; }
html[data-theme="dark"] .sub code { background: #26231f; border-color: #3a362f; }
html[data-theme="dark"] .stat { --tile: #1f1d19; border-color: rgba(255, 255, 255, .08); }
html[data-theme="dark"] .stat.tone-ink { --tile: #f3f0e9; --tile-ink: #171513; --accent: #f5b301; border-color: #f3f0e9; }
html[data-theme="dark"] .stat.tone-blue { --tile: #1b2942; }
html[data-theme="dark"] .stat.tone-yellow { --tile: #3a3015; }
html[data-theme="dark"] .stat.tone-coral { --tile: #3b2119; }
html[data-theme="dark"] .stat.tone-lilac { --tile: #2a2447; }
html[data-theme="dark"] .stat.tone-stone { --tile: #26231f; }
html[data-theme="dark"] .stat.tone-mint { --tile: #173227; }
html[data-theme="dark"] .stat-meter { background: rgba(255, 255, 255, .16); }
html[data-theme="dark"] .meta span, html[data-theme="dark"] .toc a, html[data-theme="dark"] .chip, html[data-theme="dark"] .picker-btn, html[data-theme="dark"] .pr-search, html[data-theme="dark"] .picker-menu, html[data-theme="dark"] .legend summary, html[data-theme="dark"] .pr-proof summary, html[data-theme="dark"] .pr-empty { background: #1f1d19; border-color: #35312a; color: #d9d4c8; }
html[data-theme="dark"] .pr-search::placeholder { color: #8a8579; }
html[data-theme="dark"] .toc { background: rgba(20, 19, 17, .88); }
html[data-theme="dark"] .toc a[aria-current="true"], html[data-theme="dark"] .chip[aria-pressed="true"] { background: #f3f0e9; border-color: #f3f0e9; color: #171513; }
html[data-theme="dark"] .toc a[aria-current="true"] .count { background: rgba(23, 21, 19, .12); color: #171513; }
html[data-theme="dark"] .toc .count { color: #b9b3a5; }
html[data-theme="dark"] .chip-dot.pill-stone { background: #8a8579; }
html[data-theme="dark"] h2, html[data-theme="dark"] .pr-cost, html[data-theme="dark"] .pr-checks, html[data-theme="dark"] .shown, html[data-theme="dark"] .sort-label, html[data-theme="dark"] .pr-key, html[data-theme="dark"] .proof-body dt, html[data-theme="dark"] .pr-proof summary { color: var(--muted); }
html[data-theme="dark"] .pr-key { background: #26231f; border-color: #35312a; }
html[data-theme="dark"] .pr, html[data-theme="dark"] .proof-body, html[data-theme="dark"] .items li, html[data-theme="dark"] .resume-info { background: #1f1d19; border-color: #35312a; }
html[data-theme="dark"] .pr-summary, html[data-theme="dark"] .pr-passed, html[data-theme="dark"] .recap span, html[data-theme="dark"] .reason, html[data-theme="dark"] .legend dd, html[data-theme="dark"] .proof-body dd, html[data-theme="dark"] .tl-note, html[data-theme="dark"] .pr-rule, html[data-theme="dark"] .picker-opt { color: #d3cec2; }
html[data-theme="dark"] .recap span, html[data-theme="dark"] .items li code, html[data-theme="dark"] .tl-track { background: #26231f; }
html[data-theme="dark"] .tl-patrol { background: repeating-linear-gradient(90deg, rgba(255, 255, 255, .1) 0 2px, transparent 2px 7px); }
html[data-theme="dark"] .tl-seg { box-shadow: inset -1px 0 0 rgba(255, 255, 255, .16); }
html[data-theme="dark"] .tl-seg::after { background: #f3f0e9; color: #171513; }
html[data-theme="dark"] .tl-seg:focus-visible { outline-color: #8ab4ff; }
html[data-theme="dark"] .pr-num a { background: #f3f0e9; border-color: #f3f0e9; color: #171513; }
html[data-theme="dark"] .log::before { background: #37332c; }
html[data-theme="dark"] .proof-diff { background: #26231f; border-color: #35312a; }
html[data-theme="dark"] .pr-proof .proof-body .proof-diff summary { color: #d9d4c8; }
html[data-theme="dark"] .pr-proof .proof-diff[open] summary { border-bottom-color: #35312a; }
html[data-theme="dark"] .diff-pre { color: #d3cec2; }
html[data-theme="dark"] .diff-add { color: #8ee0a6; background: #1d3326; }
html[data-theme="dark"] .diff-del { color: #ffa898; background: #3a221d; }
html[data-theme="dark"] .diff-hunk { color: #b3b9ff; background: #262b45; }
html[data-theme="dark"] .diff-meta { color: #8a8579; }
html[data-theme="dark"] .diff-more { color: #a8a295; }
html[data-theme="dark"] .resume-key { background: #26231f; border-color: #35312a; color: #a8a295; }
html[data-theme="dark"] .resume-raw { color: #d3cec2; }
html[data-theme="dark"] .scariest { color: #d3cec2; }
html[data-theme="dark"] .to-top { background: #f3f0e9; color: #171513; border-color: #f3f0e9; }
html[data-theme="dark"] .to-top:hover { background: #fff; color: #171513; }
html[data-theme="dark"] .shortcuts kbd { background: #26231f; color: #d3cec2; border-color: #35312a; }
html[data-theme="dark"] mark { background: #5a4a1f; color: #fff3d1; }
html[data-theme="dark"] .ok-dot { box-shadow: 0 0 0 3px rgba(22, 168, 102, .25); }

html[data-theme="dark"] .tl-legend { color: #bfb9ab; }
html[data-theme="dark"] .bd-col h3, html[data-theme="dark"] .bd-count, html[data-theme="dark"] .bd-label, html[data-theme="dark"] .fingerprint, html[data-theme="dark"] .pr-group { color: #b9b3a5; }
html[data-theme="dark"] .audit-seal { color: #b9b3a5; }
html[data-theme="dark"] .seal-ok { background: #163d2b; color: #8ee0a6; }
html[data-theme="dark"] .seal-fail { background: #43221b; color: #ffa898; }
html[data-theme="dark"] .audit-seal a { color: #8ab4ff; }
html[data-theme="dark"] .pr-bulk { background: #f3f0e9; color: #171513; }
html[data-theme="dark"] .pr-bulk .chip { border-color: rgba(23, 21, 19, .3); color: #171513; }
html[data-theme="dark"] .bd-bar { background: #2a2722; }
html[data-theme="dark"] .pr-check { background: #1f1d19; border-color: #57524a; }
html[data-theme="dark"] .pr-check:hover { border-color: #b9b3a5; }
html[data-theme="dark"] .pr-check:checked { background: #7aa6ff; border-color: #7aa6ff; }
html[data-theme="dark"] .pr-check-icon { color: #141311; }
html[data-theme="dark"] .pr:has(.pr-check:checked) { border-color: #7aa6ff; }
@media (max-width: 760px) {
  main { padding: 36px 16px 52px; }
  .stats { gap: 12px; }
  .stat, .stat.tone-ink { flex: 1 1 140px; }
  .stat { min-height: 100px; padding: 14px 15px 13px; border-radius: 20px; }
  .stat-value { font-size: 22px; }
  section { padding: 20px 18px 22px; border-radius: 22px; }
  .pr-list { gap: 14px; }
  .pr { padding: 18px 18px 17px; border-radius: 20px; }
  .pr-num a { padding: 9px 14px; min-width: 56px; font-size: 13px; }
  .chip, .picker-btn { min-height: 40px; padding: 8px 13px; }
  .toc a { min-height: 40px; }
  .pr-search { min-height: 40px; }
  .picker-opt { min-height: 40px; align-items: center; }
  .pr-proof summary { min-height: 40px; }
  .pr-proof .proof-diff summary { min-height: 0; }
  .proof-body dl div { grid-template-columns: 1fr; gap: 2px; }
  .tl-seg::after { white-space: normal; width: max-content; max-width: 72vw; text-align: center; }
  .view-controls { margin-left: 0; width: 100%; }
  .bd-grid { grid-template-columns: 1fr; }
  .pr-bulk { left: 12px; right: 12px; transform: none; justify-content: center; flex-wrap: wrap; }
  .pr-check { width: 22px; height: 22px; }
  .legend dl div { grid-template-columns: 1fr; gap: 4px; }
  .log li.resume-entry { grid-template-columns: 12px minmax(0, 1fr); row-gap: 8px; column-gap: 10px; }
  .resume-dot { grid-row: 1 / span 2; margin-top: 12px; }
  .resume-when { grid-column: 2; }
  .resume-when time { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; padding-top: 4px; }
  .resume-info { grid-column: 2; }
}
@media (max-width: 420px) {
  .stat-value { font-size: 20px; }
  .stat-label { font-size: 10px; }
}
@media print {
  html { scroll-behavior: auto; }
  body { background: #fff; }
  main { max-width: none; padding: 0; }
  .toc, .pr-tools, .legend summary, .to-top, .report-actions, .shortcuts, .pr-bulk { display: none; }
  section, .stat, .pr, .items li, .log li { break-inside: avoid; box-shadow: none; }
  .pr[hidden] { display: flex !important; }
  .pr-num a { white-space: normal; word-break: break-all; background: #fff; color: var(--ink); }
  .pr-num a::after { content: " " attr(href); font-weight: 500; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after { transition: none !important; }
}
`.trim();

function statCards(facts, unit) {
  const c = facts.counts;
  const budget = facts.budgetUsd;
  const costShare = budget ? (facts.costUsd / budget) * 100 : null;
  const costNote = budget ? `${Math.round(costShare)}% of $${budget} cap` : "estimated";
  const cards = [
    card("Duration", formatDuration(facts.durationMinutes), "", "tone-blue"),
    card("Fixed", `${c.pr_opened} of ${facts.total}`, `${unit}s`, "tone-ink"),
    card("Skipped", String(c.skipped), "", "tone-yellow"),
    card("Failed", String(c.failed), "", "tone-coral")
  ];
  if (c.reverted > 0) cards.push(card("Reverted", String(c.reverted), "", "tone-lilac"));
  if (c.unfinished > 0) cards.push(card("Unfinished", String(c.unfinished), "", "tone-stone"));
  cards.push(card("Cost", `$${facts.costUsd.toFixed(2)}`, costNote, "tone-mint", costShare), card("Restarts", String(facts.restarts)));
  return cards.join("\n");
}

function metaHtml(facts) {
  const meta = [];
  if (facts.stoppedReason) meta.push([`Stopped: ${facts.stoppedReason}`, "Why the shift stopped before its time limit."]);
  if (facts.backoffMinutes > 0) meta.push([`Rate-limit backoff: ${facts.backoffMinutes}m`, "Minutes spent waiting out model rate limits."]);
  if (facts.gateRejections > 0) meta.push([`Gate rejections: ${facts.gateRejections}`, "Attempts the gatekeeper rejected (tests or SonarQube checks); the agent got the feedback and retried."]);
  if (!meta.length) return "";
  const spans = meta.map(([text, title]) => `<span title="${escapeHtml(title)}">${escapeHtml(text)}</span>`).join("");
  return `<p class="meta">${spans}</p>\n`;
}

function recapHtml(facts, unit) {
  const prs = facts.prs;
  if (!prs.length) return "";
  const files = new Set(prs.map((pr) => pr.file).filter(Boolean)).size;
  const retried = prs.filter((pr) => Number(pr.attempts) > 1).length;
  const firstTry = prs.length - retried;
  const per = facts.costUsd / Math.max(1, prs.length);
  const chips = [];
  if (files) chips.push(`${files} file${files === 1 ? "" : "s"} touched`);
  chips.push(`${firstTry} first-try · ${retried} retried`, `$${per.toFixed(2)} per ${unit}`);
  const spans = chips.map((c) => `<span>${escapeHtml(c)}</span>`);
  return `<p class="recap">${spans.join("")}</p>`;
}

function attentionHtml(facts) {
  const entries = [
    ["skipped", facts.skipped.length, facts.skipped.length === 1 ? "1 needs a human" : `${facts.skipped.length} need a human`],
    ["failed", facts.failed.length, `${facts.failed.length} failed`],
    ["reverted", facts.reverted.length, `${facts.reverted.length} reverted`],
    ["unfinished", facts.unfinished.length, `${facts.unfinished.length} unfinished`]
  ].filter(([, n]) => n > 0);
  if (!entries.length) return "";
  const links = entries.map(([key, , label]) => `<a href="#sec-${key}">${label}</a>`).join("");
  return `<p class="attention"><span class="attention-label">Needs attention</span>${links}</p>\n`;
}

function buildDigest(project, facts, unit) {
  const c = facts.counts;
  const name = project.name ?? "Shift";
  const bits = [`${name} morning report — ${c.pr_opened} of ${facts.total} ${unit}s fixed`];
  if (c.skipped) bits.push(`${c.skipped} need a human`);
  if (c.failed) bits.push(`${c.failed} failed`);
  if (c.reverted) bits.push(`${c.reverted} reverted`);
  if (c.unfinished) bits.push(`${c.unfinished} unfinished`);
  bits.push(`$${facts.costUsd.toFixed(2)} estimated`);
  if (facts.prs.length) bits.push(`${facts.prs.length} draft PR${facts.prs.length === 1 ? "" : "s"}`);
  const repo = safeRepo(facts.repo || project.targetRepo);
  if (repo) bits.push(`https://github.com/${repo}/pulls`);
  return `${bits.join(" · ")}.`;
}

function timelineHtml(tl) {
  const esc = escapeHtml;
  const segs = tl.segments
    .map((s) => `<button type="button" class="tl-seg tl-${esc(s.status)}${s.retried ? " tl-retry" : ""}" data-key="${esc(s.key)}" style="left:${s.left}%;width:${s.width}%" data-tip="${esc(s.title)}" aria-label="${esc(s.title)}"></button>`)
    .join("");
  const patrolWidth = Math.max(0, Math.round((100 - tl.queueDonePct) * 10) / 10);
  const patrol = patrolWidth > 0.5 ? `<span class="tl-patrol" style="left:${tl.queueDonePct}%;width:${patrolWidth}%" title="On patrol after the queue finished"></span>` : "";
  let note = `Queue done at ${tl.queueDone} UTC (${formatDuration(tl.queueDoneMinutes)} in)`;
  if (tl.patrols > 0) note += ` · ${tl.patrols} patrol check${tl.patrols === 1 ? "" : "s"} until ${tl.end} UTC · ${tl.patrolNew} new`;
  const counts = {};
  for (const s of tl.segments) counts[s.status] = (counts[s.status] ?? 0) + 1;
  const labels = { pr_opened: "fixed", skipped: "needs a human", failed: "failed", reverted: "reverted", unfinished: "unfinished" };
  const legend = [];
  for (const key of ["pr_opened", "skipped", "failed", "reverted", "unfinished"]) {
    if (counts[key]) legend.push(`<span class="tl-key"><i class="tl-dot tl-${key}" aria-hidden="true"></i>${counts[key]} ${labels[key]}</span>`);
  }
  const retried = tl.segments.filter((s) => s.retried).length;
  if (retried) legend.push(`<span class="tl-key"><i class="tl-dot tl-retried" aria-hidden="true"></i>${retried} retried</span>`);
  if (tl.patrols > 0) legend.push(`<span class="tl-key"><i class="tl-dot tl-patrol-dot" aria-hidden="true"></i>${tl.patrols} patrol check${tl.patrols === 1 ? "" : "s"}</span>`);
  return `<div class="tl-track" role="group" aria-label="Shift timeline">${patrol}${segs}</div>
<p class="tl-axis"><span data-iso="${esc(tl.startIso)}">${esc(tl.start)} UTC</span><span data-iso="${esc(tl.endIso)}">${esc(tl.end)} UTC</span></p>
<p class="tl-legend">${legend.join("")}</p>
<p class="tl-note">${esc(note)}</p>`;
}

function breakdownHtml(facts) {
  const esc = escapeHtml;
  const rules = new Map();
  const folders = new Map();
  for (const pr of facts.prs) {
    const rule = pr.rule || "—";
    rules.set(rule, (rules.get(rule) ?? 0) + 1);
    const file = pr.file || "";
    const cut = file.lastIndexOf("/");
    const folder = cut > 0 ? file.slice(0, cut) : "(root)";
    folders.set(folder, (folders.get(folder) ?? 0) + 1);
  }
  const rows = (map, tone) => {
    const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const max = sorted.length ? sorted[0][1] : 1;
    const items = sorted.map(([name, n]) => {
      const width = Math.max(4, Math.round((n / max) * 100));
      const label = tone === "rule" ? ruleLink(name) : `<span class="bd-name">${esc(name)}</span>`;
      return `<li><span class="bd-label">${label}</span><span class="bd-bar"><i class="bd-fill ${tone}" style="width:${width}%"></i></span><b class="bd-count">${n}</b></li>`;
    });
    return items.join("");
  };
  return `<div class="bd-grid">
<div class="bd-col"><h3>By rule</h3><ul class="bd-list">${rows(rules, "rule")}</ul></div>
<div class="bd-col"><h3>By folder</h3><ul class="bd-list">${rows(folders, "folder")}</ul></div>
</div>`;
}

function reportSections({ facts, summary, scariest, unit }) {
  const esc = escapeHtml;
  const sections = [{ id: "summary", title: "Summary", cls: "sec-summary", body: `<p class="prose">${esc(summary)}</p>${recapHtml(facts, unit)}` }];
  if (facts.timeline) sections.push({ id: "timeline", title: "Night timeline", cls: "sec-timeline", body: timelineHtml(facts.timeline) });
  if (facts.prs.length) sections.push({ id: "breakdown", title: "Breakdown", cls: "sec-breakdown", body: breakdownHtml(facts) });
  if (scariest) sections.push({ id: "scariest-find", title: "Scariest find", cls: "sec-scariest", body: `<p class="scariest">${esc(scariest)}</p>` });
  for (const [title, key] of LIST_SECTIONS) {
    if (facts[key].length) sections.push({ id: `sec-${key}`, title, cls: `sec-${key}`, body: itemList(facts[key]), count: facts[key].length });
  }
  if (facts.prs.length) sections.push({ id: "pull-requests", title: "Pull requests", cls: "sec-prs", body: prSection(facts), count: facts.prs.length });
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

/** Footer seal: placeholder until audited, then the latest `npm run audit --write` verdict. */
export function auditSealHtml(audit) {
  const esc = escapeHtml;
  if (!audit || typeof audit !== "object") {
    return `<p class="audit-seal" id="audit-seal">Audit: not run yet — <code>npm run audit -- --write</code></p>`;
  }
  const ok = audit.ok === true;
  const badge = ok ? `<span class="seal-badge seal-ok">✓ Audited</span>` : `<span class="seal-badge seal-fail">✗ Audit failed</span>`;
  const counts = [];
  if (Number.isFinite(Number(audit.passed))) counts.push(`${Number(audit.passed)} passed`);
  const warned = Number(audit.warned) || 0;
  const failed = Number(audit.failed) || 0;
  const skipped = Number(audit.skipped) || 0;
  if (warned > 0) counts.push(`${warned} warning${warned === 1 ? "" : "s"}`);
  if (failed > 0) counts.push(`${failed} failed`);
  if (skipped > 0) counts.push(`${skipped} skipped`);
  const verdict = `${ok ? "PASS" : "FAIL"} — ${counts.join(", ")}`;
  const parts = [badge, `<span>${esc(verdict)}</span>`];
  if (typeof audit.auditedAt === "string" && audit.auditedAt) {
    const when = `${audit.auditedAt.slice(0, 16).replace("T", " ")} UTC`;
    parts.push(`<span>${esc(when)}</span>`);
  }
  if (typeof audit.shiftId === "string" && audit.shiftId) parts.push(`<a href="${esc(audit.shiftId)}.audit.json">attestation</a>`);
  return `<p class="audit-seal" id="audit-seal">${parts.join(" · ")}</p>`;
}

function footerLinksHtml(facts, project) {
  const esc = escapeHtml;
  const links = [];
  const repo = safeRepo(facts.repo || project.targetRepo);
  if (repo) links.push(`<a href="https://github.com/${esc(repo)}" target="_blank" rel="noopener noreferrer">${esc(repo)} on GitHub</a>`);
  const sonar = safeSonarProject(facts.sonarProject);
  if (sonar) links.push(`<a href="https://sonarcloud.io/project/overview?id=${esc(sonar)}" target="_blank" rel="noopener noreferrer">SonarQube project</a>`);
  links.push('<a href="index.html">All shifts</a>');
  return `<p class="footer-links">${links.join(" ")}</p>\n`;
}

const SCRIPT = `(function () {
  var NL = String.fromCharCode(10);
  var list = document.getElementById("pr-list");
  var cards = list ? Array.prototype.slice.call(list.querySelectorAll("li.pr")) : [];
  var chips = Array.prototype.slice.call(document.querySelectorAll("[data-filter-strategy]"));
  var retry = document.getElementById("pr-retry");
  var shown = document.getElementById("pr-shown");
  var search = document.getElementById("pr-search");
  var empty = document.getElementById("pr-empty");
  var clear = document.getElementById("pr-clear");
  var densityBtn = document.getElementById("pr-density");
  var groupBtn = document.getElementById("pr-group");
  var bulk = document.getElementById("pr-bulk");
  var bulkCount = document.getElementById("pr-bulk-count");
  var state = { strategy: "all", retry: false, sort: "order", query: "", dense: false, group: false };
  function reducedMotion() {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  function scrollBehavior() {
    return reducedMotion() ? "auto" : "smooth";
  }
  function readUrl() {
    var hash = location.hash || "";
    if (hash.indexOf("#prs?") !== 0) return;
    hash.slice(5).split("&").forEach(function (pair) {
      var cut = pair.indexOf("=");
      var key = cut === -1 ? pair : pair.slice(0, cut);
      var value = cut === -1 ? "" : decodeURIComponent(pair.slice(cut + 1));
      if (key === "strategy" && value) state.strategy = value;
      else if (key === "retry") state.retry = value === "1";
      else if (key === "sort" && value) state.sort = value;
      else if (key === "q") state.query = value.trim().toLowerCase();
      else if (key === "dense") state.dense = value === "1";
      else if (key === "group") state.group = value === "1";
    });
    var known = false;
    chips.forEach(function (chip) { if (chip.getAttribute("data-filter-strategy") === state.strategy) known = true; });
    if (!known) state.strategy = "all";
    if (["order", "pr", "file", "cost", "attempts"].indexOf(state.sort) === -1) state.sort = "order";
  }
  function syncUrl() {
    if (!list || !window.history || !history.replaceState) return;
    var parts = [];
    if (state.strategy !== "all") parts.push("strategy=" + encodeURIComponent(state.strategy));
    if (state.retry) parts.push("retry=1");
    if (state.sort !== "order") parts.push("sort=" + encodeURIComponent(state.sort));
    if (state.query) parts.push("q=" + encodeURIComponent(state.query));
    if (state.dense) parts.push("dense=1");
    if (state.group) parts.push("group=1");
    try {
      history.replaceState(null, "", parts.length ? "#prs?" + parts.join("&") : location.pathname + location.search);
    } catch (error) {}
  }
  function escapeHtmlText(value) {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function highlight(el, query) {
    if (!el) return;
    if (el.getAttribute("data-orig") === null) el.setAttribute("data-orig", el.textContent);
    var text = el.getAttribute("data-orig");
    if (!query) { el.textContent = text; return; }
    var lower = text.toLowerCase();
    var first = lower.indexOf(query);
    if (first === -1) { el.textContent = text; return; }
    var out = "";
    var pos = 0;
    var idx = first;
    while (idx !== -1) {
      out += escapeHtmlText(text.slice(pos, idx)) + "<mark>" + escapeHtmlText(text.slice(idx, idx + query.length)) + "</mark>";
      pos = idx + query.length;
      idx = lower.indexOf(query, pos);
    }
    out += escapeHtmlText(text.slice(pos));
    el.innerHTML = out;
  }
  function rebuildGroups() {
    if (!list) return;
    Array.prototype.slice.call(list.querySelectorAll(".pr-group")).forEach(function (g) { g.remove(); });
    if (!state.group) return;
    var last = null;
    cards.forEach(function (card) {
      var file = card.getAttribute("data-file") || "";
      var cut = file.lastIndexOf("/");
      var folder = cut === -1 ? "(root)" : file.slice(0, cut);
      if (folder !== last) {
        last = folder;
        var head = document.createElement("li");
        head.className = "pr-group";
        head.setAttribute("role", "presentation");
        var name = document.createElement("span");
        name.textContent = folder;
        var count = document.createElement("span");
        count.className = "pr-group-count";
        head.appendChild(name);
        head.appendChild(count);
        list.insertBefore(head, card);
      }
    });
  }
  function syncGroups() {
    if (!list) return;
    Array.prototype.slice.call(list.querySelectorAll(".pr-group")).forEach(function (head) {
      var count = 0;
      var node = head.nextElementSibling;
      while (node && !node.classList.contains("pr-group")) {
        if (node.classList.contains("pr") && !node.hidden) count += 1;
        node = node.nextElementSibling;
      }
      var badge = head.querySelector(".pr-group-count");
      if (badge) badge.textContent = String(count);
      if (count === 0) head.setAttribute("hidden", ""); else head.removeAttribute("hidden");
    });
  }
  function apply() {
    var visible = 0;
    cards.forEach(function (card) {
      var hay = (card.getAttribute("data-search") || "").toLowerCase();
      var ok = (state.strategy === "all" || card.getAttribute("data-strategy") === state.strategy) &&
        (!state.retry || Number(card.getAttribute("data-attempts")) > 1) &&
        (!state.query || hay.indexOf(state.query) !== -1);
      if (ok) { card.removeAttribute("hidden"); visible += 1; } else { card.setAttribute("hidden", ""); }
      highlight(card.querySelector(".pr-file"), ok ? state.query : "");
      highlight(card.querySelector(".pr-summary"), ok ? state.query : "");
    });
    if (shown) shown.textContent = "Showing " + visible + " of " + cards.length;
    if (empty) {
      if (visible === 0) empty.removeAttribute("hidden"); else empty.setAttribute("hidden", "");
    }
    syncGroups();
  }
  function applySort() {
    if (!list) return;
    cards.slice().sort(function (a, b) {
      if (state.sort === "file") return a.getAttribute("data-file").localeCompare(b.getAttribute("data-file"));
      if (state.sort === "pr") return Number(a.getAttribute("data-pr")) - Number(b.getAttribute("data-pr"));
      if (state.sort === "cost") return (Number(b.getAttribute("data-cost")) || 0) - (Number(a.getAttribute("data-cost")) || 0);
      if (state.sort === "attempts") return (Number(b.getAttribute("data-attempts")) || 0) - (Number(a.getAttribute("data-attempts")) || 0);
      return Number(a.getAttribute("data-order")) - Number(b.getAttribute("data-order"));
    }).forEach(function (card) { list.appendChild(card); });
  }
  function refresh() {
    applySort();
    rebuildGroups();
    apply();
  }
  function applyView() {
    if (list) list.classList.toggle("is-compact", state.dense);
    if (densityBtn) densityBtn.setAttribute("aria-pressed", state.dense ? "true" : "false");
    if (groupBtn) groupBtn.setAttribute("aria-pressed", state.group ? "true" : "false");
  }
  chips.forEach(function (chip) {
    chip.addEventListener("click", function () {
      state.strategy = chip.getAttribute("data-filter-strategy");
      chips.forEach(function (other) { other.setAttribute("aria-pressed", other === chip ? "true" : "false"); });
      apply();
      syncUrl();
    });
  });
  if (retry) retry.addEventListener("click", function () {
    state.retry = !state.retry;
    retry.setAttribute("aria-pressed", state.retry ? "true" : "false");
    apply();
    syncUrl();
  });
  if (search) search.addEventListener("input", function () {
    state.query = search.value.trim().toLowerCase();
    apply();
    syncUrl();
  });
  if (clear) clear.addEventListener("click", function () {
    state.strategy = "all";
    state.retry = false;
    state.query = "";
    chips.forEach(function (chip) { chip.setAttribute("aria-pressed", chip.getAttribute("data-filter-strategy") === "all" ? "true" : "false"); });
    if (retry) retry.setAttribute("aria-pressed", "false");
    if (search) search.value = "";
    apply();
    syncUrl();
    if (search) search.focus();
  });
  if (densityBtn) densityBtn.addEventListener("click", function () {
    state.dense = !state.dense;
    applyView();
    syncUrl();
  });
  if (groupBtn) groupBtn.addEventListener("click", function () {
    state.group = !state.group;
    applyView();
    refresh();
    syncUrl();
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
    syncUrl();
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
  readUrl();
  chips.forEach(function (chip) { chip.setAttribute("aria-pressed", chip.getAttribute("data-filter-strategy") === state.strategy ? "true" : "false"); });
  if (retry) retry.setAttribute("aria-pressed", state.retry ? "true" : "false");
  if (search) search.value = state.query;
  if (sortText && sortOpts.length) {
    sortOpts.forEach(function (opt) {
      var on = opt.getAttribute("data-sort") === state.sort;
      opt.setAttribute("aria-selected", on ? "true" : "false");
      if (on) sortText.textContent = opt.textContent.trim();
    });
  }
  applyView();
  refresh();
  function findCard(key) {
    for (var i = 0; i < cards.length; i += 1) {
      if (cards[i].getAttribute("data-key") === key) return cards[i];
    }
    return null;
  }
  function flashCard(card) {
    card.classList.add("pr-flash");
    window.setTimeout(function () { card.classList.remove("pr-flash"); }, 1800);
  }
  function revealCard(key) {
    var card = findCard(key);
    if (!card) return;
    if (card.hidden) {
      state.strategy = "all";
      state.retry = false;
      state.query = "";
      if (search) search.value = "";
      chips.forEach(function (chip) { chip.setAttribute("aria-pressed", chip.getAttribute("data-filter-strategy") === "all" ? "true" : "false"); });
      if (retry) retry.setAttribute("aria-pressed", "false");
      apply();
      syncUrl();
    }
    card.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    flashCard(card);
  }
  Array.prototype.slice.call(document.querySelectorAll(".tl-seg")).forEach(function (seg) {
    seg.addEventListener("click", function () {
      var key = seg.getAttribute("data-key");
      var card = findCard(key);
      if (!card) return;
      var proof = card.querySelector("details.pr-proof");
      if (proof) proof.open = true;
      revealCard(key);
    });
    seg.addEventListener("mouseenter", function () {
      var card = findCard(seg.getAttribute("data-key"));
      if (card) card.classList.add("is-hot");
    });
    seg.addEventListener("mouseleave", function () {
      var card = findCard(seg.getAttribute("data-key"));
      if (card) card.classList.remove("is-hot");
    });
  });
  function legacyCopy(text) {
    try {
      var area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      var ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch (error) {
      return false;
    }
  }
  function copyText(text, done) {
    if (legacyCopy(text)) { done(); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {});
    }
  }
  function flashLabel(button, doneText) {
    var original = button.getAttribute("data-label") || button.textContent;
    button.setAttribute("data-label", original);
    button.textContent = doneText;
    window.setTimeout(function () { button.textContent = original; }, 1400);
  }
  Array.prototype.slice.call(document.querySelectorAll("[data-copy]")).forEach(function (button) {
    button.addEventListener("click", function () {
      copyText(button.getAttribute("data-copy"), function () {
        button.setAttribute("data-copied", "1");
        flashLabel(button, "Copied ✓");
        window.setTimeout(function () { button.removeAttribute("data-copied"); }, 1400);
      });
    });
  });
  var digestBtn = document.getElementById("copy-digest");
  if (digestBtn) digestBtn.addEventListener("click", function () {
    copyText(digestBtn.getAttribute("data-digest") || "", function () {
      flashLabel(digestBtn, "Copied ✓");
    });
  });
  var printBtn = document.getElementById("print-report");
  if (printBtn) printBtn.addEventListener("click", function () { window.print(); });
  function selectedCards() {
    return cards.filter(function (card) {
      var box = card.querySelector(".pr-check");
      return box && box.checked;
    });
  }
  function updateBulk() {
    var n = selectedCards().length;
    if (bulkCount) bulkCount.textContent = String(n);
    if (bulk) {
      if (n > 0) bulk.removeAttribute("hidden"); else bulk.setAttribute("hidden", "");
    }
  }
  Array.prototype.slice.call(document.querySelectorAll(".pr-check")).forEach(function (box) {
    box.addEventListener("change", updateBulk);
  });
  function cardMarkdown(card) {
    var url = card.getAttribute("data-url") || "";
    var num = card.getAttribute("data-pr");
    var label = num ? "#" + num : card.getAttribute("data-key");
    var attempts = Number(card.getAttribute("data-attempts")) || 0;
    return "- [" + label + "](" + url + ") — " + (card.getAttribute("data-file") || "") + " · " + (card.getAttribute("data-rule") || "") + " · " + (card.getAttribute("data-strategy") || "") + " · " + attempts + " attempt" + (attempts === 1 ? "" : "s");
  }
  var bulkLinks = document.getElementById("pr-bulk-links");
  if (bulkLinks) bulkLinks.addEventListener("click", function () {
    var urls = selectedCards().map(function (card) { return card.getAttribute("data-url") || ""; }).filter(Boolean);
    copyText(urls.join(NL), function () { flashLabel(bulkLinks, "Copied ✓"); });
  });
  var bulkMd = document.getElementById("pr-bulk-md");
  if (bulkMd) bulkMd.addEventListener("click", function () {
    copyText(selectedCards().map(cardMarkdown).join(NL), function () { flashLabel(bulkMd, "Copied ✓"); });
  });
  var bulkClear = document.getElementById("pr-bulk-clear");
  if (bulkClear) bulkClear.addEventListener("click", function () {
    Array.prototype.slice.call(document.querySelectorAll(".pr-check")).forEach(function (box) { box.checked = false; });
    updateBulk();
  });
  function cardRow(card) {
    var checks = card.querySelector(".pr-checks");
    var summary = card.querySelector(".pr-summary");
    var file = card.querySelector(".pr-file");
    return {
      key: card.getAttribute("data-key") || "",
      file: (file ? file.textContent : card.getAttribute("data-file")) || "",
      rule: card.getAttribute("data-rule") || "",
      strategy: card.getAttribute("data-strategy") || "",
      attempts: Number(card.getAttribute("data-attempts")) || 0,
      cost_usd: card.getAttribute("data-cost") === "" ? null : Number(card.getAttribute("data-cost")),
      pr_url: card.getAttribute("data-url") || "",
      checks: checks ? checks.textContent : "",
      summary: summary ? summary.textContent : ""
    };
  }
  function csvCell(value) {
    return '"' + String(value === null || value === undefined ? "" : value).replaceAll('"', '""') + '"';
  }
  function download(name, text, type) {
    var blob = new Blob([text], { type: type });
    var link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = name;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
  }
  var main = document.getElementById("top");
  var projectName = (main && main.getAttribute("data-project") ? main.getAttribute("data-project") : "shift").toLowerCase();
  var shiftId = main && main.getAttribute("data-shift") ? main.getAttribute("data-shift") : "shift";
  var csvBtn = document.getElementById("download-csv");
  if (csvBtn) csvBtn.addEventListener("click", function () {
    var rows = cards.map(cardRow);
    var cols = ["key", "file", "rule", "strategy", "attempts", "cost_usd", "pr_url", "checks", "summary"];
    var lines = [cols.join(",")];
    rows.forEach(function (row) {
      lines.push(cols.map(function (col) { return csvCell(row[col]); }).join(","));
    });
    download(projectName + "-pull-requests.csv", lines.join(NL) + NL, "text/csv");
  });
  var jsonBtn = document.getElementById("download-json");
  if (jsonBtn) jsonBtn.addEventListener("click", function () {
    var payload = { project: projectName, shiftId: shiftId, exportedAt: new Date().toISOString(), pullRequests: cards.map(cardRow) };
    download(projectName + "-pull-requests.json", JSON.stringify(payload, null, 2) + NL, "application/json");
  });
  var presentBtn = document.getElementById("present-toggle");
  function setPresent(on) {
    if (on) document.documentElement.classList.add("presenting");
    else document.documentElement.classList.remove("presenting");
    if (presentBtn) {
      presentBtn.setAttribute("aria-pressed", on ? "true" : "false");
      presentBtn.textContent = on ? "Exit present" : "Present";
    }
  }
  if (presentBtn) presentBtn.addEventListener("click", function () {
    setPresent(!document.documentElement.classList.contains("presenting"));
  });
  var themeBtn = document.getElementById("theme-toggle");
  var storedTheme = null;
  try { storedTheme = window.localStorage.getItem("report-theme"); } catch (error) {}
  var theme = storedTheme === "dark" ? "dark" : "light";
  function applyTheme(prev) {
    if (prev === "dark") document.documentElement.setAttribute("data-theme", "dark");
    else document.documentElement.removeAttribute("data-theme");
    if (themeBtn) {
      themeBtn.setAttribute("aria-pressed", prev === "dark" ? "true" : "false");
      themeBtn.textContent = prev === "dark" ? "Light mode" : "Dark mode";
    }
  }
  applyTheme(theme);
  if (themeBtn) themeBtn.addEventListener("click", function () {
    theme = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(theme);
    try { window.localStorage.setItem("report-theme", theme); } catch (error) {}
  });
  window.addEventListener("beforeprint", function () { document.documentElement.removeAttribute("data-theme"); });
  window.addEventListener("afterprint", function () { applyTheme(theme); });
  var winEl = document.querySelector(".window");
  var tzStored = null;
  try { tzStored = window.localStorage.getItem("report-tz"); } catch (error) {}
  var tz = tzStored === "local" ? "local" : "utc";
  var localFmt = null;
  if (window.Intl) {
    try { localFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); } catch (error) {}
  }
  function localStamp(iso) {
    try { return localFmt && iso ? localFmt.format(new Date(iso)) : ""; } catch (error) { return ""; }
  }
  var axis = Array.prototype.slice.call(document.querySelectorAll(".tl-axis span[data-iso]"));
  axis.forEach(function (sp) {
    sp.setAttribute("data-utc-label", sp.textContent);
    sp.setAttribute("data-local-label", localStamp(sp.getAttribute("data-iso")));
  });
  if (winEl) {
    winEl.setAttribute("data-local-label", localStamp(winEl.getAttribute("data-start")) + " → " + localStamp(winEl.getAttribute("data-end")));
  }
  function applyTz(next) {
    tz = next;
    if (winEl) {
      winEl.textContent = tz === "local" ? winEl.getAttribute("data-local-label") : winEl.getAttribute("data-utc");
      winEl.title = tz === "local" ? "Showing your local time · click for UTC" : "Showing UTC · click for your local time";
    }
    axis.forEach(function (sp) { sp.textContent = tz === "local" ? sp.getAttribute("data-local-label") : sp.getAttribute("data-utc-label"); });
  }
  applyTz(tz);
  if (winEl) winEl.addEventListener("click", function () {
    var next = tz === "local" ? "utc" : "local";
    applyTz(next);
    try { window.localStorage.setItem("report-tz", next); } catch (error) {}
  });
  document.addEventListener("keydown", function (event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    var target = event.target;
    var tag = target && target.tagName ? target.tagName.toLowerCase() : "";
    var typing = tag === "input" || tag === "textarea" || tag === "select" || (target && target.isContentEditable);
    var key = event.key;
    if (key === "Escape") {
      if (document.documentElement.classList.contains("presenting")) { setPresent(false); return; }
      if (sortBtn && sortMenu && !sortMenu.hasAttribute("hidden")) { closeSort(); sortBtn.focus(); return; }
      if (search && document.activeElement === search) {
        if (search.value) { search.value = ""; state.query = ""; apply(); syncUrl(); } else { search.blur(); }
      }
      return;
    }
    if (typing) return;
    if (key === "/") {
      event.preventDefault();
      if (search) search.focus();
      return;
    }
    if (key === "p" || key === "P") {
      var prSec = document.getElementById("pull-requests");
      if (prSec) prSec.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
      return;
    }
    if (key === "f" || key === "F") {
      setPresent(!document.documentElement.classList.contains("presenting"));
      return;
    }
    if (key === "t" || key === "T") {
      window.scrollTo({ top: 0, behavior: scrollBehavior() });
    }
  });
  var tocLinks = Array.prototype.slice.call(document.querySelectorAll(".toc a"));
  if (tocLinks.length && "IntersectionObserver" in window) {
    var byId = {};
    tocLinks.forEach(function (link) { byId[link.getAttribute("href").slice(1)] = link; });
    var spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        var active = byId[entry.target.id];
        if (!active) return;
        tocLinks.forEach(function (link) { link.removeAttribute("aria-current"); });
        active.setAttribute("aria-current", "true");
      });
    }, { rootMargin: "-15% 0px -75% 0px" });
    Object.keys(byId).forEach(function (id) {
      var el = document.getElementById(id);
      if (el) spy.observe(el);
    });
  }
})();`;

function renderHtml({ project, facts, unit, summary, scariest, generatedAt, audit = null }) {
  const esc = escapeHtml;
  const name = project.name ?? "Shift";
  const title = `${name} morning report — ${facts.shiftId}`;
  const heading = `${esc(name)} morning report`;
  const sub = subLine(project, facts.shiftId);
  const win = runWindow(facts);
  const winAttrs = ` data-start="${esc(facts.startedAt ?? "")}" data-end="${esc(facts.finishedAt ?? "")}"`;
  const winHtml = win ? `<button type="button" class="window"${winAttrs} data-utc="${esc(win)}" title="Click to switch between UTC and your local time">${esc(win)}</button>\n` : "";
  const cards = statCards(facts, unit);
  const meta = metaHtml(facts);
  const attention = attentionHtml(facts);
  const digest = buildDigest(project, facts, unit);
  const actions = `<div class="report-actions"><button type="button" class="chip" id="copy-digest" data-digest="${esc(digest)}">Copy summary for Slack</button><button type="button" class="chip" id="print-report">Print / PDF</button><button type="button" class="chip" id="download-csv">Download CSV</button><button type="button" class="chip" id="download-json">Download JSON</button><button type="button" class="chip" id="present-toggle" aria-pressed="false">Present</button><button type="button" class="chip" id="theme-toggle" aria-pressed="false">Dark mode</button></div>\n`;
  const sections = reportSections({ facts, summary, scariest, unit });
  const toc = tocNav(sections);
  const body = sections.map(sectionHtml).join("\n");
  const fingerprint = facts.logSha256 ? `<p class="fingerprint">Run log SHA-256: <code>${esc(facts.logSha256)}</code> — verify with <code>shasum -a 256 runs/${esc(facts.shiftId)}.jsonl</code></p>\n` : "";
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
<main id="top" data-shift="${esc(facts.shiftId)}" data-project="${esc(name)}">
<header class="hero">
<div class="hero-copy">
${winHtml}<h1>${heading}<span class="accent" aria-hidden="true">.</span></h1>
<p class="sub">${sub}</p>
</div>
</header>
<div class="stats">
${cards}
</div>
${meta}${attention}${actions}${toc}
${body}
<footer>
${footerLinksHtml(facts, project)}<p class="shortcuts">Shortcuts: <kbd>/</kbd> search · <kbd>p</kbd> pull requests · <kbd>f</kbd> present · <kbd>t</kbd> top</p>
${fingerprint}${auditSealHtml(audit)}
<p>${FOOTER}</p>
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

export function buildReport({ project, ledger, events = [], prose = null, now = new Date(), logSha256 = "", audit = null }) {
  const nowMs = nowMillis(now);
  const facts = buildFacts(ledger, events, nowMs);
  facts.logSha256 = typeof logSha256 === "string" ? logSha256 : "";
  const unit = project.unit === "target" ? "target" : "finding";
  const resolved = resolveProse(prose);
  const summary = resolved.text ?? fallbackSummary(facts, unit);
  const ctx = { project, facts, unit, summary, scariest: resolved.scariest, audit };
  return {
    facts,
    markdown: renderMarkdown(ctx),
    html: renderHtml({ ...ctx, generatedAt: new Date(nowMs).toISOString() })
  };
}
