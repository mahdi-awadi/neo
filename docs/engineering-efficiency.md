# Background calls and golden replay accounting

Scheduled live docs sweeps share one gate with the existing loop controller. Neo fingerprints the newest
qualifying non-merge commit by its full object ID and includes audit findings from current source. Older commits
can age out of the display without changing that fingerprint. Neo bounds the entire evidence block and reports
how many display items it omitted. Both the worker and the scheduled judge see the bounded snapshot.

When `quietHours.onChangeOnly` is enabled, the scheduled secretary fingerprints open decisions by their
stable facts before limiting the digest. A decision aging into the daily brief and an increment in reminder
count leave the identity unchanged. The secretary uses its operator queue, while project-scoped decision gates
use their own folder. Customer-tainted decisions are excluded. Neo records reminders for the rows included in
a successfully produced digest after the configured reply sink accepts it. Long questions can appear as
UTF-8 bounded excerpts. Later fires take the omitted decisions from the pending queue. A cap that fits no
actionable content stops before the model call.

Both gates bind their evidence marker to the canonical project folder, loop and effective policy. The controller
holds one active fire per evidence scope. It records only the admitted snapshot after success, so evidence that
appears during the run remains eligible. A failed, interrupted or budget-held fire can retry at the next
eligible trigger. The existing reserve, pace, daily cap and Solo policies continue to govern scheduled billable
work. The worker profiles retain their configured SDK and Claude billing mode.

## Golden reports

`/replay report <cohort> [batch]` and `bun --no-env-file tools/replay.ts golden report <cohort>` include an
all-attempt section for each exact harness revision and configuration. The report retains the historical
graded-run series for quality tracking.

The all-attempt numerator comes from spend journal deltas. Neo joins each booking by replay run ID or exact
dispatch order ID and counts it once. Main, retry, and handoff spans carry the replay or order label. The
reviewer, review votes and tester carry the parent order ID through the shared review runner. Booked deltas
already account for cache reads and writes. The report includes a separate cache-read subtotal.

Verified success requires a completed replay and a passing hidden overlay grade bound to the committed replay
result and the complete task definition, including the brief and size. Failed grades carry the same task
and contract binding. The grader checks the frozen policy hash, including each check's arguments and timeout,
and records the effective verification mode and grading settings. Older receipts without that binding leave
strict proof unavailable. Missing or unreadable task rows retain their known golden attempts and spend and
prevent a complete comparison. New replay rows identify golden or recorded provenance before any work starts.
Neo checks the result HEAD against the dispatch outcome and the grader, requires the frozen project
checks to pass, and counts each verified task once in the matched trial. Additional attempts still spend
tokens. The report shows attempts, successful attempts, distinct verified tasks, failures, unavailable and
incomplete attempts, and observed minutes and interventions.

A missing receipt, a missing or conflicting journal link, invalid usage, a partial provider span, and journal
pruning can leave either metric unknown. The report retains known subtotals and lists coverage gaps. Codex
usage can supply tokens, with USD unknown. Claude's USD figure is a provider-reported proxy. Historical
attempts and external harnesses without a complete receipt retain their historical grades. Per-success spend
is unavailable when there are no verified tasks or the corresponding measurement is incomplete. The new
comparison deltas also require the same task set, attempt counts and grading contract, with equivalent or better verified quality per task.

## Local verification

Run against disposable repositories and synthetic provider results:

```sh
env -u NEO_LIVE -u NEO_SDK_LIVE HOME="$(mktemp -d)" bun --no-env-file test --timeout 120000 \
  ./tests/efficiency-loops.test.ts ./tests/efficiency-golden.test.ts
```

The loop fixture measures actual judge and worker starts through Neo's scheduled path. The golden fixture
uses local sealed Git clones, real checks and hidden overlay grades, and a real spend journal. It supplies
synthetic model usage, including incomplete and conflicting observations, to check reconciliation.
These runs establish engine behavior under controlled inputs. Provider cost, operator time and deployed
behavior require separate measurement.
