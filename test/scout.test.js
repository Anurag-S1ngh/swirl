import { test } from "node:test";
import assert from "node:assert/strict";
import { rankFinding, rankFindings } from "../src/agents/scout.js";

let nextKey = 0;
function issue(overrides = {}) {
  nextKey += 1;
  return {
    key: `issue-${nextKey}`,
    rule: "javascript:S2486",
    component: "org_proj:server/util/format.js",
    message: "Handle this exception or explain why it is ignored.",
    ...overrides
  };
}

test("rankFinding extracts file after the project prefix, rule, key, message, and line", () => {
  const ranked = rankFinding(
    issue({
      key: "AaKEZ_Qd8317JwBQXsGC",
      rule: "javascript:S2486",
      component: "org_proj:server/model/monitor.js",
      line: 1359,
      message: "Handle this exception, don't catch it at all, or explain in a comment why it is ignored."
    })
  );
  assert.deepEqual(ranked, {
    key: "AaKEZ_Qd8317JwBQXsGC",
    rule: "javascript:S2486",
    file: "server/model/monitor.js",
    line: 1359,
    message: "Handle this exception, don't catch it at all, or explain in a comment why it is ignored.",
    score: 85,
    reasons: ["data", "monitoring"]
  });
});

test("rankFinding handles component paths that themselves contain colons", () => {
  const ranked = rankFinding(issue({ component: "org_proj:server/odd:dir/file.js" }));
  assert.equal(ranked.file, "server/odd:dir/file.js");
  assert.equal(ranked.rule, "javascript:S2486");
  assert.equal(ranked.score, 20);
  assert.deepEqual(ranked.reasons, []);
});

test("rankFinding derives the rule from the language prefix and defaults unknown rules to weight 10", () => {
  // S2486 + file with no blast-radius match = 20.
  const s2486 = rankFinding(issue({ rule: "javascript:S2486", component: "org_proj:server/util/format.js" }));
  assert.equal(s2486.score, 20);
  assert.deepEqual(s2486.reasons, []);

  // Same rule in TypeScript gets the same weight.
  const ts = rankFinding(issue({ rule: "typescript:S2486", component: "org_proj:client/util/format.ts" }));
  assert.equal(ts.score, 20);

  // unknown rule falls back to 10.
  const unknown = rankFinding(issue({ rule: "javascript:S9999", component: "org_proj:server/util/format.js" }));
  assert.equal(unknown.score, 10);
  assert.deepEqual(unknown.reasons, []);

  // A rule with no language prefix has no rule id -> default weight; a component with no colon -> empty file.
  const bare = rankFinding({ key: "bare", rule: "S2486", component: "server/auth/session.js", message: "m" });
  assert.equal(bare.rule, "S2486");
  assert.equal(bare.file, "");
  assert.equal(bare.score, 10);
  assert.deepEqual(bare.reasons, []);
});

test("auth paths outrank logging paths", () => {
  const auth = issue({ key: "auth", component: "org_proj:server/auth/session.js" });
  const logging = issue({ key: "logging", component: "org_proj:server/lib/logging.js" });

  const ranked = rankFindings([logging, auth]);
  assert.deepEqual(ranked.map((f) => f.key), ["auth", "logging"]);

  assert.equal(ranked[0].file, "server/auth/session.js");
  assert.equal(ranked[0].score, 70, "S2486 (20) + auth (50)");
  assert.deepEqual(ranked[0].reasons, ["auth"]);

  assert.equal(ranked[1].file, "server/lib/logging.js");
  assert.equal(ranked[1].score, 10, "S2486 (20) + low impact (-10)");
  assert.deepEqual(ranked[1].reasons, ["low impact"]);
});

test("login paths are scored as auth even though 'login' also contains 'log'", () => {
  const login = rankFinding(issue({ key: "login", component: "org_proj:server/auth/login.js" }));
  const logging = rankFinding(issue({ key: "logging", component: "org_proj:server/lib/logging.js" }));
  assert.equal(login.file, "server/auth/login.js");
  // S2486 (20) + auth (50); "login" must not count as a low-impact logging file.
  assert.equal(login.score, 70);
  assert.deepEqual(login.reasons, ["auth"]);
  assert.equal(logging.score, 10);
  assert.ok(login.score > logging.score, "auth/login must still outrank logging");

  const ranked = rankFindings([
    issue({ key: "logging", component: "org_proj:server/lib/logging.js" }),
    issue({ key: "login", component: "org_proj:server/auth/login.js" })
  ]);
  assert.deepEqual(ranked.map((f) => f.key), ["login", "logging"]);
});

