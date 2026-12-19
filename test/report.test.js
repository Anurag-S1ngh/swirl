import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReport, escapeHtml, formatDuration } from "../src/report.js";

const FOOTER = "All numbers from the shift ledger; only the summary prose is model-written.";

const project = {
  name: "Swirl",
  tagline: "Fixes swallowed errors while you sleep.",
  targetRepo: "acme/uptime-kuma",
  unit: "finding"
};

const queue = [
  { key: "f1", file: "server/auth/login.js", line: 10, rule: "javascript:S2486", score: 70, message: "Handle this exception." },
  { key: "f2", file: "server/model/monitor.js", line: 20, rule: "javascript:S2486", score: 85, message: "Handle this exception." },
  { key: "f3", file: "server/database.js", line: 30, rule: "javascript:S4822", score: 60, message: "Promise returned but not handled." },
  { key: "f4", file: "server/lib/logging.js", line: 40, rule: "javascript:S108", score: 10, message: "Add empty block comment." },
  { key: "f5", file: "server/util/format.js", line: 50, rule: "javascript:S2486", score: 20, message: "Handle this exception." },
  { key: "f6", file: "server/cache.js", line: 60, rule: "javascript:S6544", score: 15, message: "Promise-returning function provided where void expected." }
];

function makeLedger(overrides = {}) {
  return {
    shiftId: "shift-2026-12-16T22-00-00-000Z-ab12cd34",
    startedAt: "2026-12-16T22:00:00.000Z",
    finishedAt: "2026-12-17T04:12:00.000Z",
    restarts: 1,
    mode: "live",
    costUsd: 1.234,
    stoppedReason: null,
    queue: structuredClone(queue),
    findings: {
      f1: {
        status: "pr_opened",
        attempts: 1,
        costUsd: 0.4,
        strategy: "minimal",
        summary: "Logs the error and rethrows",
        pr: { url: "https://github.com/acme/uptime-kuma/pull/12", number: 12, state: "draft" },
        sonar: { findingGone: true, newIssues: [], gate: "OK" },
        rejections: []
      },
      f2: {
        status: "pr_opened",
        attempts: 2,
        costUsd: 0.35,
        strategy: "guard",
        summary: "Surfaces the failure to the caller",
        pr: { url: "https://github.com/acme/uptime-kuma/pull/13", number: 13, state: "draft" },
        rejections: [{ attempt: 1, stage: "test", reason: "flaky assertion" }]
      },
      f3: { status: "skipped", attempts: 0, costUsd: 0.1, reason: "Needs a product decision on retry semantics", rejections: [] },
      f4: { status: "failed", attempts: 2, costUsd: 0.25, reason: "Tests kept failing after 2 attempts", rejections: [] },
      f5: { status: "reverted", attempts: 1, costUsd: 0.1, reason: "Refactor broke the login flow", rejections: [] },
      f6: { status: "ranked", attempts: 0, costUsd: 0, rejections: [] }
    },
    ...overrides
  };
}

const events = [
  { ts: "2026-12-16T22:00:00.000Z", event: "shift.started", total: 6 },
  { ts: "2026-12-16T23:30:00.000Z", event: "tirion.backoff", waitMinutes: 5 },
  { ts: "2026-12-16T23:35:00.000Z", event: "tirion.backoff", waitMinutes: 2.5 },
  { ts: "2026-12-17T00:10:00.000Z", event: "gate.rejected", key: "f2", attempt: 1 },
  { ts: "2026-12-17T01:00:00.000Z", event: "shift.resumed", message: "Resumed at finding 3/6 (f3), step=fix" },
  { ts: "2026-12-17T03:00:00.000Z", event: "shift.resumed", message: "Resumed at finding 4/6 (f4), step=gate" }
];

const NOW = new Date("2026-12-17T08:00:00.000Z");
const build = (opts = {}) => buildReport({ project, ledger: makeLedger(), events, now: NOW, ...opts });

