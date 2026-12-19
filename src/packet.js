/**
 * Review packets: one concise, reviewer-ready note per draft PR, built only from the ledger
 * (finding, strategy, proof tests, SonarQube verdict, captured diff). Markdown so it can be
 * pasted into a PR comment, an issue, or a hand-off doc.
 */

const inline = (value) => String(value ?? "").replaceAll(/\s+/g, " ").trim();
const fenced = (value) => "`" + String(value ?? "").replaceAll("`", "'") + "`";

function proofFileFor(project, key) {
  if (project.unit === "target") return `test/nit/${key}.pin.test.js`;
  return `test/backend-test/swirl/${key}.test.js`;
}

function localCommandFor(project, proofFile) {
  if (project.unit === "target") return `npx vitest run ${proofFile}`;
  return `TEST_BACKEND=1 node --import=tsx --import=./test/setup.ts --test ${proofFile}`;
}

function prLinkLabel(url) {
  const match = /\/pull\/(\d+)/.exec(url);
  if (match) return `#${match[1]}`;
  return "PR link";
}

/** Structured packet for one opened PR (throws if the key is unknown or has no PR). */
export function buildReviewPacket(project, ledger, key, { branchPrefix = "shift" } = {}) {
  const item = (ledger.queue ?? []).find((entry) => entry.key === key);
  if (!item) throw new Error(`unknown key ${key}: not in the current shift queue`);
  const entry = ledger.findings?.[key] ?? {};
  if (entry.status !== "pr_opened") {
    throw new Error(`${key} is ${entry.status ?? "unfinished"}; review packets exist for pr_opened entries`);
  }
  const prUrl = entry.pr?.url ?? entry.result?.url ?? "";
  return {
    project: project.name,
    unit: project.unit,
    shiftId: ledger.shiftId,
    key,
    file: item.file ?? "",
    line: item.line ?? null,
    rule: item.rule ?? "",
    message: item.message ?? "",
    complexity: item.complexity ?? null,
    allowed: item.allowed ?? null,
    reasons: Array.isArray(item.reasons) ? item.reasons : [],
    branch: `${branchPrefix}/${key}`,
    status: entry.status,
    attempts: entry.attempts ?? 0,
    strategy: entry.strategy ?? "",
    summary: entry.summary ?? "",
    costUsd: Number(entry.costUsd) || 0,
    prUrl,
    proofFile: proofFileFor(project, key),
    evidence: entry.evidence ?? null,
    tests: entry.tests ?? null,
    sonar: entry.sonar ?? null,
    rejections: Array.isArray(entry.rejections) ? entry.rejections : [],
    retryHistory: Array.isArray(entry.retryHistory) ? entry.retryHistory : []
  };
}

/** Every pr_opened entry in queue order. */
export function collectReviewPackets(project, ledger, { branchPrefix = "shift" } = {}) {
  const keys = (ledger.queue ?? []).filter((item) => ledger.findings?.[item.key]?.status === "pr_opened").map((item) => item.key);
  return keys.map((key) => buildReviewPacket(project, ledger, key, { branchPrefix }));
}

function packetContextLines(packet) {
  const loc = `${packet.file}:${packet.line ?? "?"}`;
  const prPart = packet.prUrl ? `[${prLinkLabel(packet.prUrl)}](${packet.prUrl})` : "(no link)";
  const lines = [
    `# Review packet — ${fenced(loc)}`,
    "",
    `**${packet.project}** · shift ${fenced(packet.shiftId)} · PR ${prPart} · branch ${fenced(packet.branch)}`,
    "",
    `> ${inline(packet.message)}`,
    "",
    `- **Rule:** ${fenced(packet.rule || "n/a")}`,
    `- **Location:** ${fenced(loc)}`
  ];
  if (packet.complexity != null) lines.push(`- **Complexity before:** ${packet.complexity} (allowed ≤ ${packet.allowed ?? 15})`);
  if (packet.reasons.length) lines.push(`- **Ranked because:** ${inline(packet.reasons.join(", "))}`);
  return lines;
}

function proofRuns(tests) {
  if (Array.isArray(tests.own)) return tests.own;
  if (Array.isArray(tests.suite)) return tests.suite;
  return null;
}

function testProofLines(packet) {
  const lines = [];
  const tests = packet.tests ?? {};
  const own = proofRuns(tests);
  const label = packet.unit === "target" ? "Full suite incl. pins" : "New proof test";
  if (own) {
    const green = own.filter((run) => run?.passed === true).length;
    const cases = own[0]?.tests != null ? ` (${own[0].tests} test(s) each)` : "";
    lines.push(`- **${label}** ${fenced(packet.proofFile)}: ${green}/${own.length} green runs${cases}.`);
  } else {
    lines.push(`- **${label}:** ${fenced(packet.proofFile)} (run counts not recorded in this ledger).`);
  }
  if (tests.pinCases != null) lines.push(`- **Characterization cases pinned before refactoring:** ${tests.pinCases}.`);
  if (Array.isArray(tests.related) && tests.related.length) {
    const parts = tests.related.map((run) => `${fenced(run.file)} ${run.passed ? "pass" : "FAIL"}`);
    lines.push(`- **Related existing tests:** ${parts.join(", ")}.`);
  }
  if (Array.isArray(tests.static) && tests.static.length) {
    const parts = tests.static.map((run) => `${run.name} ${run.passed ? "✓" : "✗"}`);
    lines.push(`- **Static checks:** ${parts.join(", ")}.`);
  }
  return lines;
}

