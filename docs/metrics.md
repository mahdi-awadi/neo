# Command timing

See the [20–21 December 2026 measurements](benchmarks/2026-12-20.md) for
live observations, controlled queue comparisons and their limits.

```sh
bun --no-env-file tools/command-timing.ts
bun --no-env-file tools/command-timing.ts --ledger data/ledger.db --since 2026-12-19 --until 2026-12-20T12:00:00Z --project example
```

The report uses a read-only SQLite transaction. It prints counts and nearest-rank
p50, p95, p99 and maximum milliseconds. The default window covers the previous 24
hours. A UTC date starts at midnight. The lower bound is inclusive and the upper
bound exclusive. An optional project name matches the queue project and the exact
last folder component for orders and messages. Projects with the same basename
share a report. Output omits names, identifiers, text, paths and tool arguments.

* **Queue** includes todos created in the window. It measures creation to the
  first recorded claim and first recorded start, and the time between them.
  `firstWait` counts the first wait reason before a start, including pending
  tasks. It can miss waits behind an earlier task. Holds and retries count toward
  elapsed time. Repeated claims before launch can reflect polling. Extra starts
  are counted separately.
* **Launches** groups operator orders by queue association, SDK and first session
  mode. An order can be created well after the todo. `orderToSession` measures
  from that point to the runner's first session start. `dispatchToSession` starts
  at the dispatch event. Preparation includes the index wait, context gate and
  context pack. Before creating an order Neo may wait for an earlier session to
  finish writing its note (`priorHandoff`) or require a new continuity note to
  change workers or context sizes (`transitionHandoff`). Only launches that
  take these paths contribute samples. A zero in the later context gate can
  still follow a long handoff. These intervals are included in preparation.
  A repeated session start closes the first
  sample and cannot supply its missing observations.
* **SDK observations** start at session start. Ready means Claude initialization or
  Codex thread start. Activity is the earlier of a main assistant text block and a
  tool request. A first tool request can still require approval. Context is the
  earlier instrumentation for Claude session IDs and can arrive as late as a result.
* **Forwarding** measures accepted `project_message` calls through delivery to
  a live session, join or resume. `heldForApproval` counts accepted messages
  explicitly tagged as waiting for tool approval. Older builds did not record
  this tag, so zero does not rule out a wait.
* **Approval timeouts** include unanswered tool requests that timed out
  during the window. `approvalTimeouts.waited` measures the entire wait,
  even if it began before the window. A missing or invalid duration
  contributes to `missingTiming`. Open and manually answered requests are
  outside this count. A timeout and a message to the same worker can occur
  hours apart.
* **Follow-ups** measure time from enqueue until
  Claude pulls the input or Codex is about to start its next turn, including
  setup. These include other engine inputs. Claude can pull a message before it
  can act on it. No one-to-one correlation between these groups is implied.

Compare matching windows, SDKs and modes. A zero sample count means no measurement.
`withoutStart` counts missing observations, including held, cancelled or incomplete
work. Retention and old builds may also leave gaps. Check those counts and the
sample sizes alongside the percentiles. Times from separate distributions cannot
be added. Web readiness, network time, task completion and developer time require
their own measurements.

# Baseline metrics snapshot (W0.7)

`bun tools/metrics-snapshot.ts [--ledger <path>] [--since YYYY-MM-DD] [--json] [--corrected]` prints a read-only
report from the ledger (default `data/ledger.db`, last 30 days). It opens the file with
`readonly: true` and never writes.

It reports, per UTC day and in total: dispatches, ok rate, tokens per dispatch (input + output + cache read + cache creation,
only for dispatches that carry tokens; the count without is shown), split by work class; window share
(the highest `rate_limit_sample` utilisation per window type); and interventions per dispatch
(`decision` rows plus `approval_timeout` events, divided by dispatches). `reopenedIncidents` is the number of
`incident_reopened` events in the window (WCCA W2, ADR-0086: an incident seen again after its fix went out); the
same number is in `--json`.