test("facts: counts and lists come from the ledger in queue order", () => {
  const { facts } = build();

  assert.equal(facts.total, 6);
  assert.deepEqual(facts.counts, { pr_opened: 2, skipped: 1, failed: 1, reverted: 1, unfinished: 1 });
  assert.equal(facts.shiftId, "shift-2026-12-16T22-00-00-000Z-ab12cd34");
  assert.equal(facts.restarts, 1);
  assert.equal(facts.stoppedReason, null);

  assert.deepEqual(facts.prs.map((p) => p.key), ["f1", "f2"]);
  assert.deepEqual(facts.prs[0], {
    key: "f1",
    file: "server/auth/login.js",
    line: 10,
    rule: "javascript:S2486",
    url: "https://github.com/acme/uptime-kuma/pull/12",
    attempts: 1,
    strategy: "minimal",
    summary: "Logs the error and rethrows",
    costUsd: 0.4,
    checks: ""
  });
  assert.equal(facts.prs[1].attempts, 2);
  assert.deepEqual(facts.skipped, [{ key: "f3", file: "server/database.js", line: 30, reason: "Needs a product decision on retry semantics" }]);
  assert.deepEqual(facts.failed, [{ key: "f4", file: "server/lib/logging.js", line: 40, reason: "Tests kept failing after 2 attempts" }]);
  assert.deepEqual(facts.reverted, [{ key: "f5", file: "server/util/format.js", line: 50, reason: "Refactor broke the login flow" }]);
  assert.deepEqual(facts.unfinished, [{ key: "f6", file: "server/cache.js", line: 60, reason: "" }]);
});

test("unrecognised or missing statuses count as unfinished, and queue order wins over findings key order", () => {
  // f3 is absent from the findings map, f6 has a non-terminal status.
  const ledger = makeLedger({
    findings: {
      f6: { status: "running", attempts: 1, costUsd: 0 },
      f5: { status: "reverted", reason: "rolled back" },
      f4: { status: "failed", reason: "nope" },
      f2: { status: "pr_opened", attempts: 1, pr: { url: "https://example.com/pull/2" } },
      f1: { status: "pr_opened", attempts: 1, pr: { url: "https://example.com/pull/1" } }
    }
  });
  const { facts } = build({ ledger });
  assert.equal(facts.counts.pr_opened, 2);
  assert.equal(facts.counts.skipped, 0);
  assert.equal(facts.counts.unfinished, 2);
  assert.deepEqual(facts.prs.map((p) => p.key), ["f1", "f2"]);
  assert.deepEqual(facts.unfinished.map((u) => u.key), ["f3", "f6"]);
});

test("duration comes from startedAt/finishedAt and formats as Xh Ym", () => {
  const { facts, markdown, html } = build();
  assert.equal(facts.startedAt, "2026-12-16T22:00:00.000Z");
  assert.equal(facts.finishedAt, "2026-12-17T04:12:00.000Z");
  assert.equal(facts.durationMinutes, 372);
  assert.ok(markdown.includes("**6h 12m**"));
  assert.ok(html.includes('<strong class="stat-value">6h 12m</strong>'));
});

test("duration falls back to the last event timestamp when ledger.finishedAt is missing", () => {
  const ledger = makeLedger({ finishedAt: undefined });
  // Unsorted on purpose: the latest timestamp must win.
  const shuffled = [
    events[4],
    { ts: "2026-12-17T03:00:00.000Z", event: "shift.resumed", message: "Resumed at finding 4/6 (f4), step=gate" },
    events[0],
    events[1],
    events[3]
  ];
  const { facts, markdown } = build({ ledger, events: shuffled });
  assert.equal(facts.finishedAt, "2026-12-17T03:00:00.000Z");
  assert.equal(facts.durationMinutes, 300);
  assert.ok(markdown.includes("**5h 0m**"));

  // With neither finishedAt nor events, `now` closes the shift.
  const open = build({ ledger, events: [], now: new Date("2026-12-17T00:30:00.000Z") });
  assert.equal(open.facts.finishedAt, null);
  assert.equal(open.facts.durationMinutes, 150);
});

