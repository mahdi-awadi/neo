# Direct sessions are booked in the spend journal, and background work keeps the weekly pace

**Status:** accepted (operator order, 2026-11-12). Phase P0 of the best-in-class plan, steps 0.1 to 0.7. Not built.
Amends ADR-0090 §6, §7 and one rejected option (narrowly, see below). Related: ADR-0001 (the reserve holds background
work only), ADR-0018/0065 (attention items), ADR-0044 (tool cards), ADR-0086 (script-only loops), ADR-0094 (`~/.claude`
is a protected surface).
Spec: `docs/superpowers/specs/2026-11-12-p0-meter-and-pace-design.md` · Plan: `docs/superpowers/plans/2026-11-12-p0-meter-and-pace.md`.
Evidence: `docs/research/2026-11-12-best-in-class-research.md` §1 and §6.

## Context

Checked on 2026-11-12.

- **Neo sees only its own workers.** The `spend` journal (ledger v23, `ledger-migrations.ts:729`) books each SDK result of
  a Neo worker. Direct Claude Code sessions are not booked. On 12 Nov they were 81% of all Claude traffic on this host
  (research §1.1). One direct session ran 17 `fork` helpers that each started at 564k context (research §1.3).
- **The transcripts tell the two apart.** Every assistant line has `entrypoint`: `sdk-ts` for Neo workers, `cli` for
  direct sessions. Helper transcripts live in `<session>/subagents/agent-<id>.jsonl` with an `agent-<id>.meta.json` that
  holds `agentType` (`fork`, `Explore`, `general-purpose`, …). A fork is the `Agent` tool with `subagent_type: "fork"`.
- **Copies are rare and never cross the entry point.** In the 849 transcripts changed in the last 9 days there were
  84,757 usage lines. 41,192 repeated a message id inside the same file (streamed blocks). Only 190 repeated an id from
  another file. None crossed from `sdk-ts` to `cli`, and no `cli` copy crossed to another session.
- **A full scan is too heavy for an hourly loop.** `~/.claude/projects` holds 4.1 GB in 2,268 transcripts.
- **The window share has no number below the warning level.** The engine stores `rate_limit_sample` events from the
  stream. 59 of 130 samples have no number (research §1.4).
- **The SDK has a direct read of the plan windows.** `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`
  (`sdk.d.ts` 3131-3150, response 4407-4500) returns the 5-hour, 7-day, per-model 7-day (for example "Fable") windows
  as a percent from 0 to 100, with the reset as an ISO time. It also returns money fields (`extra_usage.monthly_limit`,
  `used_credits`). The method name will change when the API is stable.
- **The guard has no pace.** `spend.windowGuard` holds background work only at `1 − subscriptionInteractiveReservePct`
  (`budget.ts:181-206`). On 8 Nov the week reached 99% two days before its reset.
- **`utilizationShare` guesses the unit** (`usage.ts:40`): a value over 1 is a percent. A usage-call value of 0.5
  (percent) would read as 50%.
- **Workers are marked.** Every worker run gets `NEO_WORKER=1` (`session-runner.ts:546`, applied at `:1697`). Workers load
  the user settings (`session-runner.ts:884`), so a user-level hook also runs inside a worker.

## Decision

1. **One book.** Direct sessions enter the `spend` journal with source `direct`, work class `interactive`, provider
   `claude` and `cost_usd` 0. One row books the growth of one transcript (a main thread or one helper) in one clock hour.
   The row's `reading` is that transcript's booked total, as for a Neo session. Rule `metered` books growth. Rule
   `rebased` books zero tokens and resets the booked total when a transcript got smaller (a trim or a deletion).
   Ledger v32 adds two nullable columns: `agent_kind` (`main`, `helper`, `fork`) and `agent_type`. Neo rows leave them empty.
2. **The meter is a script.** `tools/usage/meter.ts` runs as the script-only loop `usage-meter`, hourly, with no model
   call. It reuses the line parser of `tools/claude-token-audit.ts` (one response per message id, the largest value of
   each counter). It reads counters and metadata only: usage fields, model, timestamp, entry point, session id, `cwd`,
   `isSidechain` and the helper's `agentType`. It never reads message text, tool input or the helper's `description`.
   It books only lines whose `entrypoint` is in `usage.meter.entrypoints` (default `cli`). A message id that a booked
   line shares with a not-booked line in the same session is not booked, so a Neo worker is never counted twice.
   It reads only the sessions with a file changed since its last pass. It opens the ledger with `noMigrate`, so it never
   runs on a ledger the engine has not migrated.
3. **Neo figures stay Neo figures.** Every reader that means "Neo's work" leaves out source `direct`: the cache shares,
   tokens per order, loop caps, the metrics snapshot's `tokens`. The USD meter (ADR-0001) is unchanged, because direct
   rows carry no cost. The limit-window views show `direct` as one more source.
4. **The real percent comes through one adapter.** `src/engine/plan-usage.ts` is the only code that names the unstable
   method. It reads on a Claude subscription session that has just finished a turn, at most once per
   `usage.plan.everyMs` for the whole engine. It converts the percent to a fraction and the ISO time to epoch seconds,
   and records each window as a `rate_limit_sample` event with `via: "usage"`. It keeps no money field. Any failure (no
   method, a throw, a timeout, a shape that does not fit, API-key auth) gives "no reading" and is never an error for the
   run. It is off by default (`usage.plan.read`) until the live probe passes. This amends ADR-0090's rejected option "the
   experimental usage call as the source": it is now one source, behind this adapter, never the only one.
