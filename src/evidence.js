/** Largest diff stored in the ledger per finding (characters); the full diff stays on GitHub. */
export const MAX_DIFF_CHARS = 12_000;

/** Keep the start of a diff and remember that it was shortened. */
export function capDiff(diff, max = MAX_DIFF_CHARS) {
  const text = typeof diff === "string" ? diff : "";
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

/** Line coverage totals from an lcov report (LF/LH records summed; null when absent or empty). */
export function parseLcov(text) {
  if (typeof text !== "string" || !text) return null;
  let found = 0;
  let hit = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("LF:")) found += Number(line.slice(3)) || 0;
    else if (line.startsWith("LH:")) hit += Number(line.slice(3)) || 0;
  }
  if (found <= 0) return null;
  return { linesPct: Math.round((hit / found) * 1000) / 10, linesHit: hit, linesFound: found };
}

/** The evidence block kept in the ledger: what changed, how much, and how well the lines were covered. */
export function buildEvidence({ diff, diffStat, filesChanged, lcovText, extra = {} }) {
  const capped = capDiff(diff);
  return {
    diff: capped.text,
    diffTruncated: capped.truncated,
    diffStat: typeof diffStat === "string" ? diffStat.trim() : "",
    filesChanged: Array.isArray(filesChanged) ? filesChanged.filter((file) => typeof file === "string") : [],
    coverage: parseLcov(lcovText),
    capturedAt: new Date().toISOString(),
    ...extra
  };
}

/** Deterministic sample evidence for stub mode, so pipelines and reports can be exercised offline. */
export function stubEvidence(finding, before, after) {
  const file = finding.file ?? "file.js";
  const line = Number(finding.line) || 1;
  const diff = [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${line},1 +${line},2 @@`,
    `-  ${before}`,
    `+  ${after[0]}`,
    `+  ${after[1]}`,
    ""
  ].join("\n");
  return buildEvidence({
    diff,
    diffStat: `1 file changed, 2 insertions(+), 1 deletion(-)`,
    filesChanged: [file],
    lcovText: "LF:10\nLH:9\n",
    extra: { stub: true }
  });
}
