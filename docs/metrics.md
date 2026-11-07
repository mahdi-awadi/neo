# Baseline metrics snapshot (W0.7)

`bun tools/metrics-snapshot.ts [--ledger <path>] [--since YYYY-MM-DD] [--json]` prints a read-only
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

Data sources: `dispatch_end` events now carry `tokens` (`input`, `output`, `cacheRead`,
`cacheCreation`); older runs have none. The session runner records a `rate_limit_sample` event for
each window type at most once per `rateLimitSampleEveryMs` (15 minutes; a W4.1 config knob later).
Metrics are in tokens and window share, never dollars.