5. **A sample with no number keeps the last number of the same window.** For one window type and one reset time, a
   later sample without a number does not erase an earlier number. The age of the number is kept beside it.
6. **Pace is arithmetic on reported shares.** For a window with reset `R` and length `L` (a definition: 5 hours or
   7 days): the elapsed part is `1 − (R − now) / L`. The gain in 24 hours is the reported share now minus the reported
   share 24 hours ago (or minus 0 at the window start when the window is younger). The projection is "the share at
   reset if the last 24 hours repeat": share now plus that rate times the time left. The engine still never estimates
   a window's size and never reports dollars (ADR-0090 §6 stands).
7. **The guard gets a weekly pace rule.** `spend.paceGuard` (`off`, `observe`, `enforce`; default `off`) holds
   background work while a window in `usage.pace.windows` (default `seven_day`) is over pace: its share is above the
   elapsed part plus `spend.paceSlack`. Interactive work is never held (ADR-0001). A share that is missing or older than
   `usage.pace.maxSampleAgeMs` holds nothing and is reported once per outage. The reserve-line rule of ADR-0090 §7 is
   unchanged.
8. **Views and alerts.** `/usage`, the console header and the daily attention digest show the pace line and the split
   (Neo workers, direct, top three sessions). Alerts are attention items of the engine producer, one per window or per
   session (the dedupe key), plus one alert line when an item opens. They are off by default (`usage.alerts.enabled`).
   The daily brief is the deterministic digest (`attention-actions.ts:765`), not the secretary loop, which is a model
   run that stays silent when no decision waits (`loops.ts:357-378`).
9. **The direct guard is the operator's option.** `tools/usage/direct-guard.ts` is a PreToolUse hook script. It does
   nothing when `NEO_WORKER` is `1`, when `CLAUDE_CODE_ENTRYPOINT` is set and is not `cli`, or when
   `usage.directGuard.enabled` is false (the default). Else it refuses a `fork` helper when the session's context is at
   or over `usage.directGuard.forkContextTokens`, and names the cheap way. Any error lets the call through. Neo never
   installs it. The install into `~/.claude/settings.json` is a documented step for the operator (ADR-0094, D1).
10. **The cheap fan-out is one card.** `docs/tools/fanout.md` holds the recipe. When the operator makes it active, the
    existing installer (`tools/catalogue/install.ts`) writes it as the user skill `neo-tool-fanout`, which direct
    sessions and workers both see. No second copy of the text.

## Rejected

- **A second table for direct spend.** Every reader would have to join two books (master plan, Global constraints).
- **One row per response.** About 4,000 rows a day on 12 Nov, and a grain no other row has. An hour per transcript keeps
  the time of the spend and a small table.
- **One row per session, replaced each pass.** ADR-0090 rejected it: it loses the time of the spend.
- **A full scan every hour, or byte-offset cursors.** The full scan reads 4.1 GB. Cursors need a store per file and cut
  a streamed response in two, which breaks the max-per-message-id rule.
- **An estimate of the window size, or dollars.** ADR-0090 §6. The meter books tokens; `cost_usd` stays 0 for direct rows.
- **Counting direct spend in `budgetWindowUsd`.** It changes the ADR-0001 proxy. The reported share already contains
  direct use, so the pace rule sees it.
- **The projection as the hold rule.** One busy direct day would hold background work for days. The even-pace line is
  stable and easy to explain. The projection only alerts.
- **Hold when the share is unknown.** The experimental call can go away in any SDK release, and every loop would stop
  without a word. The USD budget still bounds background work.
- **A separate idle query only to read the usage.** It starts a CLI process each hour, and "no model call" is not
  proven for it. Kept as a later option if the probe shows that settled sessions miss too many hours.
- **The status line as the main source.** It needs an install in `~/.claude` (ADR-0094) and a live direct session. It
  stays an optional, operator-installed second source.
- **The guard on by default, or installed by Neo.** The operator said no (D1). `~/.claude` is protected (ADR-0094).
- **The `Agent(fork)` deny rule.** The docs name it; `sdk.d.ts` 0.3.316 does not. The hook reads `subagent_type`.
- **A `recipe` card for the fan-out.** A recipe needs 2 to 10 steps that name other active cards
  (`tools-catalogue.ts:237-241`). The fan-out uses the built-in `Agent` tool, which has no card.

## Consequences

- Ledger v32 (two columns; v31 is P1's "golden entries"). The engine migrates at boot. The meter refuses to run before that reload.
- `/usage` and the console show more tokens than before: the direct share was invisible. Neo-only figures do not move.
- New `SpendRule` values `metered` and `rebased`; new `SpendSource` `direct`; new hold kind `pace`.
- New knobs under `usage.*` and `spend.paceGuard`, `spend.paceSlack`, all with defaults that keep today's behaviour.
  `docs/CONFIG.md` lists them.
- CONTEXT.md gets the terms of the spec (§2); "Window share" loses "given near the limit".
- Restart-gated: everything in the daemon. The meter loop and the card need no reload once v32 is live.