**PR metrics** (WCCA W3, ADR-0097, spec §11). From the `pr_links` table, over the same window: `mergedAgentPrsPerWeek`
(links with origin `agent` merged in the window, divided by the weeks in the window); `medianHoursReadyToMerge`
(ready = the end of the link's newest todo that ended `done` before the merge; `mergedWithoutReady` links have none and
are left out); `interventionsPerPr` (rounds, plus the decisions and `approval_timeout` events of the link's orders,
per merged link); `roundsPerPr`; and the open dependency PRs: `depOpen`, `depMedianAgeDays`, `depOldestDays` (age
since the engine first saw the PR). A ratio with no PR behind it is `null` in `--json` and `-` in the text. A ledger
below v21 has no PR data: the numbers are 0 and the old note "until W3" is shown.

**Tokens per verified-solved task** (WCCA W1, ADR-0085, spec 6.9). The snapshot's `verified` object (also the last
text line) counts, over the same window, the todos whose orders ran, how many were `solved` (verdict `ready` or
`no_change_needed`), `unreported` ones, `claimMismatch`, `orders`, `totalTokens` (every attempt, retry, review and
diagnosis), `tokensPerSolved` and `solvedOnlyTokensPerSolved`. It is the same `verifiedStats` the `/usage` command uses
(`/usage` adds one line per project with verification on, last 7 days). `null` when nothing was solved.

`verified.withoutVerdict` counts tasks for which **none** of the attempts in the cohort has a recorded verdict. It is omitted at zero. A retry with a verdict removes the task from this count. An explicit `unreported` verdict counts separately. Read this figure alongside solved totals before interpreting an apparent drop in success. A dispatch can finish while verification is disabled, and missing evidence cannot establish a failure or a verified solve.

**Scorecard and review fix rate** (ADR-0115, spec §5, §6 1.6). `scorecard` (`src/engine/verify-scorecard.ts`) is
pure over the ledger, with no model call. It counts one project's orders that have `verify_mode` set, with an outcome
in the window (`outcomes.at`). It reports:

- `verdicts`: the count per order verdict.
- `mismatch` and `mismatchRate`: orders whose claim differs from the verdict, over the orders with a verdict (`null`
  when none has one).
- `unreported`: orders with the verdict `unreported`.
- `contracts`: `agreed` (orders whose todo has at least one agreed required item) over `eligible` (orders of a
  `standard` or `big` todo).
- `tester`: the tester evidence rows as `pass`, `fail` and `unknown`.
- `fixRate`: per review profile (`review`, `review-vote`, `review-settle`), `fixed` over `total`. It counts the kept
  findings created in the window that are resolved (`fixed`, `persisted`, `dropped`). A finding still open when its
  todo ended (done, failed or cancelled) counts as expired: in `total`, not fixed. Findings still open on a live todo
  are not counted.

Where it shows: `/usage` (one `verdicts …` line under each verified project line, with `verify.scorecard.enabled`, over
`verify.scorecard.days`; a window other than 7 days names its days), the console project view (a Scorecard section)
and `/project` (a `scorecard:` line), both with the same knob, and `/verify score [project] [days]` (the full card,
one part per line, on demand). Every number is an LTR isolate.

Data sources: `dispatch_end` events now carry `tokens` (`input`, `output`, `cacheRead`,
`cacheCreation`); older runs have none. The session runner records a `rate_limit_sample` event for
each window type at most once per `rateLimitSampleEveryMs` (15 minutes; a W4.1 config knob later).
Metrics are in tokens and window share, never dollars.

**Spend journal numbers** (WCCA W4, ADR-0090, spec 11.5). From the `spend` table (ledger v23), read-only, in the snapshot's
`spend` object (also a text block). It is absent on a ledger with no journal rows. The journal started on the date in
`spend.journalStart`: the first journal row. Before that date only the old `dispatch_end` figures exist, and they
count a resumed session's running total again, so they can be too high. Per UTC day and in total:

