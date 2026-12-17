# Swirl

Swirl is a small crew of AI agents that works a night shift on a boring developer chore: fixing *swallowed errors* — empty catch blocks, ignored exceptions, and unhandled or misused promises — in a target codebase (currently a fork of uptime-kuma). It uses SonarQube rules S2486, S108, S4822, and S6544 to find them. Scout ranks the findings by blast radius, Fixer uses Tirion to write a fix plus a test proving the error now surfaces, Gatekeeper runs the tests three times, re-checks SonarQube, and opens a draft PR only if the quality gate passes, and Scribe (coming next) writes the morning report. Every step is checkpointed, so a shift can be killed mid-run and resumed where it stopped.

Status: **Phase 1.** The pipeline runs end to end with stubbed side effects (`SWIRL_MODE=stub`). Scout already queries SonarQube for real (or reads a local findings file); the Fixer and Gatekeeper tools only record a stub effect and wait. Live Tirion, GitHub, and test-runner actions come next.

## How it works

```
Scout ──▶ ranked queue in ledger ──▶ per finding: Fixer ──▶ Gatekeeper ──▶ Scribe
                                         (fix_finding)     (run_tests →      (morning
                                                            sonar_check →     report,
                                                            open_pr)          coming next)
```

- **Scout** pulls open SonarQube issues for the swallowed-error rules and ranks them by blast radius (auth, data, notifications, monitoring, request path, low impact).
- **Fixer** runs the `fix_finding` tool: Tirion writes the fix and a test that proves the error now surfaces.
- **Gatekeeper** runs `run_tests` (three runs, rejects flaky or failing results), `sonar_check` (finding gone, no new issues, green gate), and `open_pr` (draft PR, reusing an existing one for the branch).
- **Scribe** is not built yet: coming next.

Each finding is its own Omega `AgentWorkflowRunner` workflow (`src/workflow.js`):

- **Ledger** (`.state/ledger.json`): the ranked queue, each finding's status, and the restart count. It decides what is still pending, so finished work never repeats.
- **Checkpoints** (`.state/shifts/<shiftId>/checkpoints/<finding>.json`): written atomically after every superstep, before the next step can run. A restart resumes the workflow from the saved checkpoint.
- **Durable tool journal** (`.state/shifts/<shiftId>/journal/<finding>.json`): Omega's file-backed journal records completed tool calls, so a resume replays their result instead of calling the tool a second time.
- **Run log** (`runs/<shiftId>.jsonl`): timestamped events for the shift (`shift.started`, `shift.resumed`, `step.done`, `finding.done`, …).

## Run it

Requires Node >= 22.18.

```bash
npm install
npm run start:stub
```

`start:stub` sets `SWIRL_MODE=stub`. Note that Scout still calls SonarQube in stub mode, so it needs a token, or point it at a local findings file:

```bash
export SONAR_TOKEN=...                          # or put it in ~/.sonar-token
export SWIRL_RULES=javascript:S2486,javascript:S108
export SWIRL_MAX_FINDINGS=3
npm run start:stub
```

Environment variables are read from the process environment; nothing loads `.env` automatically. See `.env.example` for every variable and its default.

Run the tests:

```bash
npm test
```

## Pull the plug

Prove the shift survives a hard kill:

1. Start a shift: `npm run start:stub` (stub steps take 1.5s each by default, so there is time to kill one mid-step).
2. While it is running, kill it: `kill -9 <pid>`, or just close the terminal.
3. Start it again: `npm run start:stub`.
4. Look for `shift.resumed` in the shift's log under `runs/`:

   ```bash
   grep shift.resumed runs/*.jsonl
   ```

The resumed line reports the restart count, how many findings were done, and the finding and step it picked up at. Completed tool calls are not repeated; the one step that was in flight when the process died runs again, which is safe because every tool is idempotent (work happens on branch `swirl/<finding>`, and PRs are looked up by branch).

## Configuration