test("blast-radius categories stack their weights and report reasons in pattern order", () => {
  // data (40) + monitoring (25) on S2486 (20).
  const monitor = rankFinding(issue({ component: "org_proj:server/model/monitor.js" }));
  assert.equal(monitor.score, 85);
  assert.deepEqual(monitor.reasons, ["data", "monitoring"]);

  // auth (50) + request path (15) on S2486 (20).
  const sessionApi = rankFinding(issue({ component: "org_proj:server/api/session_store.js" }));
  assert.equal(sessionApi.score, 85);
  assert.deepEqual(sessionApi.reasons, ["auth", "request path"]);

  // notifications (30) on S2486 (20).
  const notify = rankFinding(issue({ component: "org_proj:server/notifications/email.js" }));
  assert.equal(notify.score, 50);
  assert.deepEqual(notify.reasons, ["notifications"]);

  // database.js matches the data pattern once; a single regex adds its weight once.
  const db = rankFinding(issue({ rule: "javascript:S108", component: "org_proj:server/database.js" }));
  assert.equal(db.score, 55, "S108 (15) + data (40)");
  assert.deepEqual(db.reasons, ["data"]);

  // cache/analytics match low impact only.
  const cache = rankFinding(issue({ rule: "javascript:S2486", component: "org_proj:server/util/cache.js" }));
  assert.equal(cache.score, 10);
  assert.deepEqual(cache.reasons, ["low impact"]);

  // webhook -> notifications; send -> notifications.
  const webhook = rankFinding(issue({ rule: "javascript:S2486", component: "org_proj:server/webhook.js" }));
  assert.equal(webhook.score, 50);
  assert.deepEqual(webhook.reasons, ["notifications"]);
});

test("S4822 carries weight 25, five more than S2486, so it wins on the same file", () => {
  const s4822 = rankFinding(issue({ key: "s4822", rule: "javascript:S4822", component: "org_proj:server/notifications/email.js" }));
  const s2486 = rankFinding(issue({ key: "s2486", rule: "javascript:S2486", component: "org_proj:server/notifications/email.js" }));

  assert.equal(s4822.score, 55, "S4822 (25) + notifications (30)");
  assert.equal(s2486.score, 50, "S2486 (20) + notifications (30)");
  assert.equal(s4822.score - s2486.score, 5);
  assert.deepEqual(s4822.reasons, ["notifications"]);

  const ranked = rankFindings([
    issue({ key: "s2486", rule: "javascript:S2486", component: "org_proj:server/notifications/email.js" }),
    issue({ key: "s4822", rule: "javascript:S4822", component: "org_proj:server/notifications/email.js" })
  ]);
  assert.deepEqual(ranked.map((f) => f.key), ["s4822", "s2486"]);

  // S4822 also applies to TypeScript rules; S108 = 15 and S6544 = 25.
  const noMatch = (rule) => rankFinding(issue({ rule, component: "org_proj:server/util/format.js" })).score;
  assert.equal(noMatch("typescript:S4822"), 25);
  assert.equal(noMatch("javascript:S108"), 15);
  assert.equal(noMatch("javascript:S6544"), 25);
  const socket = rankFinding(issue({ rule: "javascript:S6544", component: "org_proj:server/socket/handler.js" }));
  assert.equal(socket.score, 40, "S6544 (25) + request path (15)");
  assert.deepEqual(socket.reasons, ["request path"]);
});

test("line comes from textRange.startLine when line is absent, and line wins when both exist", () => {
  const fromRange = rankFinding(
    issue({ component: "org_proj:server/database.js", textRange: { startLine: 42, endLine: 44, startOffset: 100, endOffset: 120 } })
  );
  assert.equal(fromRange.line, 42);

  const explicitWins = rankFinding(
    issue({ component: "org_proj:server/database.js", line: 7, textRange: { startLine: 42, endLine: 44 } })
  );
  assert.equal(explicitWins.line, 7);

  const zeroLine = rankFinding(issue({ line: 0, textRange: { startLine: 42 } }));
  assert.equal(zeroLine.line, 0, "an explicit line of 0 must not fall through to textRange");

  const noLine = rankFinding(issue({ component: "org_proj:server/database.js" }));
  assert.equal(noLine.line, null);

  const emptyRange = rankFinding(issue({ textRange: {} }));
  assert.equal(emptyRange.line, null);
});

