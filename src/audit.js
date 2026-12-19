import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { auditSealHtml } from "./report.js";
import { hasSecret } from "./runlog.js";
import { createSonarClient } from "./sonar.js";
import { readJson } from "./store.js";

const execFileAsync = promisify(execFile);

const TERMINAL_EVENTS = new Map([
  ["finding.done", "pr_opened"],
  ["finding.failed", "failed"],
  ["finding.skipped", "skipped"],
  ["finding.reverted", "reverted"]
]);
const PR_STATUS = "pr_opened";
const ATTEMPT_EVENTS = new Set(["finding.started", "finding.retry", "finding.resumed"]);

const firstLine = (text, max = 200) => String(text ?? "").split("\n").map((line) => line.trim()).find(Boolean)?.slice(0, max) ?? "";
const normalizeUrl = (url) => String(url ?? "").trim().replace(/\/$/, "");
const statusCounts = (checks, status) => checks.filter((check) => check.status === status).length;

/** Latest shift id from runs/*.jsonl (shift ids sort chronologically). */
export function latestShift(runsDir) {
  if (!existsSync(runsDir)) return null;
  const files = readdirSync(runsDir).filter((name) => name.endsWith(".jsonl")).sort();
  const newest = files.at(-1);
  return newest ? newest.slice(0, -".jsonl".length) : null;
}

function readLogStrict(file) {
  const raw = readFileSync(file, "utf8");
  const events = [];
  let malformed = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") events.push(parsed);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return { raw, events, malformed };
}

function recordAttempt(findings, event) {
  if (typeof event.key !== "string") return;
  const entry = (findings[event.key] ??= {});
  entry.attempts = Math.max(entry.attempts ?? 0, Number(event.attempt) || 0);
}

function recordTerminal(findings, event, status) {
  if (typeof event.key !== "string") return;
  const entry = (findings[event.key] ??= {});
  entry.status = status;
  if (status === PR_STATUS) entry.prUrl = typeof event.result?.url === "string" ? event.result.url : "";
  if (typeof event.reason === "string") entry.reason = event.reason;
}

function recordFinished(meta, event) {
  meta.finishedEvent = true;
  meta.finishedCounts = event.counts && typeof event.counts === "object" ? event.counts : null;
  meta.costUsd = typeof event.costUsd === "number" ? event.costUsd : null;
}

function applyLogEvent(findings, meta, event) {
  const kind = event?.event;
  if (kind === "shift.resumed") meta.restarts += 1;
  if (ATTEMPT_EVENTS.has(kind)) recordAttempt(findings, event);
  if (TERMINAL_EVENTS.has(kind)) recordTerminal(findings, event, TERMINAL_EVENTS.get(kind));
  if (kind === "shift.finished") recordFinished(meta, event);
  if (kind === "shift.stopped") meta.stoppedEvent = true;
}

/** What the run log alone proves: terminal statuses, PR URLs, resumes, finish counts and cost. */
export function deriveFromLog(events) {
  const findings = {};
  const meta = { restarts: 0, finishedEvent: false, stoppedEvent: false, finishedCounts: null, costUsd: null };
  for (const event of events) applyLogEvent(findings, meta, event);
  return { findings, ...meta };
}

function loadLedger(stateDir, shiftId) {
  const ledger = readJson(join(stateDir, "ledger.json"));
  return ledger && ledger.shiftId === shiftId ? ledger : null;
}

function evidenceProof(entry) {
  const evidence = entry?.evidence;
  if (!evidence || typeof evidence !== "object") return null;
  return {
    diffStat: typeof evidence.diffStat === "string" ? evidence.diffStat : "",
    filesChanged: Array.isArray(evidence.filesChanged) ? evidence.filesChanged : []
  };
}

export function expectedPrsFrom(ledger, derived, prefix) {
  const out = [];
  if (ledger) {
    for (const item of ledger.queue ?? []) {
      const entry = ledger.findings?.[item.key] ?? {};
      if (entry.status !== PR_STATUS) continue;
      const url = entry.pr?.url ?? entry.result?.url ?? "";
      if (url) out.push({ key: item.key, url: String(url).trim(), branch: `${prefix}/${item.key}`, evidence: evidenceProof(entry) });
    }
    return out;
  }
  for (const [key, entry] of Object.entries(derived.findings)) {
    if (entry.status === PR_STATUS && entry.prUrl) out.push({ key, url: entry.prUrl.trim(), branch: `${prefix}/${key}` });
  }
  return out;
}