function sonarProofLines(packet) {
  const sonar = packet.sonar;
  if (!sonar) return ["- **SonarQube:** verdict not recorded in this ledger."];
  const before = sonar.targetBefore ?? sonar.complexityBefore ?? "?";
  const after = sonar.targetAfter ?? sonar.complexityAfter ?? "?";
  const newIssues = Array.isArray(sonar.newIssues) ? sonar.newIssues.length : 0;
  const analysis = sonar.dashboard ? ` ([analysis](${sonar.dashboard}))` : "";
  const verdict = sonar.findingGone === true ? "gone" : "still open";
  return [`- **SonarQube:** finding ${verdict} (${before} → ${after}), ${newIssues} new issue(s), quality gate **${sonar.gate ?? "?"}**${analysis}.`];
}

function evidenceLines(packet) {
  const evidence = packet.evidence;
  const lines = [];
  if (evidence?.coverage) {
    const cov = evidence.coverage;
    lines.push(`- **Coverage of changed lines:** ${cov.linesPct}% (${cov.linesHit}/${cov.linesFound} lines).`);
  } else if (!evidence) {
    lines.push("- **Captured evidence:** not recorded in this ledger (older shift).");
  }
  const retries = packet.retryHistory.length ? ` · ${packet.retryHistory.length} earlier retry cycle(s)` : "";
  lines.push(`- **Attempts in this cycle:** ${packet.attempts}${retries}.`);
  for (const rejection of packet.rejections) {
    lines.push(`  - attempt ${rejection.attempt ?? "?"} · ${rejection.stage ?? "?"}: ${inline(rejection.reason)}`);
  }
  return lines;
}

function diffSection(packet) {
  const evidence = packet.evidence;
  const lines = ["", "## Captured diff", ""];
  if (!evidence?.diff) {
    const target = packet.prUrl ? `: ${packet.prUrl}` : ".";
    lines.push(`No captured diff in this ledger. Review the full diff on GitHub${target}`);
    return lines;
  }
  lines.push(`Diffstat: ${fenced(inline(evidence.diffStat || "n/a"))}`, "", "```diff", String(evidence.diff).trimEnd(), "```");
  if (evidence.diffTruncated) lines.push("", "_Diff excerpt truncated in the ledger; see the PR for the full diff._");
  return lines;
}

function checklistLines(packet) {
  const loc = fenced(packet.file);
  const items = packet.unit === "target"
    ? [
        `- [ ] Read the pins in ${fenced(packet.proofFile)} first — they are the behaviour contract.`,
        "- [ ] Confirm the refactor preserves output, side effects, ordering and exceptions.",
        `- [ ] Confirm only ${loc} changed and the pins are untouched.`,
        `- [ ] Confirm every extracted helper is under the complexity limit (≤ ${packet.allowed ?? 15}) and the gate is green.`
      ]
    : [
        `- [ ] Confirm the new behaviour matches what callers expect (strategy: ${fenced(packet.strategy || "?")}).`,
        "- [ ] Check the proof test fails without the fix and passes with it.",
        `- [ ] Confirm only ${loc} and ${fenced(packet.proofFile)} changed (diff guard enforced this).`,
        "- [ ] Confirm the SonarQube finding is gone, nothing new appeared, and the quality gate passed."
      ];
  items.push(`- [ ] Re-run the proof locally: ${fenced(localCommandFor(packet, packet.proofFile))}.`);
  return items;
}

/** Render one review packet as Markdown. */
export function renderReviewPacket(packet) {
  const changed = packet.summary ? inline(packet.summary) : "See the captured diff on the PR.";
  const lines = [...packetContextLines(packet), "", "## What changed", ""];
  if (packet.strategy) lines.push(`- **Strategy:** ${fenced(packet.strategy)}`);
  lines.push(`- **Summary:** ${changed}`);
  if (packet.costUsd) lines.push(`- **Recorded spend:** $${packet.costUsd.toFixed(2)}`);
  lines.push(
    "",
    "## Proof",
    "",
    ...testProofLines(packet),
    ...sonarProofLines(packet),
    ...evidenceLines(packet),
    ...diffSection(packet),
    "",
    "## Reviewer checklist",
    "",
    ...checklistLines(packet)
  );
  return `${lines.join("\n")}\n`;
}

/** Render all packets as one Markdown document with an index. */
export function renderPacketBundle(project, ledger, packets, { now = new Date() } = {}) {
  const lines = [`# ${project.name} review packets — ${ledger.shiftId}`, "", `${packets.length} draft PR(s) ready for review · compiled ${now.toISOString()}`, ""];
  for (const packet of packets) {
    const loc = fenced(packet.file + ":" + (packet.line ?? "?"));
    lines.push(`- [${loc}](#packet-${packet.key})`);
  }
  lines.push("");
  for (const packet of packets) {
    lines.push(`<a id="packet-${packet.key}"></a>`, "", renderReviewPacket(packet).trimEnd(), "", "---", "");
  }
  return lines.join("\n");
}
