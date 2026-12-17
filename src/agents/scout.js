import { createSonarClient } from "../sonar.js";

/**
 * Scout: pulls swallowed-error findings from SonarQube and ranks them by blast radius, so the
 * night is spent on the errors that can hurt users first (auth, data, notifications), not logging.
 */

const BLAST_RADIUS = [
  { pattern: /auth|login|password|2fa|token|session|api-?key/i, weight: 50, reason: "auth" },
  { pattern: /database|db|migration|model\/|knex|sql|backup/i, weight: 40, reason: "data" },
  { pattern: /notification|smtp|webhook|send/i, weight: 30, reason: "notifications" },
  { pattern: /monitor|heartbeat|uptime|maintenance|status/i, weight: 25, reason: "monitoring" },
  { pattern: /socket|router|api|server\.js/i, weight: 15, reason: "request path" },
  { pattern: /logger|logging|(^|\/)log\.|analytics|metric|prometheus|cache/i, weight: -10, reason: "low impact" }
];

const RULE_WEIGHT = { S2486: 20, S108: 15, S4822: 25, S6544: 25 };

export function rankFinding(issue) {
  const file = issue.component.split(":").slice(1).join(":");
  const rule = issue.rule.split(":")[1];
  let score = RULE_WEIGHT[rule] ?? 10;
  const reasons = [];
  for (const { pattern, weight, reason } of BLAST_RADIUS) {
    if (pattern.test(file)) {
      score += weight;
      reasons.push(reason);
    }
  }
  return {
    key: issue.key,
    rule: issue.rule,
    file,
    line: issue.line ?? issue.textRange?.startLine ?? null,
    message: issue.message,
    score,
    reasons
  };
}

export function rankFindings(issues, maxFindings = 0) {
  const ranked = issues.map(rankFinding).sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
  return maxFindings > 0 ? ranked.slice(0, maxFindings) : ranked;
}

export async function scout(config) {
  const client = createSonarClient(config.sonar);
  const issues = await client.openIssues(config.sonar.rules);
  return rankFindings(issues, config.maxFindings);
}
