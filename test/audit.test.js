import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyAuditSeal,
  attestationFor,
  checkEvidence,
  listShiftIds,
  readAttestation,
  renderAudit,
  renderAuditAll,
  runAudit,
  runAuditAll,
  sealShiftReport
} from "../src/audit.js";
import { auditSealHtml } from "../src/report.js";
import { loadConfig } from "../src/config.js";

const SHIFT = "shift-2026-12-17T18-00-00-000Z-aaaaaaaa";

function setup(t, options = {}) {
  const base = mkdtempSync(join(tmpdir(), "audit-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const runsDir = join(base, "runs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  const baseConfig = loadConfig();
  const config = loadConfig({
    mode: "stub",
    stateDir,
    runsDir,
    ledgerFile: join(stateDir, "ledger.json"),
    github: { ...baseConfig.github, repo: "acme/fork" },
    sonar: { ...baseConfig.sonar, token: "test-secret-token-123456", project: "acme_proj", organization: "acme" }
  });
  const prefix = config.scan.branchPrefix;
  const shiftId = options.shiftId ?? SHIFT;
  const urlA = "https://github.com/acme/fork/pull/12";
  const urlB = "https://github.com/acme/fork/pull/13";
  const ledger = {
    shiftId,
    startedAt: "2026-12-17T18:00:00.000Z",
    finishedAt: "2026-12-17T19:00:00.000Z",
    restarts: 0,
    costUsd: 1.5,
    mode: "stub",
    queue: [
      { key: "a", file: "src/a.js", line: 1 },
      { key: "b", file: "src/b.js", line: 2 }
    ],
    findings: {
      a: { status: "pr_opened", attempts: 1, pr: { url: urlA, number: 12 }, result: { url: urlA } },
      b: { status: "pr_opened", attempts: 2, pr: { url: urlB, number: 13 }, result: { url: urlB } }
    }
  };
  const events = [
    { ts: "2026-12-17T18:00:00.000Z", event: "shift.started", total: 2 },
    { ts: "2026-12-17T18:01:00.000Z", event: "finding.started", key: "a", attempt: 1, step: "fix" },
    { ts: "2026-12-17T18:10:00.000Z", event: "finding.done", key: "a", attempt: 1, result: { key: "a", url: urlA } },
    { ts: "2026-12-17T18:11:00.000Z", event: "finding.started", key: "b", attempt: 1, step: "fix" },
    { ts: "2026-12-17T18:20:00.000Z", event: "gate.rejected", key: "b", attempt: 1, stage: "sonar" },
    { ts: "2026-12-17T18:21:00.000Z", event: "finding.retry", key: "b", attempt: 2, step: "fix" },
    { ts: "2026-12-17T18:40:00.000Z", event: "finding.done", key: "b", attempt: 2, result: { key: "b", url: urlB } },
    { ts: "2026-12-17T19:00:00.000Z", event: "shift.finished", counts: { pr_opened: 2 }, costUsd: 1.5, restarts: 0 }
  ];
  if (options.mutate) options.mutate({ ledger, events, config });
  const logFile = join(runsDir, `${shiftId}.jsonl`);
  writeFileSync(logFile, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  if (options.ledgerOverride) writeFileSync(join(stateDir, "ledger.json"), JSON.stringify(options.ledgerOverride));
  else if (options.withLedger !== false) writeFileSync(join(stateDir, "ledger.json"), JSON.stringify(ledger));
  const sha = createHash("sha256").update(readFileSync(logFile)).digest("hex");
  const htmlFile = join(runsDir, `${shiftId}.report.html`);
  const mdFile = join(runsDir, `${shiftId}.report.md`);
  writeFileSync(htmlFile, `<footer>Run log SHA-256: <code>${sha}</code></footer>\n<ol id="pr-list"><li class="pr" data-key="a"><a href="${urlA}">#12</a></li>\n<li class="pr" data-key="b"><a href="${urlB}">#13</a></li></ol>`);
  writeFileSync(mdFile, `# Report\n\n- [\`src/a.js:1\`](${urlA}) — ok\n- [\`src/b.js:2\`](${urlB}) — ok\n`);
  const probes = {
    github: async () => [
      { url: urlA, isDraft: true, state: "OPEN", headRefName: `${prefix}/a` },
      { url: urlB, isDraft: true, state: "OPEN", headRefName: `${prefix}/b` }
    ],
    sonar: async () => ({
      branches: [
        { key: "a", stillOpen: false, gate: "OK" },
        { key: "b", stillOpen: false, gate: "OK" }
      ],
      mainChecked: 0,
      mainStillOpen: []
    })
  };
  return { base, stateDir, runsDir, config, ledger, events, logFile, htmlFile, mdFile, urlA, urlB, probes, prefix, sha };
}

const checkOf = (report, id) => report.checks.find((check) => check.id === id);
const latestShift = (dir) => listShiftIds(dir)[0] ?? null;

test("a clean shift passes all six checks (log, ledger, report, evidence, GitHub, SonarQube)", async (t) => {
  const s = setup(t);
  const report = await runAudit(s.config, { probes: s.probes, project: "Demo" });
  assert.equal(report.ok, true);
  assert.equal(report.shiftId, SHIFT);
  assert.equal(report.passed, 5);
  assert.equal(report.failed, 0);
  assert.equal(report.warned, 0);
  assert.equal(report.skipped, 1);
  assert.equal(report.expectedPrs, 2);
  assert.deepEqual(report.checks.map((check) => check.id), ["log", "ledger", "report", "evidence", "github", "sonar"]);
  assert.equal(checkOf(report, "evidence").status, "skip", "a legacy ledger without proof fields is skipped, not failed");
  assert.match(checkOf(report, "ledger").detail, /2 queued · counts match terminal events · \$1\.50 · finished/);
  assert.match(checkOf(report, "report").detail, /fingerprint matches run log/);
  assert.match(checkOf(report, "github").detail, new RegExp(`2 draft PR\\(s\\) open on acme/fork · head branches match ${s.prefix}/\\*`));
  assert.match(checkOf(report, "sonar").detail, new RegExp(`2 finding\\(s\\) gone on ${s.prefix}/\\* branches · gates OK on ${s.prefix}-gate/\\*`));
  const text = renderAudit(report);
  assert.ok(text.startsWith(`Audit ${SHIFT} (Demo)\n`));
  assert.match(text, /✓ log\s+8 events · 0 malformed · no secrets/);
  assert.match(text, /PASS — 5 passed, 1 skipped$/);
});

test("ledger/log mismatches fail the audit: status, PR URL, restarts, counts, finish", async (t) => {
  const s = setup(t, {
    mutate: ({ ledger, events }) => {
      ledger.findings.b.status = "failed";
      ledger.restarts = 2;
      ledger.costUsd = 9.5;
      events[7].counts = { pr_opened: 1 };
    }
  });
  const report = await runAudit(s.config, { probes: s.probes });
  assert.equal(report.ok, false);
  const ledgerCheck = checkOf(report, "ledger");
  assert.equal(ledgerCheck.status, "fail");
  const text = ledgerCheck.issues.join("\n");
  assert.match(text, /b: ledger says failed, run log says pr_opened/);
  assert.match(text, /b: log says pr_opened, ledger says failed/);
  assert.match(text, /restarts: ledger 2 ≠ log shift\.resumed 0/);
  assert.match(text, /cost: ledger \$9\.50 ≠ log \$1\.50/);
  assert.match(text, /shift\.finished counts\.failed=0 ≠ ledger 1/);
  assert.match(renderAudit(report), /FAIL — \d+ passed, \d+ failed/);
});

test("report tampering fails: wrong fingerprint, missing card, missing link, missing file", async (t) => {
  const s = setup(t);
  const html = readFileSync(s.htmlFile, "utf8");
  writeFileSync(s.htmlFile, html.replace(s.sha, "0".repeat(64)));
  let report = await runAudit(s.config, { probes: s.probes });
  assert.equal(report.ok, false);
  assert.match(checkOf(report, "report").issues.join("\n"), /HTML fingerprint 000000000000… ≠ run log/);

  writeFileSync(s.htmlFile, html.replace('<li class="pr" data-key="b"><a href="https://github.com/acme/fork/pull/13">#13</a></li>', ""));
  writeFileSync(s.mdFile, "# Report\n\n- [a](https://github.com/acme/fork/pull/12)\n");
  report = await runAudit(s.config, { probes: s.probes });
  const issues = checkOf(report, "report").issues.join("\n");
  assert.match(issues, /HTML has 1 PR card\(s\), expected 2/);
  assert.match(issues, /HTML has no link for https:\/\/github\.com\/acme\/fork\/pull\/13/);
  assert.match(issues, /Markdown has no PR link for https:\/\/github\.com\/acme\/fork\/pull\/13/);
});

test("GitHub checks fail on a missing PR or wrong head branch, and warn when a human changes state", async (t) => {
  const s = setup(t);
  const prefix = s.prefix;
  const missing = await runAudit(s.config, { probes: { ...s.probes, github: async () => [{ url: s.urlA, isDraft: true, state: "OPEN", headRefName: `${prefix}/a` }] } });
  assert.equal(checkOf(missing, "github").status, "fail");
  assert.match(checkOf(missing, "github").issues.join("\n"), /PR missing on acme\/fork: https:\/\/github\.com\/acme\/fork\/pull\/13/);

  const wrongHead = await runAudit(s.config, { probes: { ...s.probes, github: async () => [
    { url: s.urlA, isDraft: true, state: "OPEN", headRefName: "other-branch" },
    { url: s.urlB, isDraft: true, state: "OPEN", headRefName: `${prefix}/b` }
  ] } });
  assert.equal(checkOf(wrongHead, "github").status, "fail");
  assert.match(checkOf(wrongHead, "github").issues.join("\n"), /head branch is other-branch/);

  const merged = await runAudit(s.config, { probes: { ...s.probes, github: async () => [
    { url: s.urlA, isDraft: true, state: "OPEN", headRefName: `${prefix}/a` },
    { url: s.urlB, isDraft: false, state: "MERGED", headRefName: `${prefix}/b` }
  ] } });
  assert.equal(merged.ok, true);
  assert.equal(checkOf(merged, "github").status, "warn");
  assert.equal(merged.warned, 1);
  assert.match(checkOf(merged, "github").issues.join("\n"), /now MERGED \(not draft\)/);
});

test("SonarQube checks fail when the finding is still open or the gate is not OK, warn on main-branch drift", async (t) => {
  const s = setup(t);
  const bad = await runAudit(s.config, { probes: { ...s.probes, sonar: async () => ({
    branches: [
      { key: "a", stillOpen: true, gate: "OK" },
      { key: "b", stillOpen: false, gate: "ERROR" }
    ],
    mainChecked: 0,
    mainStillOpen: []
  }) } });
  assert.equal(bad.ok, false);
  const issues = checkOf(bad, "sonar").issues.join("\n");
  assert.match(issues, new RegExp(`a: finding is still open on branch ${s.prefix}/a`));
  assert.match(issues, new RegExp(`b: quality gate on ${s.prefix}-gate/b is ERROR`));

  const skipped = setup(t, {
    mutate: ({ ledger, events }) => {
      ledger.findings.b = { status: "skipped", attempts: 1, reason: "needs a human" };
      events[6] = { ts: "2026-12-17T18:40:00.000Z", event: "finding.skipped", key: "b", attempt: 1, reason: "needs a human" };
      events[7].counts = { pr_opened: 1, skipped: 1 };
    }
  });
  writeFileSync(skipped.htmlFile, readFileSync(skipped.htmlFile, "utf8").replace(/<li class="pr" data-key="b">.*<\/li>/, ""));
  writeFileSync(skipped.mdFile, `# Report\n\n- [\`src/a.js:1\`](${skipped.urlA}) — ok\n`);
  let sonarArgs = null;
  const report = await runAudit(skipped.config, {
    probes: {
      ...skipped.probes,
      sonar: async (args) => {
        sonarArgs = args;
        return { branches: [{ key: "a", stillOpen: false, gate: "OK" }], mainChecked: args.unreviewed.length, mainStillOpen: [] };
      }
    }
  });
  assert.deepEqual(sonarArgs.unreviewed, ["b"]);
  assert.deepEqual(sonarArgs.expected.map((pr) => pr.key), ["a"]);
  assert.equal(report.ok, true);
  assert.equal(checkOf(report, "sonar").status, "warn");
  assert.match(checkOf(report, "sonar").issues.join("\n"), /1 non-PR finding\(s\) no longer open on main/);
  assert.match(checkOf(report, "sonar").detail, /0\/1 non-PR finding\(s\) still open on main/);
});

test("secrets or malformed JSONL in the log fail the log check", async (t) => {
  const s = setup(t);
  writeFileSync(s.logFile, `${readFileSync(s.logFile, "utf8")}{"event":"leak","message":"sqp_abcdef1234567890"}\nnot json\n`);
  const report = await runAudit(s.config, { offline: true });
  const logCheck = checkOf(report, "log");
  assert.equal(logCheck.status, "fail");
  const issues = logCheck.issues.join("\n");
  assert.match(issues, /malformed JSONL line/);
  assert.match(issues, /secret or a token-shaped string/);
  assert.ok(!issues.includes("sqp_abcdef1234567890"), "the secret must not be echoed in the report");
});

test("--offline skips GitHub and SonarQube and still verifies log, ledger, report and evidence", async (t) => {
  const s = setup(t);
  const report = await runAudit(s.config, { offline: true });
  assert.equal(report.ok, true);
  assert.equal(report.passed, 3);
  assert.equal(report.skipped, 3);
  assert.equal(checkOf(report, "evidence").status, "skip");
  assert.equal(checkOf(report, "github").status, "skip");
  assert.equal(checkOf(report, "sonar").status, "skip");
  assert.match(renderAudit(report), /PASS — 3 passed, 3 skipped$/);
});

test("log-only audit works for archived shifts (no matching ledger) and trusts derived statuses", async (t) => {
  const s = setup(t, { withLedger: false });
  const report = await runAudit(s.config, { probes: s.probes });
  assert.equal(report.ok, true);
  assert.equal(checkOf(report, "ledger").status, "skip");
  assert.match(checkOf(report, "ledger").detail, /no local ledger/);
  assert.equal(report.passed, 4);
  assert.equal(report.expectedPrs, 2);

  const other = setup(t, { ledgerOverride: { shiftId: "shift-other", queue: [], findings: {} } });
  const mismatched = await runAudit(other.config, { probes: other.probes });
  assert.equal(checkOf(mismatched, "ledger").status, "skip", "a ledger for a different shift is not used");
});

test("evidence check validates ledger proof fields and flags tampered or missing proofs", () => {
  const clean = {
    shiftId: "shift-proof",
    queue: [{ key: "a", file: "src/a.js", line: 1 }],
    findings: {
      a: {
        status: "pr_opened",
        evidence: {
          diff: "diff --git a/src/a.js b/src/a.js\n-old\n+new",
          diffStat: "1 file changed, 1 insertion(+), 1 deletion(-)",
          filesChanged: ["src/a.js"],
          coverage: { linesPct: 90, linesHit: 9, linesFound: 10 }
        }
      }
    }
  };
  let res = checkEvidence({ ledger: clean });
  assert.equal(res.status, "ok");
  assert.match(res.detail, /1 PR proof\(s\) consistent · 1 with captured diff evidence/);
  assert.equal(checkEvidence({ ledger: null }).status, "skip");
  const legacy = { queue: [{ key: "a", file: "src/a.js" }], findings: { a: { status: "pr_opened", pr: { url: "https://github.com/acme/fork/pull/1" } } } };
  assert.equal(checkEvidence({ ledger: legacy }).status, "skip");

  const bad = JSON.parse(JSON.stringify(clean));
  bad.findings.a.evidence = { diff: "", diffStat: "2 files changed, 1 insertion(+)", filesChanged: ["src/other.js"], coverage: { linesPct: 150, linesHit: 12, linesFound: 10 } };
  res = checkEvidence({ ledger: bad });
  assert.equal(res.status, "fail");
  const issues = res.issues.join("\n");
  assert.match(issues, /evidence has no diff/);
  assert.match(issues, /filesChanged does not include src\/a\.js/);
  assert.match(issues, /diffStat says 2 file\(s\), filesChanged lists 1/);
  assert.match(issues, /evidence coverage is malformed/);

  const proof = JSON.parse(JSON.stringify(clean));
  proof.findings.a.tests = { own: [{ passed: true }, { passed: true }], related: [{ file: "test/a.js", passed: false }] };
  proof.findings.a.sonar = { findingGone: false, gate: "ERROR", newIssues: [{ rule: "x" }] };
  res = checkEvidence({ ledger: proof });
  assert.equal(res.status, "fail");
  const proofIssues = res.issues.join("\n");
  assert.match(proofIssues, /only 2 proof test run\(s\) recorded, expected 3/);
  assert.match(proofIssues, /a related check failed in the ledger/);
  assert.match(proofIssues, /finding is not gone/);
  assert.match(proofIssues, /quality gate is ERROR/);
  assert.match(proofIssues, /records 1 new issue\(s\)/);
});

test("GitHub check warns when the PR diff drifts from the ledger evidence", async (t) => {
  const s = setup(t, {
    mutate: ({ ledger }) => {
      ledger.findings.a.evidence = {
        diff: "diff --git a/src/a.js b/src/a.js\n-old\n+new",
        diffStat: "1 file changed, 1 insertion(+), 1 deletion(-)",
        filesChanged: ["src/a.js"]
      };
    }
  });
  const same = await runAudit(s.config, {
    probes: {
      ...s.probes,
      github: async () => [
        { url: s.urlA, isDraft: true, state: "OPEN", headRefName: `${s.prefix}/a`, changedFiles: 1, additions: 1, deletions: 1 },
        { url: s.urlB, isDraft: true, state: "OPEN", headRefName: `${s.prefix}/b` }
      ]
    }
  });
  assert.equal(same.ok, true);
  assert.equal(checkOf(same, "github").status, "ok");
  assert.equal(checkOf(same, "evidence").status, "ok");
  assert.equal(same.passed, 6);

  const drifted = await runAudit(s.config, {
    probes: {
      ...s.probes,
      github: async () => [
        { url: s.urlA, isDraft: true, state: "OPEN", headRefName: `${s.prefix}/a`, changedFiles: 2, additions: 5, deletions: 2 },
        { url: s.urlB, isDraft: true, state: "OPEN", headRefName: `${s.prefix}/b` }
      ]
    }
  });
  assert.equal(drifted.ok, true);
  assert.equal(checkOf(drifted, "github").status, "warn");
  assert.match(checkOf(drifted, "github").issues.join("\n"), /GitHub diff \(files 2 ≠ 1, \+5 ≠ \+1, -2 ≠ -1\) differs from the ledger evidence/);
});

test("latestShift picks the newest log and unknown shifts fail loudly", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "audit-runs-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  assert.equal(latestShift(base), null);
  writeFileSync(join(base, "shift-2026-12-17T18-00-00-000Z-bbbbbbbb.jsonl"), "");
  writeFileSync(join(base, "shift-2026-12-18T18-00-00-000Z-aaaaaaaa.jsonl"), "");
  writeFileSync(join(base, "plan.md"), "not a log");
  assert.equal(latestShift(base), "shift-2026-12-18T18-00-00-000Z-aaaaaaaa");
  const s = setup(t);
  await assert.rejects(() => runAudit(s.config, { shiftId: "shift-missing", offline: true }), /no run log for shift shift-missing/);
});

test("audit seals: attestation JSON is written and the report footer is stamped once (replaced on re-audit)", async (t) => {
  const s = setup(t);
  const report = await runAudit(s.config, { probes: s.probes, project: "Demo" });
  const sealed = sealShiftReport(s.config, report);
  assert.equal(sealed.htmlPatched, true);
  assert.equal(sealed.attestationFile, join(s.runsDir, `${SHIFT}.audit.json`));
  const att = JSON.parse(readFileSync(sealed.attestationFile, "utf8"));
  assert.equal(att.schema, 1);
  assert.equal(att.project, "Demo");
  assert.equal(att.shiftId, SHIFT);
  assert.equal(att.ok, true);
  assert.equal(att.logSha256, s.sha);
  assert.equal(att.passed, 5);
  assert.equal(att.checks.length, 6);
  assert.ok(Number.isFinite(Date.parse(att.auditedAt)));
  assert.deepEqual(readAttestation(s.runsDir, SHIFT), att);
  assert.equal(readAttestation(s.runsDir, "missing"), null);
  assert.equal(attestationFor(report).shiftId, SHIFT);
  const html = readFileSync(s.htmlFile, "utf8");
  assert.ok(html.includes('class="seal-badge seal-ok"'));
  assert.ok(html.includes("✓ Audited"));
  assert.ok(html.includes(`href="${SHIFT}.audit.json"`));
  assert.equal((html.match(/id="audit-seal"/g) ?? []).length, 1);

  const failed = { ...report, ok: false, passed: 3, failed: 2 };
  const resealed = sealShiftReport(s.config, failed);
  assert.equal(resealed.htmlPatched, true);
  const html2 = readFileSync(s.htmlFile, "utf8");
  assert.ok(html2.includes('class="seal-badge seal-fail"'));
  assert.ok(html2.includes("✗ Audit failed"));
  assert.equal((html2.match(/id="audit-seal"/g) ?? []).length, 1);
  assert.ok(!html2.includes("seal-badge seal-ok"));
  assert.equal(readAttestation(s.runsDir, SHIFT).ok, false);
});

test("auditSealHtml placeholder and applyAuditSeal insert into a legacy footer and escape values", () => {
  assert.ok(auditSealHtml(null).includes("Audit: not run yet"));
  const att = { schema: 1, shiftId: "s1", ok: true, passed: 4, warned: 1, failed: 0, skipped: 1, auditedAt: "2026-12-19T10:00:00.000Z", checks: [] };
  const html = "<html><body><footer><p>old</p></footer></body></html>";
  const patched = applyAuditSeal(html, att);
  assert.ok(patched.includes('<p class="audit-seal" id="audit-seal"><span class="seal-badge seal-ok">✓ Audited</span>'));
  assert.ok(patched.includes("PASS — 4 passed, 1 warning, 1 skipped"));
  assert.ok(patched.includes("2026-12-19 10:00 UTC"));
  assert.ok(patched.indexOf('id="audit-seal"') < patched.indexOf("</footer>"));
  assert.ok(patched.startsWith("<html>"));
  const odd = applyAuditSeal(html, { ...att, shiftId: "s<script>" });
  assert.ok(odd.includes("s&lt;script&gt;.audit.json"));
});

test("--all audits every shift newest first, reports failures and renders a summary", async (t) => {
  const s = setup(t);
  const newer = "shift-2026-12-18T18-00-00-000Z-bbbbbbbb";
  const logText = readFileSync(s.logFile, "utf8");
  writeFileSync(join(s.runsDir, `${newer}.jsonl`), logText);
  const sha = createHash("sha256").update(logText).digest("hex");
  writeFileSync(join(s.runsDir, `${newer}.report.html`), `<footer>Run log SHA-256: <code>${sha}</code></footer><li class="pr" data-key="a"><a href="${s.urlA}">a</a></li><li class="pr" data-key="b"><a href="${s.urlB}">b</a></li>`);
  writeFileSync(join(s.runsDir, `${newer}.report.md`), `- [a](${s.urlA})\n- [b](${s.urlB})\n`);
  assert.deepEqual(listShiftIds(s.runsDir), [newer, SHIFT]);
  const bundle = await runAuditAll(s.config, { offline: true, project: "Demo" });
  assert.equal(bundle.count, 2);
  assert.equal(bundle.ok, true);
  assert.equal(bundle.passedShifts, 2);
  assert.equal(bundle.failedShifts, 0);
  assert.equal(bundle.reports[0].shiftId, newer);
  assert.equal(bundle.reports[0].ok, true);
  assert.equal(bundle.reports[1].shiftId, SHIFT);
  const text = renderAuditAll(bundle);
  assert.match(text, /^Demo audit — 2 shifts/);
  assert.match(text, new RegExp(`PASS  ${newer} · 2 passed, 4 skipped`));
  assert.match(text, new RegExp(`PASS  ${SHIFT} · 3 passed, 3 skipped`));
  assert.match(text, /2 of 2 shifts passed$/);

  writeFileSync(join(s.runsDir, `${newer}.report.html`), `<footer>Run log SHA-256: <code>${sha}</code></footer>`);
  const bad = await runAuditAll(s.config, { offline: true, project: "Demo" });
  assert.equal(bad.ok, false);
  assert.equal(bad.failedShifts, 1);
  assert.equal(bad.reports[0].ok, false);
  const badText = renderAuditAll(bad);
  assert.match(badText, new RegExp(`FAIL  ${newer} ·`));
  assert.match(badText, /✗ report: \d+ report mismatch/);
  assert.match(badText, /1 of 2 shifts passed$/);
});