function unreviewedKeysFrom(ledger, derived) {
  if (ledger) {
    return (ledger.queue ?? []).map((item) => item.key).filter((key) => ledger.findings?.[key]?.status !== PR_STATUS);
  }
  return Object.entries(derived.findings)
    .filter(([, entry]) => entry.status && entry.status !== PR_STATUS)
    .map(([key]) => key);
}

/* ---------- the five checks ---------- */

export function checkLog(log, config) {
  if (!log.events.length) return { id: "log", status: "fail", detail: "run log has no parsable events", issues: ["no JSONL events"] };
  const issues = [];
  if (log.malformed > 0) issues.push(`${log.malformed} malformed JSONL line(s)`);
  if (hasSecret(log.raw, [config.sonar?.token])) issues.push("a configured secret or a token-shaped string appears in the run log");
  if (!log.events.some((event) => event.event === "shift.started")) issues.push("no shift.started event");
  if (issues.length) return { id: "log", status: "fail", detail: `${log.events.length} events; ${issues[0]}`, issues };
  return { id: "log", status: "ok", detail: `${log.events.length} events · 0 malformed · no secrets` };
}

function compareLedgerEntry(item, ledgerEntry, derived, issues) {
  const status = ledgerEntry.status;
  const logEntry = derived.findings[item.key];
  if (!logEntry || logEntry.status !== status) {
    issues.push(`${item.key}: ledger says ${status}, run log says ${logEntry?.status ?? "no terminal event"}`);
    return;
  }
  if (status !== PR_STATUS) return;
  const ledgerUrl = ledgerEntry.pr?.url ?? ledgerEntry.result?.url ?? "";
  if (logEntry.prUrl && ledgerUrl && logEntry.prUrl !== ledgerUrl) issues.push(`${item.key}: ledger PR ${ledgerUrl} ≠ log PR ${logEntry.prUrl}`);
}

function compareFinish(ledger, derived, ledgerCounts, issues) {
  if (derived.finishedEvent && !ledger.finishedAt) issues.push("run log says shift.finished but the ledger has no finishedAt");
  if (!derived.finishedEvent && ledger.finishedAt) issues.push("ledger has finishedAt but the run log has no shift.finished event");
  if (derived.finishedCounts) {
    for (const status of Object.keys(ledgerCounts)) {
      const logged = Number(derived.finishedCounts[status]) || 0;
      if (logged !== ledgerCounts[status]) issues.push(`shift.finished counts.${status}=${logged} ≠ ledger ${ledgerCounts[status]}`);
    }
  }
  if ((ledger.restarts ?? 0) !== derived.restarts) issues.push(`restarts: ledger ${ledger.restarts ?? 0} ≠ log shift.resumed ${derived.restarts}`);
  if (derived.costUsd != null && ledger.costUsd != null && Math.abs(Number(ledger.costUsd) - derived.costUsd) > 0.011) {
    issues.push(`cost: ledger $${Number(ledger.costUsd).toFixed(2)} ≠ log $${derived.costUsd.toFixed(2)}`);
  }
}

export function checkLedgerVsLog({ ledger, derived }) {
  if (!ledger) return { id: "ledger", status: "skip", detail: "no local ledger for this shift (log-only audit)" };
  const issues = [];
  const counts = { [PR_STATUS]: 0, skipped: 0, failed: 0, reverted: 0 };
  let unfinished = 0;
  for (const item of ledger.queue ?? []) {
    const entry = ledger.findings?.[item.key] ?? {};
    if (!Object.hasOwn(counts, entry.status)) {
      unfinished += 1;
      continue;
    }
    counts[entry.status] += 1;
    compareLedgerEntry(item, entry, derived, issues);
  }
  for (const [key, logEntry] of Object.entries(derived.findings)) {
    if (!logEntry.status) continue;
    const ledgerStatus = ledger.findings?.[key]?.status;
    if (ledgerStatus !== logEntry.status) issues.push(`${key}: log says ${logEntry.status}, ledger says ${ledgerStatus ?? "missing"}`);
  }
  compareFinish(ledger, derived, counts, issues);
  if (unfinished > 0 && ledger.finishedAt) issues.push(`${unfinished} queued finding(s) are not final although the ledger says finished`);
  if (issues.length) return { id: "ledger", status: "fail", detail: `${issues.length} ledger/log mismatch(es)`, issues };
  const state = ledger.finishedAt ? "finished" : "resumable (not finished)";
  const cost = Number.isFinite(Number(ledger.costUsd)) ? `$${Number(ledger.costUsd).toFixed(2)}` : "n/a";
  return { id: "ledger", status: "ok", detail: `${(ledger.queue ?? []).length} queued · counts match terminal events · ${cost} · ${state}` };
}