test("cost is rounded when present and summed from findings when ledger.costUsd is missing", () => {
  assert.equal(build().facts.costUsd, 1.23);

  const missing = makeLedger();
  delete missing.costUsd;
  assert.equal(build({ ledger: missing }).facts.costUsd, 1.2);

  const zero = makeLedger({ costUsd: 0 });
  assert.equal(build({ ledger: zero }).facts.costUsd, 0);

  const partial = makeLedger();
  delete partial.costUsd;
  partial.findings.f4 = { status: "failed" };
  partial.findings.extra = { status: "failed", costUsd: 0.005 };
  assert.equal(build({ ledger: partial }).facts.costUsd, 0.96);
});

test("resumes, backoff minutes and gate rejections are counted from events", () => {
  const { facts, markdown, html } = build();
  assert.deepEqual(facts.resumes, [
    { ts: "2026-12-17T01:00:00.000Z", message: "Resumed at finding 3/6 (f3), step=fix" },
    { ts: "2026-12-17T03:00:00.000Z", message: "Resumed at finding 4/6 (f4), step=gate" }
  ]);
  assert.equal(facts.resumes.length, 2);
  assert.equal(facts.backoffMinutes, 7.5);
  assert.equal(facts.gateRejections, 1);

  assert.ok(markdown.includes("## Crash & resume log"));
  assert.ok(markdown.includes("- `2026-12-17T01:00:00.000Z` — Resumed at finding 3/6 (f3), step=fix"));
  assert.ok(markdown.includes("- `2026-12-17T03:00:00.000Z` — Resumed at finding 4/6 (f4), step=gate"));
  assert.ok(html.includes(">Crash &amp; resume log</h2>"));
  assert.ok(html.includes("Resumed at finding 3/6 (f3), step=fix"));
  assert.ok(html.includes("Rate-limit backoff: 7.5m"));
  assert.ok(html.includes("Gate rejections: 1"));
});

test("escapeHtml escapes & < > \" ' and HTML never contains raw script from inputs", () => {
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(42), "42");

  const ledger = makeLedger({ shiftId: "shift-<b>1</b>" });
  ledger.findings.f1.summary = `<script>alert("pwn")</script> & 'boom'`;
  ledger.findings.f1.strategy = `<img src=x onerror=alert(1)>`;
  ledger.findings.f3.reason = `<script>steal()</script>`;
  ledger.findings.f4.reason = `"quoted" & <b>bold</b>`;
  const { html } = buildReport({
    project: { ...project, name: "Swirl <script>", tagline: `Tom & Jerry's "night"` },
    ledger,
    events: [{ ts: events[4].ts, event: "shift.resumed", message: `<script>resume()</script>` }],
    prose: { text: `Summary with <script>alert(1)</script>`, scariest: `<script>scary()</script>` },
    now: NOW
  });

  assert.equal(html.includes("<img"), false);
  // The only script is the report's own inline filter; injected payloads stay escaped text.
  assert.equal((html.match(/<script/g) || []).length, 1);
  for (const bad of ["<script>alert", "<script>steal", "<script>resume", "<script>scary"]) assert.equal(html.includes(bad), false);
  assert.ok(html.includes("&lt;script&gt;alert(&quot;pwn&quot;)&lt;/script&gt; &amp; &#39;boom&#39;"));
  assert.ok(html.includes("&lt;script&gt;steal()&lt;/script&gt;"));
  assert.ok(html.includes("&quot;quoted&quot; &amp; &lt;b&gt;bold&lt;/b&gt;"));
  assert.ok(html.includes("Swirl &lt;script&gt;"));
  assert.ok(html.includes("Tom &amp; Jerry&#39;s &quot;night&quot;"));
  assert.ok(html.includes("&lt;script&gt;resume()&lt;/script&gt;"));
  assert.ok(html.includes("Summary with &lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;script&gt;scary()&lt;/script&gt;"));
});

