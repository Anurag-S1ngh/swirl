import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readToken() {
  if (process.env.SONAR_TOKEN) return process.env.SONAR_TOKEN.trim();
  const file = join(homedir(), ".sonar-token");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

function int(name, fallback) {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return value;
}

/** Everything a shift needs, resolved once from the environment. */
export function loadConfig(overrides = {}) {
  const stateDir = resolve(ROOT, process.env.SWIRL_STATE_DIR ?? ".state");
  return Object.freeze({
    root: ROOT,
    /** "stub" fakes every side effect (Phase 1); "live" uses Tirion, the test runner, SonarQube and GitHub. */
    mode: process.env.SWIRL_MODE ?? "stub",
    targetDir: resolve(ROOT, process.env.SWIRL_TARGET_DIR ?? "../targets/uptime-kuma"),
    stateDir,
    // Per-shift: runShift points these at .state/shifts/<shiftId>/.
    checkpointDir: join(stateDir, "checkpoints"),
    journalDir: join(stateDir, "journal"),
    ledgerFile: join(stateDir, "ledger.json"),
    effectsFile: join(stateDir, "effects.jsonl"),
    runsDir: resolve(ROOT, process.env.SWIRL_RUNS_DIR ?? "runs"),
    sonar: Object.freeze({
      url: process.env.SONAR_URL ?? "https://sonarcloud.io",
      organization: process.env.SONAR_ORGANIZATION ?? "anurag-s1ngh",
      project: process.env.SONAR_PROJECT ?? "Anurag-S1ngh_uptime-kuma",
      token: readToken(),
      rules: (process.env.SWIRL_RULES ??
        "javascript:S2486,typescript:S2486,javascript:S108,typescript:S108,javascript:S4822,typescript:S4822,javascript:S6544,typescript:S6544")
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean)
    }),
    /** Optional JSON file of already-ranked findings, used instead of asking SonarQube (tests, demos). */
    findingsFile: process.env.SWIRL_FINDINGS_FILE ? resolve(process.env.SWIRL_FINDINGS_FILE) : null,
    /** Cap on findings per shift; 0 means no cap. */
    maxFindings: int("SWIRL_MAX_FINDINGS", 0),
    /** Wall-clock limit for one Tirion run (live mode). */
    tirionTimeoutSeconds: int("SWIRL_TIRION_TIMEOUT_S", 900),
    /** Simulated duration of each stubbed step, so a stub run can be killed mid-step. */
    stubStepMs: int("SWIRL_STUB_STEP_MS", 1500),
    ...overrides
  });
}