- `tokens`: the sum of journal `total` (input + output + cache read + cache write).
- `directTokens`: tokens of direct sessions (source `direct`, booked by `tools/usage/meter.ts`, ADR-0113). `tokens`, the shares and the cache figures leave them out, so they stay Neo-only.
- `spendShare`: each work class's and each source's part of `tokens`, 0 to 1.
- `cacheReadShare`: cache-read tokens divided by the input side (input + cache read + cache write).
- `freshStartCacheShare`: the same share over the first call of fresh queries only (rows with a `first_call`).
- `minutesPerSolved`: the mean time from the first order's creation to the last order's end, over the todos solved in
  the window (verdict `ready` or `no_change_needed`), counted on the day of the last end. `null` with none solved.

`windowShare` is unchanged: it is still the highest sampled utilisation, not a journal figure.

`--corrected` books the old `dispatch_end` tokens again, per session, with the same rule as the journal (`spendDelta`:
a session's first reading is fresh, a later one is booked as its difference from the one before, a lower one as a
restart). It adds those to `tokens` for the time before the journal started, and sets `spend.corrected`. It never
touches journal rows, so nothing is counted twice.

`verified` takes an order's tokens from the journal when the order has rows there (its reviews are booked to the order,
so they are not added again). An order with no journal rows keeps the outcome's tokens plus its verifications'. When
the window mixes both, `verified.uncorrected` counts the second kind and `verifiedLine` ends with
"N uncorrected"; a window with only one kind has no such field.

**Deploy numbers** (WCCA W5, ADR-0096, spec 10.5). From the `deploys` table and the `deploy_state` and `deploy_refused`
events, read-only, in the snapshot's `deploy` object (also a text block). The block is absent when the window has no
deploy rows. Only rows of kind `deploy` count as deploys; `rollback` rows are counted apart (`rollbackRows`).

- `weeks`, `total`: deploys created in the window per UTC week (the Monday's date), by the state they are in now.
- `reachedUp`: deploys that are `live`, or that failed after `up` started. A deploy that stopped at `preflight`,
  `pull`, `backup` or `migrate` never changed the running services, so it is not counted. A deploy still running is
  not counted yet.
- `failedAfterUp`: of those, the ones in `rolled_back`, `rollback_failed`, `needs_operator` or `failed`.
- `changeFailureRate`: `failedAfterUp` divided by `reachedUp`; `null` when none reached `up`.
- `medianMinutesToLive`: median of (end of the deploy minus its approval time) over the `live` deploys.
- `meanMinutesNeedsOperatorToResolved`: mean time from the `deploy_state` event that entered `needs_operator` to the
  next event that left it. A deploy still waiting is not in the mean.
- `automaticRollbacks`: deploys that went from `deploying` or `verifying` to `rolling_back` (the engine's own
  decision). A rollback the operator chose from `needs_operator` is not counted.
- `refusedByReason`: `deploy_refused` events by their reason text.

**Change-set numbers** (WCCA W6, spec 10.5). From the `changesets`, `changeset_legs` and `compat_cells` tables and the
`deploy_state` events, read-only, in the snapshot's `changesets` object (also a text block). The block is absent when
the window has no change-set rows.

- `months`, `total`: change-sets created in the window, per UTC month (`YYYY-MM`), by the state they are in now.
- `medianHoursApprovedToDone`: median of (end minus approval) over the `done` change-sets; null with none.
- `medianHoursLegHeld`: median hours from the creation of a leg (it starts `held`) to its start; a leg that never
  started is not in the median.
- `legFailureByRole`: per role (`provider`, `expand`, `consumer`, `contract`), the legs created in the window, how many
  are `failed` now, and the share. A leg that failed and was retried is not counted.
- `skippedContractLegs`: contract legs that ended `skipped` (the operator kept both contracts).
- `cells`: compatibility cells stored in the window, by result (`pass`, `fail`, `unavailable`). A cache hit reads a
  row and writes none, so cached cells are not counted.
- `deploysRefusedByCompat`: W5 proposals that went `checking` to `failed` with a reason that starts "the compatibility
  check" (the W6 compatibility step stopped them).

**Replay cohorts** (spec 10, 11.3). `bun tools/replay.ts cohort add|list|remove` and `report <cohort> [--batch <id>]
[--json]` work on the ledger (`--ledger <path>`); `report` is read-only and prints the same data as `/replay report`.
A batch never starts from the tool: `/replay run <cohort> [label]` is admin only, needs `replay.enabled`, and spends tokens.