test("only https URLs become links; other URLs render as plain text", () => {
  const ledger = makeLedger();
  ledger.findings.f1.pr.url = "javascript:alert(1)";
  ledger.findings.f2.pr.url = "http://insecure.example/acme/pull/13";
  const { html, markdown } = build({ ledger });

  assert.equal(html.includes('href="javascript'), false);
  assert.equal(html.includes('href="http://'), false);
  assert.ok(html.includes('<span class="url">javascript:alert(1)</span>'));
  assert.ok(html.includes('<span class="url">http://insecure.example/acme/pull/13</span>'));
  assert.equal(markdown.includes("](javascript:"), false);
  assert.equal(markdown.includes("](http://"), false);
  assert.ok(markdown.includes("`server/auth/login.js:10` (javascript:alert(1))"));
  assert.ok(markdown.includes("`server/model/monitor.js:20` (http://insecure.example/acme/pull/13)"));

  // A genuine https URL is linked, escaped, and labelled with its PR number.
  const ok = build();
  assert.ok(ok.html.includes('<a href="https://github.com/acme/uptime-kuma/pull/12" target="_blank" rel="noopener noreferrer">#12</a>'));
  assert.ok(ok.markdown.includes("- [`server/auth/login.js:10`](https://github.com/acme/uptime-kuma/pull/12) — `javascript:S2486` · 1 attempt · strategy: minimal — Logs the error and rethrows"));
});

test("prose null renders the factual fallback sentence and no Scariest find", () => {
  const { facts, markdown, html } = build({ prose: null });
  const sentence = "2 of 6 findings fixed; 1 needs a human; 1 failed; 1 reverted; 1 unfinished.";
  assert.equal(facts.counts.pr_opened, 2);
  assert.ok(markdown.includes(`## Summary\n\n${sentence}\n`));
  assert.ok(html.includes(`<p class="prose">${sentence}</p>`));
  assert.equal(markdown.includes("Scariest find"), false);
  assert.equal(html.includes("Scariest find"), false);
});

test("prose text and prose.scariest are inserted verbatim in markdown and escaped in HTML", () => {
  const summary = "Two fixes landed cleanly; <b>one</b> finding needs a human decision on retries.";
  const scariest = "A swallowed error was silently dropping signups & <script>x</script>.";
  const { markdown, html } = build({ prose: { text: summary, scariest } });

  assert.ok(markdown.includes(`## Summary\n\n${summary}\n`));
  assert.ok(markdown.includes(`## Scariest find\n\n${scariest}\n`));
  assert.ok(html.includes(`<p class="prose">Two fixes landed cleanly; &lt;b&gt;one&lt;/b&gt; finding needs a human decision on retries.</p>`));
  assert.ok(html.includes(`<p class="scariest">A swallowed error was silently dropping signups &amp; &lt;script&gt;x&lt;/script&gt;.</p>`));
  assert.equal(html.includes("<script>x</script>"), false);

  // A plain string is accepted as the summary too.
  const asString = build({ prose: "Just a paragraph." });
  assert.ok(asString.markdown.includes("## Summary\n\nJust a paragraph.\n"));
  assert.equal(asString.markdown.includes("Scariest find"), false);
});

test("empty sections are omitted and the stats line adapts", () => {
  const ledger = makeLedger({ restarts: 0 });
  ledger.queue = ledger.queue.slice(0, 2);
  ledger.findings = { f1: ledger.findings.f1, f2: ledger.findings.f2 };
  ledger.costUsd = 0.5;
  const { facts, markdown, html } = build({ ledger, events: [], prose: null });

  assert.deepEqual(facts.counts, { pr_opened: 2, skipped: 0, failed: 0, reverted: 0, unfinished: 0 });
  assert.equal(markdown.includes("## Needs a human"), false);
  assert.equal(markdown.includes("## Failed"), false);
  assert.equal(markdown.includes("## Reverted"), false);
  assert.equal(markdown.includes("## Unfinished"), false);
  assert.equal(markdown.includes("## Crash & resume log"), false);
  assert.ok(markdown.includes("## Pull requests"));
  assert.ok(markdown.includes("## Summary"));
  assert.ok(markdown.includes("**6h 12m** · 2 of 2 findings fixed · 0 skipped · 0 failed · $0.50 (estimated) · 0 restarts"));
  assert.equal(markdown.includes("reverted"), false);

  for (const heading of ["Needs a human", "Failed", "Reverted", "Unfinished", "Crash &amp; resume log"]) {
    assert.equal(html.includes(`>${heading}</h2>`), false);
  }
  assert.ok(html.includes(">Pull requests</h2>"));
  assert.ok(html.includes('<strong class="stat-value">2 of 2</strong>'));
  assert.equal(html.includes(">Reverted</span>"), false);
});

