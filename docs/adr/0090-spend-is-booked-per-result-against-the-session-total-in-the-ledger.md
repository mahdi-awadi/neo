# Spend is booked once per SDK result, against the session's booked total, in the ledger

**Status:** accepted (2026-11-07). World-class plan W4.1 and review focus 10. The operator approved the W4 spec and
plan. Built on `dev` in commits 2520961 to 737686a (W4 T1-T25), not live.
Spec: `docs/superpowers/specs/2026-11-06-wcca-w4-efficiency.md` · Plan: `docs/superpowers/plans/2026-11-06-wcca-w4.md`.
Related: ADR-0001 (the interactive reserve holds background work only), ADR-0013 (context windows from the SDK),
ADR-0021 (context policy), ADR-0050 (consult forks), ADR-0085 (tokens per verified-solved task), ADR-0086 (loop
token caps), ADR-0091 (the stable prefix).

## Context

These facts were checked on 2026-11-06 and 2026-11-07.

- **The SDK reports running totals.** In `@anthropic-ai/claude-agent-sdk` 0.3.316 (`sdk.d.ts`, the result message),
  `total_cost_usd` and `modelUsage` are cumulative for one `query()`. Each result carries the running total, "so read
  the latest result rather than summing". "A resumed or forked session continues from the total its transcript saved,
  when it has one (so the first result already carries the earlier turns)". A crash result may carry zeros. A
  mid-session `/clear` resets the total. The result's own `usage` field covers the main loop only, per turn.
  `modelUsage` covers the main loop, helper agents and compaction, and the SDK calls it "the correct field for
  token/cost accounting".
- **Neo adds running totals.** `RunResult.tokens` and `RunResult.costUsd` hold the latest running total of the query.
  The meter adds `result.costUsd` at the end of every run (`dispatch.ts`, `pipeline.ts`, `consult.ts`, `review.ts`,
  `ingress.ts`, and the todo-summary gate in `daemon.ts`). `dispatch_end` events and `outcomes.tokens` keep
  `result.tokens`. The effects:
  - A run that resumes a session books the whole earlier history again.
  - A consult run forks the session it asks about, so it books that session's whole history.
  - A loop resumes its session at every iteration (`project-loop.ts`), and `runLoop` adds each iteration's figures.
    Iteration n books iterations 1 to n−1 again, so the loop total grows with the square of the iterations. The
    loop caps `budgetUsd`, `maxTokens` and `dailyTokens` (ADR-0086) trip early.
  - W1's tokens per verified-solved task (ADR-0085) counts resumed history again.
- **The meter is memory only.** A new engine process starts the window at zero (`budget.ts` calls this a known
  gap). Loops never noted their spend on the meter.
- **Transcripts repeat usage.** The SDK streams one response as several assistant messages with the same message id,
  and the transcript stores one line for each. In the five newest `/home/neo` transcripts there were 464 usage lines
  for 216 responses, 1,030 for 569 and 1,166 for 578. `usage.ts` adds every line, so the `/usage` "measured" totals are
  about twice the truth. The context policy counts the same lines as turns.
- **Codex reports per turn.** Codex sends its usage once per turn (`turn.completed`). The Codex CLI works out a
  "non-cached input" figure, so `input_tokens` very likely already includes `cached_input_tokens`. If so,
  `codexUsageTokens` with `totalTokens` counts cached input twice. A live probe confirms this before the build relies
  on it.
- **Utilization is a fraction.** `rate_limit_event.utilization` is a fraction from 0 to 1. On 2026-11-06 the 7-day
  window reported 0.30 to 0.33 with status `allowed_warning`. The field is absent when a window is far from its
  limit.

## Decision

1. **One journal.** Each SDK result (Claude) or turn (Codex) books one **spend entry** in a ledger table, `spend`.
   An entry holds:
   - the tokens: input, output, cache read and cache write, with the 1-hour and 5-minute cache writes split out;
   - the USD proxy;
   - the figures per model;
   - who spent it: source, work class, folder, order, todo, loop run, replay run;
   - the SDK session id;
   - the limit windows that were current at that moment.

   Entries are never changed. The journal is the one source for the meter, `/usage`, the metrics snapshot, tokens per
   verified-solved task, the loop caps and replay comparisons.
2. **The change, never the sum.** An entry holds the change from the session's **booked total**, which is the last
   reading booked for that SDK session. One pure function, `spendDelta`, decides it. The first matching row wins:
   - **zeroed:** every count is zero → book nothing, and the booked total stays.
   - **next:** a later reading of the same query, with no count lower than before → this reading minus the
     previous one.
   - **reset:** a later reading of the same query with a lower count (a `/clear`) → the reading itself.
   - **fresh:** the first reading of a new query → the reading.
   - **unknown base:** the first reading of a resumed or forked query, when the engine has no booked total for the
     session it resumed → what the engine saw streamed (rule 3).
   - **continued:** the first reading of a resumed or forked query, when no count is below the source's booked
     total and the difference is at least the streamed tally → the reading minus the booked total.
   - **restarted:** any other first reading of a resumed query (it started again from zero) → the reading.
   - **turn:** a Codex turn → the turn's usage. Input is net of cached input if the probe confirms that input
     includes it.