All variables are read in `src/config.js`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SWIRL_MODE` | `stub` | `stub` fakes every tool side effect (Phase 1); `live` is reserved for real Tirion, test runner, SonarQube, and GitHub actions. |
| `SWIRL_TARGET_DIR` | `../targets/uptime-kuma` | Target codebase the shift works on (resolved relative to the project root). |
| `SWIRL_STATE_DIR` | `.state` | Directory for the ledger, checkpoints, journal, and effects log (relative to the project root). |
| `SWIRL_RUNS_DIR` | `runs` | Directory for per-shift JSONL run logs (relative to the project root). |
| `SONAR_URL` | `https://sonarcloud.io` | SonarQube Cloud base URL. |
| `SONAR_ORGANIZATION` | `anurag-s1ngh` | SonarQube Cloud organization key. |
| `SONAR_PROJECT` | `Anurag-S1ngh_uptime-kuma` | SonarQube project key. |
| `SONAR_TOKEN` | `""` | SonarQube token. If unset or empty, `~/.sonar-token` is read when present. |
| `SWIRL_RULES` | `javascript:S2486,typescript:S2486,javascript:S108,typescript:S108,javascript:S4822,typescript:S4822,javascript:S6544,typescript:S6544` | Comma-separated SonarQube rule keys Scout queries. |
| `SWIRL_FINDINGS_FILE` | unset (`null`) | Optional JSON file of already-ranked findings; used instead of asking SonarQube (resolved relative to the current directory). |
| `SWIRL_MAX_FINDINGS` | `0` | Cap on findings per shift; `0` means no cap. Non-negative integer. |
| `SWIRL_STUB_STEP_MS` | `1500` | Simulated duration of each stubbed tool step in milliseconds, so a stub run can be killed mid-step. Non-negative integer. |

## State on disk

| Path | What it holds |
| --- | --- |
| `.state/ledger.json` | Shift id, timestamps, restart count, the ranked queue, and per-finding status (`ranked` → `fixing` → `fixed` → `tested` → `scanned` → `pr_opened`, or `failed`). Written atomically. |
| `.state/shifts/<shiftId>/checkpoints/<finding>.json` | Latest Omega workflow checkpoint for one finding: completed nodes, next node, state. Written atomically before the next step runs. |
| `.state/shifts/<shiftId>/journal/<finding>.json` | Omega's durable tool journal for one finding, so completed tool calls are replayed rather than repeated after a crash. |
| `.state/effects.jsonl` | Append-only log of stubbed side effects (one line per start/end, with pid, agent, tool, key). Proves no completed effect repeats. |
| `runs/<shiftId>.jsonl` | Append-only shift event log: `shift.started`, `scout.ranked`, `finding.started`/`finding.resumed`, `step.done`, `finding.done`/`finding.failed`, `shift.resumed`, `shift.finished`. |

`.state/` is gitignored; `runs/` logs are committed.

## Guardrails

Planned for live mode (the stubs already return values shaped for these checks):

- Draft PRs only; Swirl never merges.
- The diff is limited to the finding's file plus its test file.
- No skipped or deleted tests; Gatekeeper runs the relevant tests three times and rejects flaky or failing results.
- The SonarQube quality gate must pass, the finding must be gone, and there must be no new issues before a PR is opened.
- `open_pr` is idempotent per branch (`swirl/<key>`), so a retry reuses an existing open PR.
- Max 2 retries per finding.
- Cost caps.
- "Needs human" is a valid outcome.

## Built with

- [Tirion](https://github.com/SonarSource/tirion) — Sonar's coding agent, used by Fixer to write the fix and its test (live integration coming next).
- [Omega](https://github.com/future-agi/omega) (`@future-agi/omega-core`) — Future AGI's agent framework; runs each finding's workflow with checkpoints and the durable tool journal.
- [SonarQube Cloud](https://sonarcloud.io) — finds the swallowed-error issues and re-checks the fix.