test("markdown layout: title, stats line, sections and footer; target unit and stoppedReason are respected", () => {
  const { markdown } = build();
  const lines = markdown.split("\n");
  assert.equal(lines[0], "# Swirl morning report — shift-2026-12-16T22-00-00-000Z-ab12cd34");
  assert.equal(
    lines[2],
    "**6h 12m** · 2 of 6 findings fixed · 1 skipped · 1 failed · 1 reverted · 1 unfinished · $1.23 (estimated) · 1 restart"
  );
  for (const heading of ["## Summary", "## Pull requests", "## Needs a human", "## Failed", "## Reverted", "## Unfinished", "## Crash & resume log"]) {
    assert.ok(markdown.includes(heading), `missing ${heading}`);
  }
  assert.ok(markdown.includes("- `f4` — `server/lib/logging.js:40` — Tests kept failing after 2 attempts"));
  assert.ok(markdown.trimEnd().endsWith(`---\n\n${FOOTER}`));

  const nit = {
    name: "Nit",
    tagline: "Refactors safely, or rolls back.",
    targetRepo: "acme/billing",
    unit: "target"
  };
  const ledger = makeLedger({ stoppedReason: "budget", restarts: 2, costUsd: 0.2 });
  ledger.queue = ledger.queue.slice(3, 5);
  ledger.findings = {
    f4: { status: "failed", attempts: 1, reason: "Could not verify refactor" },
    f5: { status: "reverted", attempts: 1, reason: "Rolled back on failing tests" }
  };
  const out = buildReport({ project: nit, ledger, events: [], prose: null, now: NOW });
  assert.ok(out.markdown.startsWith("# Nit morning report — shift-2026-12-16T22-00-00-000Z-ab12cd34\n"));
  assert.ok(out.markdown.includes("**6h 12m** · 0 of 2 targets fixed · 0 skipped · 1 failed · 1 reverted · $0.20 (estimated) · 2 restarts"));
  assert.ok(out.html.includes(">Stopped: budget</span>"));
  assert.ok(out.html.includes(">Reverted</span>"));
  assert.ok(out.html.includes(">Reverted</h2>"));
  assert.ok(out.html.includes("Rolled back on failing tests"));
});

test("HTML is a single self-contained light page with inline styles, stat cards and a PR list", () => {
  const { html } = build();
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("<style>"));
  assert.ok(html.includes("max-width: 860px"));
  assert.equal((html.match(/<script/g) || []).length, 1);
  assert.equal(html.includes("<script src"), false);
  assert.equal(html.includes("<link"), false);
  assert.equal(html.includes(" src="), false);
  assert.equal(html.includes("@import"), false);
  assert.equal(html.includes("url("), false);
  assert.ok(html.includes('<div class="stats">'));
  assert.ok(html.includes('<div class="stat">'));
  assert.ok(html.includes('<ol class="pr-list" id="pr-list">'));
  assert.equal((html.match(/<li class="pr" data-key=/g) || []).length, 2);
  assert.ok(html.includes('<p class="pr-summary">Logs the error and rethrows</p>'));
  assert.ok(html.includes('<a class="pr-file" href="https://github.com/acme/uptime-kuma/pull/12" target="_blank" rel="noopener noreferrer">server/auth/login.js:10</a>'));
  assert.ok(html.includes("1 attempt"));
  assert.ok(html.includes("2 attempts"));
  assert.ok(html.includes("<p>All numbers from the shift ledger; only the summary prose is model-written.</p>"));
  assert.ok(html.includes("Generated 2026-12-17T08:00:00.000Z"));
  assert.ok(html.trimEnd().endsWith("</html>"));
});