test("maxFindings caps the ranked list to the top N without touching the input", () => {
  const inputs = [
    issue({ key: "low", component: "org_proj:server/lib/logging.js" }), // 10
    issue({ key: "mid", component: "org_proj:server/database.js" }), // 60
    issue({ key: "top", component: "org_proj:server/auth/session.js" }), // 70
    issue({ key: "mid2", component: "org_proj:server/notifications/email.js" }), // 50
    issue({ key: "mid3", component: "org_proj:server/model/monitor.js" }) // 85
  ];
  const originalOrder = inputs.map((i) => i.key);

  assert.deepEqual(rankFindings([...inputs]).map((f) => f.key), ["mid3", "top", "mid", "mid2", "low"]);
  assert.deepEqual(rankFindings([...inputs], 0).map((f) => f.key), ["mid3", "top", "mid", "mid2", "low"], "0 means no cap");
  assert.deepEqual(rankFindings([...inputs], 3).map((f) => f.key), ["mid3", "top", "mid"]);
  assert.deepEqual(rankFindings([...inputs], 1).map((f) => f.key), ["mid3"]);
  assert.deepEqual(rankFindings([...inputs], 99).map((f) => f.key), ["mid3", "top", "mid", "mid2", "low"], "cap above length keeps all");
  assert.deepEqual(rankFindings([], 5), []);
  assert.deepEqual(inputs.map((i) => i.key), originalOrder, "rankFindings must not mutate or reorder the input array");
});

test("ties break by file path, then line number, then original input order", () => {
  const ranked = rankFindings([
    issue({ key: "beta-30", component: "org_proj:server/util/beta.js", line: 30 }),
    issue({ key: "alpha-20", component: "org_proj:server/util/alpha.js", line: 20 }),
    issue({ key: "beta-5", component: "org_proj:server/util/beta.js", line: 5 }),
    issue({ key: "alpha-null", component: "org_proj:server/util/alpha.js" }),
    issue({ key: "alpha-10", component: "org_proj:server/util/alpha.js", line: 10 })
  ]);
  // All score 20 (S2486 only). File ascending, then line ascending with missing line treated as 0.
  assert.deepEqual(
    ranked.map((f) => f.key),
    ["alpha-null", "alpha-10", "alpha-20", "beta-5", "beta-30"]
  );
  assert.ok(ranked.every((f) => f.score === 20));

  // textRange-derived lines participate in the same tie-break.
  const withRanges = rankFindings([
    issue({ key: "range-50", component: "org_proj:server/util/alpha.js", textRange: { startLine: 50 } }),
    issue({ key: "explicit-12", component: "org_proj:server/util/alpha.js", line: 12 }),
    issue({ key: "range-null", component: "org_proj:server/util/alpha.js", textRange: {} })
  ]);
  assert.deepEqual(withRanges.map((f) => f.key), ["range-null", "explicit-12", "range-50"]);

  // Fully tied entries (same score, file, and line) keep their input order.
  const stable = rankFindings([
    issue({ key: "first", component: "org_proj:server/util/alpha.js", line: 9 }),
    issue({ key: "second", component: "org_proj:server/util/alpha.js", line: 9 }),
    issue({ key: "third", component: "org_proj:server/util/alpha.js", line: 9 })
  ]);
  assert.deepEqual(stable.map((f) => f.key), ["first", "second", "third"]);

  // The file tie-break compares locale strings, not rule weight: equal scores only.
  const mixed = rankFindings([
    issue({ key: "b-high", rule: "javascript:S108", component: "org_proj:server/util/beta.js", line: 99 }), // 15
    issue({ key: "a-low", rule: "javascript:S108", component: "org_proj:server/util/alpha.js", line: 1 }) // 15
  ]);
  assert.deepEqual(mixed.map((f) => f.key), ["a-low", "b-high"]);
});
