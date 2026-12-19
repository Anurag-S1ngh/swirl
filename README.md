# Swirl

**Overnight agents that stop your app failing silently.**

Swirl is a small crew of AI agents that works a night shift on one boring, risky chore: *swallowed errors* — empty `catch` blocks, ignored exceptions, promises whose rejection disappears. They are the reason a signup silently fails or a notification never goes out and nobody finds out for weeks. SonarQube flags them (rules S2486, S108, S4822, S6544); nobody has time to fix them one by one.

Swirl reads those findings, fixes them one at a time with [Tirion](https://github.com/SonarSource/tirion), proves each fix with a test that forces the failure, re-checks the result with SonarQube, and opens a **draft** PR only when every gate is green. It runs unattended for hours, survives being killed at any moment, and leaves a morning report.

Target in this repo: a fork of [uptime-kuma](https://github.com/louislam/uptime-kuma) — [`Anurag-S1ngh/uptime-kuma`](https://github.com/Anurag-S1ngh/uptime-kuma) (31 swallowed-error findings in `server/`).

## Results

![Swirl night shift](runs/badge.svg)

One unattended **6h 30m** shift (17 Dec 18:38 → 18 Dec 01:09 UTC), started and left alone — no restarts needed:

| | |
| --- | --- |
| Findings fixed | **31 of 31** (0 skipped, 0 failed) |
| Draft PRs | **31** on [`Anurag-S1ngh/uptime-kuma`](https://github.com/Anurag-S1ngh/uptime-kuma/pulls?q=is%3Apr+is%3Aopen+is%3Adraft) — each with the finding gone, 0 new issues and the quality gate passing |
| Estimated cost | **$4.09** (cap $40) |
| Patrol | every 30 min once the queue was done; 0 new findings |
| Run log | [`runs/shift-2026-12-17T18-38-44-365Z-ad3788ca.jsonl`](runs/shift-2026-12-17T18-38-44-365Z-ad3788ca.jsonl) · [morning report](runs/shift-2026-12-17T18-38-44-365Z-ad3788ca.report.md) · [HTML](runs/shift-2026-12-17T18-38-44-365Z-ad3788ca.report.html) |

The shift's queue was the 8 findings still without a PR from the earlier test shift (the 3 it had not reached plus 5 it had failed or skipped). It then stayed on patrol; patrol found the 23 findings that already had open PRs (SonarQube still reports them on `master`, because nothing is merged) and re-fixed and re-verified them, which is why the report lists all 31 PRs. Patrol now skips findings that already have an open draft PR.

An earlier **2h 33m** test shift is also in `runs/` (`shift-2026-12-17T16-05-49-060Z-1f19ade1.*`): it opened 23 PRs, survived **3 real `kill -9`s** — each time the supervisor restarted the process and the shift resumed mid-step from the checkpointed workflow — and was stopped by the operator before the queue was finished.

## The crew

```mermaid
flowchart LR
  SQ[(SonarQube Cloud)] -->|S2486 · S108 · S4822 · S6544| Scout
  Scout -->|ranked queue| L[(Ledger)]
  L --> Fixer
  subgraph "One Omega workflow per attempt (checkpointed after every step)"
    Fixer["Fixer<br/>fix_finding<br/>(Tirion in a git worktree)"] --> T["Gatekeeper<br/>run_tests<br/>(diff guard · new test ×3 · related tests)"]
    T --> S["Gatekeeper<br/>sonar_check<br/>(finding gone · nothing new · gate green)"]
    S --> PR["Gatekeeper<br/>open_pr<br/>(draft only)"]
  end
  T -. rejected: feedback .-> Fixer
  S -. rejected: feedback .-> Fixer
  PR --> L
  L --> Scribe["Scribe<br/>morning report"]
```

| Agent | What it does |
| --- | --- |
| **Scout** | Pulls open swallowed-error issues from SonarQube and ranks them by blast radius: auth > data > notifications > monitoring > request path; logging/analytics last. |
| **Fixer** | Runs Tirion headless in a fresh git worktree on branch `swirl/<issue-key>`. Tirion reads the code, picks a strategy — **log-and-rethrow**, **log-and-continue** (keep behaviour, stop being silent), **await**, or **needs-human** — and writes a test that forces the failure path and asserts the error now surfaces. |
| **Gatekeeper** | Nothing reaches a PR without passing every check (below). A rejection goes back to the Fixer *in the same Tirion session* (`--resume`) with the exact reasons, up to 3 attempts. |
| **Scribe** | Writes the morning report from the ledger (markdown + a one-page HTML report, optional Discord/Slack webhook). A small model (Claude Haiku via Tirion) writes only the summary prose and names the scariest find; every number comes from the ledger. |

### The Gatekeeper's checks

1. **Diff guard** — only the finding's file and its one new test may change; deny-listed paths (CI workflows, lockfiles, `package.json`, Sonar config, secrets, Dockerfiles) are rejected outright; no `NOSONAR`/`eslint-disable`/`@ts-ignore`; no `.skip`/`.only`; no deleted assertions; no comment-only "fixes"; source diff ≤ 40 lines.
2. **Tests** — the new test must pass **three runs in a row** (flaky = failed), with coverage recorded. Then every existing test file that loads the changed module runs; a failure only counts as a regression if the same test passes on the untouched base (uptime-kuma has one known pre-existing failure).
3. **SonarQube, two analyses in parallel:**
   - `swirl/<key>` (long-lived branch) is diffed issue-by-issue against a **baseline analysis of the base commit made in the same worktree environment**: the finding must be gone, and no new issue may appear anywhere (matched by rule + file + message, so line shifts don't count).
   - `swirl-gate/<key>` (short-lived branch) gets SonarQube's own **"Sonar way" quality gate** on the change as new code — including coverage of the changed lines, from the test run's lcov report.
4. **Draft PR** on the fork (never upstream; the repo is always passed explicitly), looked up by branch first so a retry or a restart never opens a duplicate. The PR body carries the proof: strategy, test runs, related tests, SonarQube before/after, gate, attempts.

## Crash-safe by construction

Swirl uses [Omega](https://github.com/future-agi/omega) as a library. Each attempt at a finding is one `AgentWorkflowRunner` workflow made only of tool steps (no model calls inside Omega), so its state is small and exact:

- **Checkpoint after every step** — Omega's `onEvent` hook writes `workflow.checkpointed` atomically (temp file + rename) *before* the next step may start.
- **Durable tool journal** — `FileOmegaDurableTaskJournalStore` records completed tool calls, so a resumed workflow replays their results instead of calling Tirion, SonarQube or GitHub again.
- **Idempotent tools** — every tool is marked `idempotent`: a worktree is reset to a recorded commit before work, branches are force-pushed, PRs are found by branch. A step that was *in flight* when the process died can safely run again (Omega refuses to re-run a non-idempotent in-flight step).
- **Ledger** — the shift's single source of truth: queue, per-finding status, attempts, costs, rejections, results. Written atomically.
- **Per-shift state** — checkpoints and journals live under `.state/shifts/<shiftId>/`, so a new shift never inherits "already done" from an old one.
- **Supervisor** — `scripts/night-shift.sh` restarts the shift if the process dies (crash, OOM, `kill -9`); each restart resumes from the ledger.

**Pull the plug** at any moment — `kill -9`, close the laptop lid, yank the power — and start it again: the run log shows `shift.resumed … Resumed at finding 7/31 (…), attempt 2, step=scan`, completed steps are not repeated, and the morning report lists every crash/resume.

## Budgets and honesty

- **Draft PRs only. Swirl never merges.**
- Max 3 attempts per finding; per-finding and per-shift spend caps (estimated model cost); a hard wall-clock limit. When a budget runs out, the remaining findings are marked `skipped` with the reason — not silently dropped.
- Rate limits: Tirion runs back off (1, 2, 4 … 30 min) instead of failing; transient GitHub/scanner errors are retried inside the step.
- **"Needs a human" is a valid outcome.** If Tirion can't tell what the right behaviour is, it changes nothing and says why; the finding is reported as `skipped`.
- Secrets never reach a log: token-shaped strings and the SonarQube token are redacted from the console and from the committed run log.
- After the queue is done, the crew stays on duty until its shift ends (`SWIRL_DUTY_HOURS`), patrolling SonarQube for new findings every 30 minutes. Those idle patrols are logged as such.

## Run it

Requires Node ≥ 22.18, [Tirion](https://github.com/SonarSource/tirion) (logged in), `gh` (logged in), a SonarQube Cloud token, and the target cloned next to this repo:

```bash
git clone https://github.com/Anurag-S1ngh/uptime-kuma ../targets/uptime-kuma
(cd ../targets/uptime-kuma && npm ci && node --run build)   # tests need dist/
npm install
echo "<sonar token>" > ~/.sonar-token && chmod 600 ~/.sonar-token
```

One-time SonarQube setup for the target project: make `swirl/*` branches long-lived (Administration → Branches, or `api/settings/set` with `sonar.branch.longLivedBranches.regex=(branch|release)-.*|swirl/.*`).

```bash
npm test                    # 129 tests: guard, SonarQube diff, retries, pull-the-plug, evidence, controls, doctor, plan, audit, report, packets, demo, watchdog, webhooks…
npm run start:stub          # whole pipeline with fake side effects (no Tirion, no GitHub)
npm run demo                # 60-second offline demo: stub shift → audit + seal → report; artifacts in .demo/ (no keys/network)
npm run demo:crash          # same, but kill -9 mid-step, restart from the checkpoint, resume and audit
npm run doctor              # preflight the live setup before spending anything
SWIRL_MAX_FINDINGS=2 npm run start:live         # two real fixes
SWIRL_DUTY_HOURS=6.5 npm run night-shift        # the real thing, supervised
```

Prove the crash-safety yourself: start `npm run start:stub`, `kill -9` it mid-step, start it again, then `grep shift.resumed runs/*.jsonl`.

## Operate & verify

Every attempt that passes the Gatekeeper also records its evidence in the ledger: the guarded diff (capped, with truncation noted), diffstat, changed files and line coverage parsed from the lcov report (plus the SonarQube verdict and commit). New reports show the diff inside each PR's proof drawer.

```bash
npm run doctor              # preflight: Node, budgets, Tirion, gh + fork, SonarQube token/API/long-lived branches, target, worktrees, state lock, npx, webhook
SWIRL_MODE=live npm run plan            # read-only queue: ranked findings, skips branches with an open PR, estimates spend from the last ledger
SWIRL_MODE=live npm run plan -- --write    # also writes runs/plan.md (add --json for machines)
npm run audit               # verify a shift: log ↔ ledger ↔ report fingerprint/cards ↔ GitHub drafts ↔ SonarQube branches & gates
npm run audit -- shift-2026-12-17T16-05-49-060Z-1f19ade1   # archived shift (log-only ledger check)
npm run audit -- --offline  # skip GitHub/SonarQube
npm run audit -- --all      # audit every committed shift in runs/ (summary table; exit 1 if any fails)
npm run audit -- --write    # save runs/<shiftId>.audit.json, stamp the report footer seal; with --all: every shift (then `npm run index` for the history pills)
npm run cost                # spend breakdown: cap use, per PR, outcomes, attempts, strategies, top findings (--json)
npm run report              # regenerate the current report from ledger + log (deterministic: no model call, no webhook; old seal removed → re-run audit --write + index)
npm run packet -- <key>     # reviewer-ready markdown packet for one opened PR (strategy, proof, SonarQube delta, coverage, captured diff, checklist)
npm run packet -- --all --write   # write runs/<shiftId>.review-packets.md for every opened PR (--json for machines)
npm run retry -- <key...>   # retry failed/skipped/reverted findings (also --failed | --skipped | --reverted, --key k1,k2); --attempts N --max-lines N --budget USD --strategy slug --note text; one restart for all selected keys
npm run retry -- <key> --strategy log-and-continue   # force a strategy override: log-and-rethrow | log-and-continue | await
npm run cancel -- <key...>  # park unfinished findings as operator-skipped (--reason text); no PR, resumable
npm run live                # browser dashboard: SSE live updates + Pause/Unpause/Stop + per-item Skip/Retry buttons (POST /api/control)
npm run watchdog            # sidecar: sets PAUSE + alerts if no shift event for SWIRL_WATCHDOG_STALL_MIN (45) min; --once / --json for cron
npm run gc                  # prune leftover worktrees, scanner/coverage/PR caches, finished-shift checkpoints, stale lock (--dry-run lists only)
npm run status              # progress, spend, current finding, pause/stop flags (--json)
npm run pause               # hold before the next finding/attempt (in-place; resumable)
npm run unpause             # release the hold
npm run stop                # graceful stop: finishes the in-flight attempt, writes the report, exits 0; the shift stays resumable
npm run live                # browser dashboard: SSE live updates + localhost-only Pause/Unpause/Stop buttons (POST /api/control)
```

- **Lock**: `.state/shift.pid` names the live process; a second shift on the same state dir refuses to start, and a stale lock left by `kill -9` is ignored and replaced.
- **Graceful stop vs kill -9**: `npm run stop` (or `SIGTERM`/`SIGINT`) stops before the next attempt, records `stoppedReason`, writes the report with the unfinished findings still listed and leaves the ledger resumable — `npm run start` / `npm run night-shift` picks up where it stopped. `kill -9` still works: the supervisor restarts and resumes from checkpoints.
- **Verified seal**: `npm run audit -- --write` writes `runs/<shiftId>.audit.json` (schema, log SHA-256, verdict, checks, timestamp) and stamps the verdict into the report footer (`✓ Audited · PASS — … · attestation`); `runs/index.html` shows an `audited ✓` pill per shift and links the JSON. Re-auditing replaces the seal; a failure stamps `✗ Audit failed` in coral.
- **Demo & crash harness**: `npm run demo` runs an isolated stub shift under `.demo/night`, audits offline, seals the report and builds the history index; `npm run demo:crash` kills the shift with `SIGKILL` after its first checkpoint, restarts it, resumes and audits (`.demo/crash`). Both are offline, need no API keys, and never touch the real `.state/` or `runs/`.
- **Report regeneration**: `npm run report` rebuilds the current shift's HTML + Markdown from the ledger and run log with the deterministic renderer only (no model call, no webhook delivery). The run log is untouched; the old attestation is removed and the report starts with the unsealed placeholder, so re-run `npm run audit -- --write` and `npm run index` afterwards.
- **Review packets**: `npm run packet -- <key>` prints a reviewer-ready markdown brief for one opened PR; `--all --write` writes one indexed file for the whole shift. Packets are built only from ledger facts: strategy/summary, proof test run counts, SonarQube delta and gate, coverage, captured diff (with truncation noted), rejection history, a tailored reviewer checklist and the local re-run command. Legacy ledgers without captured evidence still render (with a GitHub pointer).
- **Retry selectors & strategy**: `retry` accepts `<key...>`, `--key k1,k2`, `--failed`, `--skipped` or `--reverted`; all selected keys are requeued (history kept) and resumed in one shift restart. `--strategy` overrides the strategy for that retry (Swirl: `log-and-rethrow`, `log-and-continue`, `await`; Nit: any short lowercase slug is passed to the Surgeon as guidance) and is recorded on the entry. `npm run cancel -- <key...>` parks unfinished entries as operator-skipped (`finding.skipped`, agent `operator`, audit invalidated) without opening a PR.
- **Circuit breaker & budget alert**: before starting new work the shift checks `SWIRL_MAX_CONSECUTIVE_FAILURES` (default 3) consecutive failed/reverted findings; when tripped it resets the streak, logs `circuit.open`, writes a PAUSE sentinel with the reason, pings the webhook and waits. Separately, once spend reaches `SWIRL_BUDGET_ALERT_PERCENT` (default 80%) of the shift cap it logs `budget.alert` and pauses once (`budgetAlertedAt`); unpausing continues toward the 100% hard stop. A finished queue or an imminent hard stop does not leave a stray pause.
- **Webhook lifecycle**: the configured webhook gets the morning report plus short pings for `started`, `paused`, `resumed`, `alert` (circuit breaker, budget alert, watchdog stall), `finished` and `stopped`. Delivery failures are logged as `webhook.failed` and never stop the shift.
- **Watchdog**: `npm run watchdog` loops every `SWIRL_WATCHDOG_INTERVAL_S` (or `--once` for cron/systemd; `--json` prints the tick). If a live lock exists and the newest non-watchdog log event is older than `SWIRL_WATCHDOG_STALL_MIN`, it sets PAUSE, appends one `watchdog.stall`, pings the webhook and remembers the stalled event in `.state/watchdog.json` (no repeat alerts). A fresh shift event logs `watchdog.recovered` and releases the watchdog's own PAUSE; operator/circuit pauses are reported as `paused`, never as stalls. It never kills the shift process — keep the stall threshold above the patrol interval.
- **Live dashboard actions**: besides Pause/Unpause/Stop, the dashboard lists failed/reverted items with Retry buttons and offers Skip for the current item. `POST /api/control` (localhost only) validates the key and state, then queues it in `.state/SKIP` / `.state/RETRY`. The running shift consumes requests before the next attempt/finding: Skip marks the entry `skipped` (agent `operator`), Retry applies the same reset as `npm run retry` in place (keeps `retryHistory`, clears checkpoints/journals, logs `finding.requeued` with note `dashboard`). An in-flight attempt always finishes first; markers are cleared when a shift closes or a new one starts.
- **Retry**: only `failed`, `skipped` or `reverted` entries (a PR already opened is never retried); the previous cycle moves to `retryHistory`, its checkpoints/journals, rejections and per-finding cost reset, `finding.requeued` is logged and the shift resumes in place with the requested caps.
- **gc**: refuses while a live shift holds the lock, clears stale locks, and never touches the ledger, run logs/reports, the SonarQube baseline, or PAUSE/STOP sentinels (an unfinished shift's checkpoint dir is kept).
- **Audit checks** (six): log integrity (JSONL, no secrets); ledger ↔ terminal events / restarts / cost / finish counts; HTML run-log fingerprint + PR card/link count vs the log and Markdown; **evidence** proof consistency in the ledger (captured diff, diffstat and changed files agree, coverage is well-formed, proof tests have 3 green runs, SonarQube verdict says finding gone / gate OK / 0 new issues; legacy ledgers without proof fields are skipped); each PR present on the fork as a draft on `swirl/<key>`, with a warning if GitHub's changed/additions/deletions counts drift from the ledger diffstat; and SonarQube: finding gone on `swirl/<key>`, gate OK on `swirl-gate/<key>`, non-PR findings still open on main. Warnings (e.g. a human merged a draft after the report, or pushed to the branch) still pass; hard mismatches exit 1.

## Configuration

Read from the environment in `src/config.js` (see `.env.example`; nothing loads `.env` automatically).

| Variable | Default | Meaning |
| --- | --- | --- |
| `SWIRL_MODE` | `stub` | `stub` fakes every side effect; `live` uses Tirion, the target's tests, SonarQube Cloud and GitHub. |
| `SWIRL_TARGET_DIR` | `../targets/uptime-kuma` | Target checkout. Fixes happen in worktrees under `.state/worktrees/`. |
| `SWIRL_GITHUB_REPO` | `Anurag-S1ngh/uptime-kuma` | Where draft PRs go (the fork). |
| `SWIRL_STATE_DIR` / `SWIRL_RUNS_DIR` | `.state` / `runs` | Ledger, checkpoints, journal, worktrees / committed run logs and reports. |
| `SONAR_URL`, `SONAR_ORGANIZATION`, `SONAR_PROJECT`, `SONAR_TOKEN` | SonarQube Cloud, `anurag-s1ngh`, `Anurag-S1ngh_uptime-kuma`, `~/.sonar-token` | SonarQube connection. |
| `SWIRL_RULES` | S2486, S108, S4822, S6544 (JS + TS) | Rules Scout asks for. |
| `SWIRL_SCAN_SOURCES` / `SWIRL_SCAN_TESTS` | `server` / `test` | What SonarQube analyses. |
| `SWIRL_MAX_ATTEMPTS` | `3` | First try + Gatekeeper-driven retries. |
| `SWIRL_MAX_USD_PER_FINDING` / `SWIRL_MAX_USD_PER_SHIFT` | `2` / `40` | Spend caps (estimated model cost). |
| `SWIRL_MAX_HOURS` | `10` | Hard stop for new work. |
| `SWIRL_DUTY_HOURS` / `SWIRL_PATROL_MINUTES` | `0` / `30` | Stay on patrol until this long after the start. |
| `SWIRL_MAX_CONSECUTIVE_FAILURES` | `3` | Circuit breaker: auto-pause before new work after this many consecutive failed/reverted findings (`0` disables). |
| `SWIRL_BUDGET_ALERT_PERCENT` | `80` | Auto-pause once spend reaches this % of the shift cap (`0` disables). |
| `SWIRL_WATCHDOG_STALL_MIN` / `SWIRL_WATCHDOG_INTERVAL_S` | `45` / `30` | Watchdog stall threshold (minutes; keep above patrol) and poll interval (seconds). |
| `SWIRL_MAX_SOURCE_LINES` | `40` | Diff guard cap on changed source lines. |
| `SWIRL_TIRION_TIMEOUT_S` | `900` | Wall-clock limit for one Tirion run. |
| `SWIRL_WEBHOOK_URL` | unset | Discord/Slack-compatible webhook: morning report + lifecycle pings (started, paused, resumed, alerts, finished, stopped). |
| `SWIRL_FINDINGS_FILE`, `SWIRL_MAX_FINDINGS` | unset, `0` | Use a local findings file / cap the queue. |
| `SWIRL_STUB_STEP_MS`, `SWIRL_STUB_REJECT` | `1500`, unset | Stub mode only: step duration, forced rejections (`key:n`). |

## What's on disk

| Path | What it holds |
| --- | --- |
| `.state/ledger.json` | Shift id, deadlines, budgets, restart count, queue, and per-finding status, attempts, costs, rejections, evidence (diff, diffstat, changed files, coverage), test and SonarQube results, PR. |
| `.state/shift.pid`, `.state/PAUSE`, `.state/STOP` | Live-process lock, pause sentinel (whose text carries the reason), graceful-stop sentinel used by `npm run status\|pause\|unpause\|stop`. |
| `.state/SKIP`, `.state/RETRY` | Per-key operator queues consumed by the running shift (live dashboard Skip / Retry buttons). |
| `.state/watchdog.json` | Watchdog stall memory (prevents duplicate stall alerts; removed on recovery). |
| `.state/shifts/<shiftId>/checkpoints/<key>.a<n>.json` | Omega checkpoint for attempt *n* of a finding. |
| `.state/shifts/<shiftId>/journal/<key>.a<n>.json` | Omega's durable tool journal for that attempt. |
| `.state/worktrees/<key>/` | The finding's git worktree (branch `swirl/<key>`). |
| `.state/sonar/baseline.json` | Issue counts of the baseline analysis, per base commit. |
| `runs/index.html` | Shift history page generated by `npm run index` (lists every committed report, newest first). |
| `runs/<shiftId>.jsonl` | Timestamped event log of the shift (committed). |
| `runs/<shiftId>.report.md` / `.html` | The morning report (committed). The HTML footer carries the audit seal once `npm run audit -- --write` has stamped it. |
| `runs/<shiftId>.audit.json` | Machine-readable audit attestation written by `npm run audit -- --write` (committed). |
| `runs/<shiftId>.review-packets.md` / `.packet-<key>.md` | Reviewer packets written by `npm run packet -- --all --write` / `--write` (optional). |
| `.demo/` | Offline demo artifacts from `npm run demo` / `demo:crash` (gitignored). |

## Built with

- **[Tirion](https://github.com/SonarSource/tirion)** — Sonar's coding agent. The Fixer runs `tirion --prompt … --format jsonl --access workspace`, resumes the same session with Gatekeeper feedback, and the Scribe uses it with Claude Haiku.
- **[Omega](https://github.com/future-agi/omega)** (`@future-agi/omega-core`) — workflows, checkpoints, durable tool journal.
- **[SonarQube Cloud](https://sonarcloud.io)** — finds the issues, judges every fix (baseline diff + quality gate), and keeps this repo's own gate green. Tirion's built-in SonarQube checks (Vortex) and AI Code Assurance aren't available on our plan, so the Gatekeeper calls the SonarQube Web API directly.