test("formatDuration formats hours and minutes", () => {
  assert.equal(formatDuration(372), "6h 12m");
  assert.equal(formatDuration(45), "45m");
  assert.equal(formatDuration(0), "0m");
  assert.equal(formatDuration(60), "1h 0m");
  assert.equal(formatDuration(61), "1h 1m");
  assert.equal(formatDuration(125), "2h 5m");
  assert.equal(formatDuration(59.6), "1h 0m");
  assert.equal(formatDuration(-10), "0m");
  assert.equal(formatDuration(undefined), "0m");
  assert.equal(formatDuration(Number.NaN), "0m");
});

test("report adds section nav, PR filter controls, legend and run window", () => {
  const { html } = build();
  assert.ok(html.includes('<nav class="toc" aria-label="Report sections">'));
  assert.ok(html.includes('href="#pull-requests"'));
  assert.ok(html.includes('id="pr-list"'));
  assert.ok(html.includes('data-filter-strategy="minimal"'));
  assert.ok(html.includes('data-filter-strategy="guard"'));
  assert.ok(html.includes('id="pr-retry"'));
  assert.ok(html.includes('data-sort="order"'));
  assert.ok(html.includes('data-sort="file"'));
  assert.ok(html.includes('id="pr-sort-btn"'));
  assert.ok(html.includes('role="listbox"'));
  assert.ok(html.includes('aria-haspopup="listbox"'));
  assert.equal(html.includes("<select"), false);
  assert.ok(html.includes('<details class="legend">'));
  assert.ok(html.includes("All 2 PRs passed the Gatekeeper"));
  assert.ok(html.includes("2 attempts"));
  assert.ok(html.includes("16 Dec, 22:00 → 17 Dec, 04:12 UTC"));
  assert.ok(html.includes('href="https://github.com/acme/uptime-kuma"'));
  assert.ok(html.includes('class="recap"'));
  assert.ok(html.includes("2 files touched"));
  assert.ok(html.includes("1 first-try · 1 retried"));
  assert.ok(html.includes("$0.61 per finding"));
  assert.ok(html.includes('class="attention"'));
  assert.ok(html.includes('href="#sec-reverted"'));
  assert.ok(html.includes('id="pr-search"'));
  assert.ok(html.includes('id="pr-empty"'));
  assert.ok(html.includes('id="pr-clear"'));
  assert.ok(html.includes('data-copy="f1"'));
  assert.ok(html.includes("Copy finding key f1"));
  assert.ok(html.includes('data-start="2026-12-16T22:00:00.000Z"'));
  assert.ok(html.includes("gate rejection"));
  assert.ok(html.includes('<span class="pr-cost">$0.40</span>'));

  const withScary = build({ prose: { text: "ok", scariest: "the scary one" } }).html;
  assert.ok(withScary.includes('id="scariest-find"'));
  assert.ok(withScary.includes('href="#scariest-find"'));

  // No PR tools at all when there are no PRs.
  const none = buildReport({
    project,
    ledger: makeLedger({ queue: queue.slice(0, 1), findings: { f1: { status: "ranked" } } }),
    events: [],
    now: NOW
  });
  assert.equal(none.html.includes('id="pr-list"'), false);
  assert.equal(none.html.includes('id="pr-retry"'), false);
  assert.equal(none.html.includes('class="pr-passed"'), false);
});