const escapeAttr = (value) => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function checkReportHtml(html, logSha, expected, issues) {
  const match = /Run log SHA-256: <code>([0-9a-f]{64})<\/code>/.exec(html);
  if (!match) issues.push("HTML report has no run-log SHA-256 fingerprint");
  else if (match[1] !== logSha) issues.push(`HTML fingerprint ${match[1].slice(0, 12)}… ≠ run log ${logSha.slice(0, 12)}…`);
  const cards = (html.match(/<li class="pr" data-key="/g) ?? []).length;
  if (cards !== expected.length) issues.push(`HTML has ${cards} PR card(s), expected ${expected.length}`);
  for (const pr of expected) {
    if (!html.includes(`href="${escapeAttr(pr.url)}"`)) issues.push(`HTML has no link for ${pr.url}`);
  }
}

function checkReportMarkdown(md, expected, issues) {
  for (const pr of expected) {
    if (!md.includes(`](${pr.url})`)) issues.push(`Markdown has no PR link for ${pr.url}`);
  }
}

export function checkReport({ runsDir, shiftId, logSha, expected, derived }) {
  const mdFile = join(runsDir, `${shiftId}.report.md`);
  const htmlFile = join(runsDir, `${shiftId}.report.html`);
  const hasMd = existsSync(mdFile);
  const hasHtml = existsSync(htmlFile);
  if (!hasMd && !hasHtml) {
    if (derived.finishedEvent || derived.stoppedEvent) {
      return { id: "report", status: "fail", detail: "report files are missing", issues: [`expected ${shiftId}.report.md and ${shiftId}.report.html in ${runsDir}`] };
    }
    return { id: "report", status: "skip", detail: "no report yet (shift still running)" };
  }
  const issues = [];
  if (!hasMd) issues.push(`missing ${shiftId}.report.md`);
  if (!hasHtml) issues.push(`missing ${shiftId}.report.html`);
  if (hasHtml) checkReportHtml(readFileSync(htmlFile, "utf8"), logSha, expected, issues);
  if (hasMd && expected.length) checkReportMarkdown(readFileSync(mdFile, "utf8"), expected, issues);
  if (issues.length) return { id: "report", status: "fail", detail: `${issues.length} report mismatch(es)`, issues };
  return { id: "report", status: "ok", detail: `HTML fingerprint matches run log (${logSha.slice(0, 12)}…) · ${expected.length} PR card(s) & links match` };
}

function parseCount(raw) {
  if (!raw) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && String(value) === raw ? value : null;
}

function countBefore(words, labels) {
  for (let i = 1; i < words.length; i += 1) {
    if (labels.includes(words[i])) return parseCount(words[i - 1]);
  }
  return null;
}

/** Parse git's diffstat summary ("2 files changed, 5 insertions(+), 1 deletion(-)") without regex backtracking. */
export function diffStatNumbers(stat) {
  const text = String(stat ?? "");
  const words = text.split(",").flatMap((part) => part.trim().split(" ")).filter(Boolean);
  const files = countBefore(words, ["file", "files"]);
  if (files === null) return null;
  const additions = countBefore(words, ["insertion(+)", "insertions(+)"]) ?? 0;
  const deletions = countBefore(words, ["deletion(-)", "deletions(-)"]) ?? 0;
  return { files, additions, deletions };
}

function compareGithubEvidence(pr, found, soft) {
  const expected = diffStatNumbers(pr.evidence?.diffStat);
  if (!expected || typeof found.changedFiles !== "number") return;
  const drift = [];
  if (found.changedFiles !== expected.files) drift.push(`files ${found.changedFiles} ≠ ${expected.files}`);
  if (typeof found.additions === "number" && found.additions !== expected.additions) drift.push(`+${found.additions} ≠ +${expected.additions}`);
  if (typeof found.deletions === "number" && found.deletions !== expected.deletions) drift.push(`-${found.deletions} ≠ -${expected.deletions}`);
  if (drift.length) soft.push(`${pr.url}: GitHub diff (${drift.join(", ")}) differs from the ledger evidence — branch changed after the shift?`);
}

function proofRuns(tests) {
  if (Array.isArray(tests.own)) return tests.own;
  if (Array.isArray(tests.suite)) return tests.suite;
  return null;
}

function checkTestsProof(item, entry, issues) {
  const tests = entry.tests;
  if (!tests) return;
  const runs = proofRuns(tests);
  if (runs) {
    if (runs.length < 3) issues.push(`${item.key}: only ${runs.length} proof test run(s) recorded, expected 3`);
    if (runs.some((run) => run?.passed !== true)) issues.push(`${item.key}: a proof test run did not pass`);
  }
  for (const group of ["related", "static"]) {
    if (Array.isArray(tests[group]) && tests[group].some((run) => run?.passed === false)) issues.push(`${item.key}: a ${group} check failed in the ledger`);
  }
}

function checkSonarProof(item, entry, issues) {
  const sonar = entry.sonar;
  if (!sonar) return;
  if (sonar.findingGone !== true) issues.push(`${item.key}: ledger sonar verdict says the finding is not gone`);
  if (sonar.gate !== "OK") issues.push(`${item.key}: ledger sonar quality gate is ${sonar.gate ?? "missing"}`);
  if (Array.isArray(sonar.newIssues) && sonar.newIssues.length > 0) issues.push(`${item.key}: ledger sonar verdict records ${sonar.newIssues.length} new issue(s)`);
}

function checkEvidenceFiles(item, evidence, issues) {
  const files = Array.isArray(evidence.filesChanged) ? evidence.filesChanged.filter((file) => typeof file === "string" && file) : [];
  if (!files.length) issues.push(`${item.key}: evidence lists no changed files`);
  if (!files.includes(item.file)) issues.push(`${item.key}: evidence filesChanged does not include ${item.file}`);
  const diff = typeof evidence.diff === "string" ? evidence.diff : "";
  if (!diff.trim()) {
    issues.push(`${item.key}: evidence has no diff`);
    return files;
  }
  if (!evidence.diffTruncated) {
    for (const file of files) if (!diff.includes(file)) issues.push(`${item.key}: evidence diff does not mention ${file}`);
  }
  return files;
}

function checkEvidenceStat(item, evidence, files, issues) {
  const expected = diffStatNumbers(evidence.diffStat);
  if (!expected) {
    issues.push(`${item.key}: evidence diffStat is missing or unparsable`);
    return;
  }
  if (files.length && expected.files !== files.length) issues.push(`${item.key}: diffStat says ${expected.files} file(s), filesChanged lists ${files.length}`);
}

function coverageMalformed(cov) {
  const badRange = typeof cov !== "object" || cov === null || !Number.isFinite(cov.linesPct) || cov.linesPct < 0 || cov.linesPct > 100;
  const badCounts = !Number.isFinite(cov?.linesHit) || !Number.isFinite(cov?.linesFound) || cov.linesHit > cov.linesFound;
  return badRange || badCounts;
}

function checkEvidenceShape(item, evidence, issues) {
  const files = checkEvidenceFiles(item, evidence, issues);
  checkEvidenceStat(item, evidence, files, issues);
  if (evidence.coverage != null && coverageMalformed(evidence.coverage)) issues.push(`${item.key}: evidence coverage is malformed`);
}

/** Deep proof check: every opened PR's ledger proof fields must be internally consistent. */
export function checkEvidence({ ledger }) {
  if (!ledger) return { id: "evidence", status: "skip", detail: "no local ledger for this shift (log-only audit)" };
  const issues = [];
  let verified = 0;
  let withDiff = 0;
  let legacy = 0;
  for (const item of ledger.queue ?? []) {
    const entry = ledger.findings?.[item.key] ?? {};
    if (entry.status !== PR_STATUS) continue;
    if (!entry.evidence && !entry.tests && !entry.sonar) {
      legacy += 1;
      continue;
    }
    verified += 1;
    if (entry.evidence) {
      withDiff += 1;
      checkEvidenceShape(item, entry.evidence, issues);
    }
    checkTestsProof(item, entry, issues);
    checkSonarProof(item, entry, issues);
  }
  if (verified === 0) return { id: "evidence", status: "skip", detail: legacy ? `legacy ledger: no per-PR proof fields on ${legacy} PR(s)` : "no opened PRs to verify" };
  if (issues.length) return { id: "evidence", status: "fail", detail: `${issues.length} proof problem(s) in the ledger`, issues };
  const legacyPart = legacy ? ` · ${legacy} legacy without proof` : "";
  return { id: "evidence", status: "ok", detail: `${verified} PR proof(s) consistent · ${withDiff} with captured diff evidence${legacyPart}` };
}

export function checkGithub(prs, config, expected) {
  if (!expected.length) return { id: "github", status: "ok", detail: "no PRs expected for this shift" };
  const byUrl = new Map((Array.isArray(prs) ? prs : []).map((pr) => [normalizeUrl(pr.url), pr]));
  const hard = [];
  const soft = [];
  for (const pr of expected) {
    const found = byUrl.get(normalizeUrl(pr.url));
    if (!found) {
      hard.push(`PR missing on ${config.github.repo}: ${pr.url} (${pr.key})`);
      continue;
    }
    if (found.headRefName !== pr.branch) hard.push(`${pr.url}: head branch is ${found.headRefName}, expected ${pr.branch}`);
    if (found.isDraft !== true || found.state !== "OPEN") {
      const draft = found.isDraft === true ? "draft" : "not draft";
      soft.push(`${pr.url}: now ${found.state} (${draft}) — changed by a human after the report`);
    }
    compareGithubEvidence(pr, found, soft);
  }
  if (hard.length) return { id: "github", status: "fail", detail: `${hard.length} PR problem(s) on ${config.github.repo}`, issues: [...hard, ...soft] };
  if (soft.length) return { id: "github", status: "warn", detail: `${expected.length} PR(s) verified; ${soft.length} changed since the shift`, issues: soft };
  return { id: "github", status: "ok", detail: `${expected.length} draft PR(s) open on ${config.github.repo} · head branches match ${config.scan.branchPrefix}/*` };
}

export function checkSonar(evidence, config, expected, unreviewed) {
  const prefix = config.scan.branchPrefix;
  const issues = [];
  const soft = [];
  const branches = new Map((evidence?.branches ?? []).map((branch) => [branch.key, branch]));
  for (const pr of expected) {
    const result = branches.get(pr.key);
    if (!result) {
      issues.push(`${pr.key}: no SonarQube result`);
      continue;
    }
    if (result.stillOpen) issues.push(`${pr.key}: finding is still open on branch ${prefix}/${pr.key}`);
    if (result.gate !== "OK") issues.push(`${pr.key}: quality gate on ${prefix}-gate/${pr.key} is ${result.gate}`);
  }
  const notes = [];
  const checked = Number(evidence?.mainChecked) || 0;
  const stillOpen = Array.isArray(evidence?.mainStillOpen) ? evidence.mainStillOpen : [];
  if (checked > 0) {
    notes.push(`${stillOpen.length}/${checked} non-PR finding(s) still open on main`);
    const missing = unreviewed.filter((key) => !stillOpen.includes(key));
    if (missing.length) soft.push(`${missing.length} non-PR finding(s) no longer open on main (fixed by a human?): ${missing.slice(0, 5).join(", ")}`);
  }
  const notesPart = notes.length ? ` · ${notes.join(" · ")}` : "";
  const summary = `${expected.length} finding(s) gone on ${prefix}/* branches · gates OK on ${prefix}-gate/*${notesPart}`;
  if (issues.length) return { id: "sonar", status: "fail", detail: `${issues.length} SonarQube problem(s)`, issues: [...issues, ...soft] };
  if (soft.length) return { id: "sonar", status: "warn", detail: summary, issues: soft };
  return { id: "sonar", status: "ok", detail: summary };
}

/* ---------- live probes (gh + SonarQube) ---------- */

async function fetchGithubPrs(config) {
  const { stdout } = await execFileAsync(
    "gh",
    ["pr", "list", "--repo", config.github.repo, "--state", "all", "--json", "url,number,state,isDraft,headRefName,baseRefName,changedFiles,additions,deletions", "--limit", "1000"],
    { maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }
  );
  return JSON.parse(stdout || "[]");
}

async function fetchSonarEvidence({ config, expected, unreviewed }) {
  const client = createSonarClient(config.sonar);
  const prefix = config.scan.branchPrefix;
  const branches = [];
  for (let i = 0; i < expected.length; i += 4) {
    const batch = expected.slice(i, i + 4);
    const settled = await Promise.all(
      batch.map(async (pr) => {
        const issues = await client.branchIssues(`${prefix}/${pr.key}`);
        const gate = await client.qualityGate({ branch: `${prefix}-gate/${pr.key}` });
        return { key: pr.key, stillOpen: issues.some((issue) => issue.key === pr.key), gate: gate.status };
      })
    );
    branches.push(...settled);
  }
  let mainStillOpen = [];
  if (unreviewed.length) {
    const main = await client.openIssues(config.sonar.rules);
    const openKeys = new Set(main.map((issue) => issue.key));
    mainStillOpen = unreviewed.filter((key) => openKeys.has(key));
  }
  return { branches, mainChecked: unreviewed.length, mainStillOpen };
}

export function createAuditProbes() {
  return { github: fetchGithubPrs, sonar: fetchSonarEvidence };
}

const failedCheck = (id, error) => ({
  id,
  status: "fail",
  detail: `${id} check failed: ${firstLine(error?.message ?? error)}`,
  issues: [String(error?.message ?? error).slice(0, 400)]
});

async function runGithubCheck(probe, config, expected, offline) {
  if (offline) return { id: "github", status: "skip", detail: "offline: GitHub PR check skipped" };
  if (!probe) return { id: "github", status: "skip", detail: "no GitHub probe" };
  try {
    return checkGithub(await probe(config), config, expected);
  } catch (error) {
    return failedCheck("github", error);
  }
}

async function runSonarCheck(probe, config, expected, unreviewed, offline) {
  if (offline) return { id: "sonar", status: "skip", detail: "offline: SonarQube check skipped" };
  if (!probe) return { id: "sonar", status: "skip", detail: "no SonarQube probe" };
  if (!expected.length && !unreviewed.length) return { id: "sonar", status: "ok", detail: "nothing to verify on SonarQube" };
  try {
    return checkSonar(await probe({ config, expected, unreviewed }), config, expected, unreviewed);
  } catch (error) {
    return failedCheck("sonar", error);
  }
}

/**
 * Read-only integrity audit of one shift: run log ↔ ledger ↔ written report ↔ GitHub draft PRs ↔
 * SonarQube branches and quality gates. Works for a live/current shift (full ledger cross-check) and
 * for archived shifts from their committed log + report (log-only derivations).
 */
export async function runAudit(config, { shiftId, offline = false, probes = {}, project } = {}) {
  const shift = shiftId ?? latestShift(config.runsDir);
  if (!shift) throw new Error(`no run logs found in ${config.runsDir}`);
  const file = join(config.runsDir, `${shift}.jsonl`);
  if (!existsSync(file)) throw new Error(`no run log for shift ${shift} in ${config.runsDir}`);
  const log = readLogStrict(file);
  const derived = deriveFromLog(log.events);
  const ledger = loadLedger(config.stateDir, shift);
  const logSha = createHash("sha256").update(log.raw).digest("hex");
  const expected = expectedPrsFrom(ledger, derived, config.scan.branchPrefix);
  const unreviewed = unreviewedKeysFrom(ledger, derived);
  const activeProbes = { ...createAuditProbes(), ...probes };
  const checks = [
    checkLog(log, config),
    checkLedgerVsLog({ ledger, derived }),
    checkReport({ runsDir: config.runsDir, shiftId: shift, logSha, expected, derived }),
    checkEvidence({ ledger }),
    await runGithubCheck(activeProbes.github, config, expected, offline),
    await runSonarCheck(activeProbes.sonar, config, expected, unreviewed, offline)
  ];
  const failed = statusCounts(checks, "fail");
  return {
    project: project ?? "",
    shiftId: shift,
    logSha256: logSha,
    ok: failed === 0,
    passed: statusCounts(checks, "ok"),
    warned: statusCounts(checks, "warn"),
    failed,
    skipped: statusCounts(checks, "skip"),
    expectedPrs: expected.length,
    checks
  };
}

const MARKS = { ok: "✓", warn: "!", fail: "✗", skip: "–" };
const MAX_ISSUES = 8;

/** Shift ids that have a run log in runs/, newest first. */
export function listShiftIds(runsDir) {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => name.slice(0, -".jsonl".length))
    .sort()
    .reverse();
}

export function readAttestation(runsDir, shiftId) {
  const file = join(runsDir, `${shiftId}.audit.json`);
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/** Machine-readable record of one audit run, stored as runs/<shiftId>.audit.json. */
export function attestationFor(report) {
  return {
    schema: 1,
    project: report.project ?? "",
    shiftId: report.shiftId,
    logSha256: report.logSha256,
    auditedAt: new Date().toISOString(),
    ok: report.ok === true,
    passed: report.passed,
    warned: report.warned,
    failed: report.failed,
    skipped: report.skipped,
    expectedPrs: report.expectedPrs,
    checks: report.checks
  };
}

export function writeAttestation(config, report) {
  const attestation = attestationFor(report);
  const file = join(config.runsDir, `${report.shiftId}.audit.json`);
  writeFileSync(file, `${JSON.stringify(attestation, null, 2)}\n`);
  return { file, attestation };
}

/** Put the latest verdict into a report footer (replacing the placeholder or an older seal). */
export function applyAuditSeal(html, attestation) {
  const block = auditSealHtml(attestation);
  const pattern = /<p class="audit-seal" id="audit-seal">[\s\S]*?<\/p>/;
  if (pattern.test(html)) return html.replace(pattern, block);
  return html.replace("</footer>", `${block}\n</footer>`);
}

export function sealShiftReport(config, report) {
  const { file, attestation } = writeAttestation(config, report);
  const htmlFile = join(config.runsDir, `${report.shiftId}.report.html`);
  let htmlPatched = false;
  if (existsSync(htmlFile)) {
    const html = readFileSync(htmlFile, "utf8");
    writeFileSync(htmlFile, applyAuditSeal(html, attestation));
    htmlPatched = true;
  }
  return { attestationFile: file, htmlFile, htmlPatched };
}

/** Audit every shift in runs/, newest first. */
export async function runAuditAll(config, { offline = false, probes = {}, project } = {}) {
  const reports = [];
  for (const shiftId of listShiftIds(config.runsDir)) {
    reports.push(await runAudit(config, { shiftId, offline, probes, project }));
  }
  const failed = reports.filter((report) => !report.ok).length;
  return {
    project: project ?? "",
    offline,
    ok: failed === 0,
    count: reports.length,
    passedShifts: reports.length - failed,
    failedShifts: failed,
    reports
  };
}

function auditCounts(report) {
  const parts = [`${report.passed} passed`];
  if (report.warned) parts.push(`${report.warned} warning${report.warned === 1 ? "" : "s"}`);
  if (report.failed) parts.push(`${report.failed} failed`);
  if (report.skipped) parts.push(`${report.skipped} skipped`);
  return parts.join(", ");
}

export function renderAuditAll(bundle) {
  const pluralShifts = bundle.count === 1 ? "" : "s";
  const heading = bundle.project ? `${bundle.project} audit — ${bundle.count} shift${pluralShifts}` : `Audit — ${bundle.count} shift${pluralShifts}`;
  const lines = [heading];
  for (const report of bundle.reports) {
    const mark = report.ok ? "PASS" : "FAIL";
    lines.push(`${mark}  ${report.shiftId} · ${auditCounts(report)}`);
    if (!report.ok) {
      for (const check of report.checks.filter((item) => item.status === "fail")) lines.push(`        ✗ ${check.id}: ${check.detail}`);
    }
  }
  lines.push(`${bundle.passedShifts} of ${bundle.count} shift${pluralShifts} passed`);
  return lines.join("\n");
}

export function renderAudit(report) {
  const projectPart = report.project ? ` (${report.project})` : "";
  const title = `Audit ${report.shiftId}${projectPart}`;
  const lines = [title];
  for (const check of report.checks) {
    lines.push(`${MARKS[check.status] ?? "?"} ${check.id.padEnd(7)} ${check.detail}`);
    const issues = Array.isArray(check.issues) ? check.issues : [];
    for (const issue of issues.slice(0, MAX_ISSUES)) lines.push(`          - ${issue}`);
    if (issues.length > MAX_ISSUES) lines.push(`          … and ${issues.length - MAX_ISSUES} more`);
  }
  const parts = [`${report.passed} passed`];
  if (report.warned) parts.push(`${report.warned} warning${report.warned === 1 ? "" : "s"}`);
  if (report.failed) parts.push(`${report.failed} failed`);
  if (report.skipped) parts.push(`${report.skipped} skipped`);
  lines.push(`${report.ok ? "PASS" : "FAIL"} — ${parts.join(", ")}`);
  return lines.join("\n");
}