3. **Streamed usage is the floor.** The runner tallies the usage of each streamed assistant message once per message
   id, keeping the largest value of each field. Main-thread messages and helper-agent messages are counted apart. The
   tally does three jobs:
   - It tells a resumed query that continued apart from one that restarted.
   - It books a span that got no result (an interrupted turn) as `partial`, and adds that span to the booked total.
   - It gives the context reading: the last main-thread call's input side.
4. **Every run is booked.** One sink is set at boot. A run with no labels is booked as `unlabelled` background work,
   never dropped. `RunResult.tokens` and `RunResult.costUsd` become the run's own spend: the sum of its entries.
   Every reader keeps its meaning and gets the right number: the meter, `outcomes`, `verifications`, `loop_runs` and
   the metrics.
5. **The meter reads the journal.** `budgetWindowUsd` stays the USD proxy, with the rules of ADR-0001. The meter
   adds up the journal's USD over `budgetWindowMs`. A new engine process keeps the window, and a resumed run never
   counts twice.
6. **Window share and spend share.**
   - **Window share** is the part of a limit window that Anthropic reports as used. The engine samples it, and the
     latest sample per window survives a new engine process.
   - **Spend share** is a class's part (interactive or background), or a source's part, of the tokens Neo booked in
     that window.
   - The engine never estimates how big a window is. It never reports dollars as a metric.
7. **Window guard.** It is optional and off by default; the operator decides whether to switch it on. In `enforce`
   mode the engine holds background work while a limit window's reported share is at or over
   `1 − subscriptionInteractiveReservePct`. In `observe` mode it records what it would hold. Interactive work is never
   held (ADR-0001).
8. **Samples.** The engine records a rate-limit sample at once when the status or the reset time changes. Otherwise
   it records at most one per window type every `spend.rateLimitSampleEveryMs`. That interval was a W0.7 constant;
   now it is config.
9. **Count each response once.** `usage.ts` and the context policy's transcript fallback both count by message id.

## The plan's wording, mapped to the code

- *"Window rows keyed by SDK session id; a resumed result replaces its row."* → Entries are keyed by session and hold
  the change from the booked total. If each result replaced one row, a long session's whole spend would sit at its
  last moment, outside the windows it was spent in.
- *"`loop-runner.ts` adds judge tokens."* → W2 did that (2.0.5). W4 makes an iteration's tokens the run's own spend.
- *"`usage.ts` exposes window share."* → `usage.ts` keeps the samples, which are the window share. Spend shares come
  from the journal.
- *"`ephemeral_1h_input_tokens` recorded per run into `cache_observations`."* → The 1-hour and 5-minute cache writes
  are columns on each spend entry. `cache_observations` keeps its own job: it learns the cache's lifetime from resumed
  sessions. W4 feeds it from the stream instead of from transcript line numbers.

## Rejected

- **Add up the results.** That is the double count this ADR removes.
- **One row per session, replaced by each result.** It loses the time of each spend. A session spans many windows,
  and a fork shares history with its parent.
- **Count only the streamed messages.** That misses compaction and other internal calls, which `modelUsage` covers.
- **Keep the meter in memory.** It forgets everything at each new engine process and it misses loops.
- **Estimate each window's token size from the reported share.** That is a model, not a measurement. Use on other
  devices cannot be seen.
- **The SDK's experimental usage call (`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`) as the source.**
  The SDK says not to rely on it.
- **A separate rate-limit table.** Samples stay `rate_limit_sample` events, which is the one audit trail. The latest
  sample per window is read at boot.
- **Dollars as a metric.** Neo runs on a subscription, so it reports tokens and shares. `budgetWindowUsd` stays the
  proxy it is.
- **Credit or overflow accounting.** Not while Anthropic's credit change is paused (CLAUDE.md).

## Consequences

- The ledger gets the `spend` table at the next free version (v23 today), together with W4's other tables.
- The numbers drop once this goes live, because the double counts are gone. `/usage` and `docs/metrics.md` say from
  which day the numbers are corrected. `tools/metrics-snapshot.ts --corrected` applies the same rule to older
  `dispatch_end` events, session by session.
- The default of `contextPolicy.maxTurns` drops from 200 to 100. The policy used to count transcript lines (about two
  per response). It now counts responses, and the lower default keeps the point where the rule fires (see the spec).