test("proof drawer, timeline, budget gauge, extra sorts and theme hooks", () => {
  const ledger = makeLedger({ budgets: { maxUsdPerShift: 10 }, githubRepo: "acme/uptime-kuma", sonarProject: "acme_uptime-kuma" });
  ledger.findings.f1.sonar = { findingGone: true, newIssues: [], gate: "OK", gateBranch: "swirl-gate/f1", dashboard: "https://sonarcloud.io/dashboard?id=acme_uptime-kuma&branch=x" };
  ledger.findings.f1.lastCommit = "abc1234def5678";
  ledger.findings.f1.tests = { own: [{ passed: true, tests: 2 }, { passed: true, tests: 2 }, { passed: true, tests: 2 }], related: [{ passed: true }] };
  ledger.findings.f2.rejections = [{ attempt: 1, stage: "sonar", reason: "gate failed on coverage" }];
  ledger.findings.f1.startedAt = "2026-12-16T22:00:00.000Z";
  ledger.findings.f1.finishedAt = "2026-12-16T23:00:00.000Z";
  ledger.findings.f2.startedAt = "2026-12-16T23:00:00.000Z";
  ledger.findings.f2.finishedAt = "2026-12-17T01:00:00.000Z";
  const { html, facts } = buildReport({ project, ledger, events, now: NOW });

  assert.ok(html.includes("12% of $10 cap"));
  assert.ok(html.includes('id="copy-digest"'));
  assert.ok(html.includes('id="print-report"'));
  assert.ok(html.includes('id="theme-toggle"'));
  assert.ok(html.includes("Show proof"));
  assert.ok(html.includes("SonarQube gate"));
  assert.ok(html.includes("https://github.com/acme/uptime-kuma/commit/abc1234def5678"));
  assert.ok(html.includes("https://github.com/acme/uptime-kuma/pull/12/files"));
  assert.ok(html.includes("2 new tests passed 3/3 runs"));
  assert.ok(html.includes("1/1 related test file passed"));
  assert.ok(html.includes("gate failed on coverage"));
  assert.ok(html.includes("Night timeline"));
  assert.ok(html.includes("tl-seg"));
  assert.equal(facts.timeline.segments.length, 2);
  assert.equal(facts.timeline.segments[0].status, "pr_opened");
  assert.ok(html.includes('data-sort="cost"'));
  assert.ok(html.includes('data-sort="attempts"'));
  assert.ok(html.includes('href="index.html"'));
  assert.ok(html.includes("<kbd>/</kbd>"));
  assert.ok(html.includes('class="tl-legend"'));
  assert.ok(html.includes('class="pr-check"'));
  assert.ok(html.includes('id="pr-bulk"'));
  assert.ok(html.includes('id="download-csv"'));
  assert.ok(html.includes('id="download-json"'));
  assert.ok(html.includes('id="present-toggle"'));
  assert.ok(html.includes('id="pr-density"'));
  assert.ok(html.includes('id="pr-group"'));
  assert.ok(html.includes("Breakdown"));
  assert.ok(html.includes("rules.sonarsource.com/javascript/RSPEC-2486/"));
});

test("proof drawer renders captured evidence: diff, coverage and stat, escaped", () => {
  const ledger = makeLedger();
  ledger.findings.f1.evidence = {
    diff: "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,2 @@\n-const x = <bad>;\n+const x = safe;\n",
    diffStat: "1 file changed, 1 insertion(+), 1 deletion(-)",
    filesChanged: ["a.js"],
    coverage: { linesPct: 87.5, linesHit: 7, linesFound: 8 }
  };
  const { html } = buildReport({ project, ledger, events, now: NOW });
  assert.ok(html.includes("1 file changed, 1 insertion(+), 1 deletion(-)"));
  assert.ok(html.includes("coverage 87.5% of lines (7/8)"));
  assert.ok(html.includes('class="proof-diff"'));
  assert.ok(html.includes("diff-add"));
  assert.ok(html.includes("diff-del"));
  assert.ok(html.includes("diff-hunk"));
  assert.ok(html.includes("&lt;bad&gt;"));
  assert.ok(!html.includes("const x = <bad>;"));
});

test("log SHA-256 fingerprint renders in the footer when provided", () => {
  const { html } = buildReport({ project, ledger: makeLedger(), events, now: NOW, logSha256: "abc123" });
  assert.ok(html.includes("Run log SHA-256: <code>abc123</code>"));
  assert.ok(html.includes("shasum -a 256 runs/shift-2026-12-16T22-00-00-000Z-ab12cd34.jsonl"));
});

test("timeline restarts a finding's span after finding.requeued and flags the entry as retried", () => {
  const ledger = {
    shiftId: "shift-retry",
    startedAt: "2026-12-16T22:00:00.000Z",
    finishedAt: "2026-12-16T23:00:00.000Z",
    costUsd: 0.2,
    queue: [{ key: "f1", file: "server/a.js", line: 1 }],
    findings: {
      f1: {
        status: "pr_opened",
        attempts: 1,
        retryCount: 1,
        pr: { url: "https://github.com/acme/uptime-kuma/pull/12" },
        retryHistory: [{ status: "failed", attempts: 1 }]
      }
    }
  };
  const retryEvents = [
    { ts: "2026-12-16T22:00:00.000Z", event: "shift.started", total: 1 },
    { ts: "2026-12-16T22:01:00.000Z", event: "finding.started", key: "f1", attempt: 1 },
    { ts: "2026-12-16T22:10:00.000Z", event: "finding.failed", key: "f1", attempt: 1, reason: "rejected" },
    { ts: "2026-12-16T22:20:00.000Z", event: "finding.requeued", key: "f1", agent: "operator" },
    { ts: "2026-12-16T22:30:00.000Z", event: "finding.started", key: "f1", attempt: 1 },
    { ts: "2026-12-16T22:45:00.000Z", event: "finding.done", key: "f1", result: { url: "https://github.com/acme/uptime-kuma/pull/12" } },
    { ts: "2026-12-16T23:00:00.000Z", event: "shift.finished", counts: { pr_opened: 1 } }
  ];
  const { facts } = buildReport({ project, ledger, events: retryEvents, now: NOW });
  assert.equal(facts.timeline.segments.length, 1);
  const segment = facts.timeline.segments[0];
  assert.equal(segment.left, 50, "the retry span starts at 22:30, not at the failed 22:01 attempt");
  assert.equal(segment.width, 25, "the retry span covers 22:30–22:45 only");
  assert.equal(segment.retried, true);
  assert.equal(segment.status, "pr_opened");
  assert.match(segment.title, /1 retry/);
});

test("audit seal shows the placeholder until audited and the verdict once stamped", () => {
  const plain = buildReport({ project, ledger: makeLedger(), events, now: NOW }).html;
  assert.ok(plain.includes('<p class="audit-seal" id="audit-seal">Audit: not run yet'));
  assert.ok(plain.includes("npm run audit -- --write"));
  const sealed = buildReport({
    project,
    ledger: makeLedger(),
    events,
    now: NOW,
    audit: { ok: true, passed: 5, warned: 0, failed: 0, skipped: 0, auditedAt: "2026-12-17T08:15:00.000Z", shiftId: "shift-2026-12-16T22-00-00-000Z-ab12cd34" }
  }).html;
  assert.ok(sealed.includes('class="seal-badge seal-ok"'));
  assert.ok(sealed.includes("✓ Audited"));
  assert.ok(sealed.includes("PASS — 5 passed"));
  assert.ok(sealed.includes("2026-12-17 08:15 UTC"));
  assert.ok(sealed.includes('href="shift-2026-12-16T22-00-00-000Z-ab12cd34.audit.json"'));
  const failed = buildReport({
    project,
    ledger: makeLedger(),
    events,
    now: NOW,
    audit: { ok: false, passed: 3, warned: 0, failed: 2, skipped: 1, auditedAt: "2026-12-17T08:15:00.000Z", shiftId: "s" }
  }).html;
  assert.ok(failed.includes('class="seal-badge seal-fail"'));
  assert.ok(failed.includes("✗ Audit failed"));
  assert.ok(failed.includes("FAIL — 3 passed, 2 failed, 1 skipped"));
});

test("the inline report script is valid JavaScript", async () => {
  const { html } = build();
  const start = html.indexOf("<script>") + "<script>".length;
  const end = html.lastIndexOf("</script>");
  const script = html.slice(start, end).trim();
  const { Script } = await import("node:vm");
  assert.doesNotThrow(() => new Script(script));
});
