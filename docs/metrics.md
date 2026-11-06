# Baseline metrics snapshot (W0.7)

`bun tools/metrics-snapshot.ts [--ledger <path>] [--since YYYY-MM-DD] [--json]` prints a read-only
report from the ledger (default `data/ledger.db`, last 30 days). It opens the file with
`readonly: true` and never writes.

It reports, per UTC day and in total: dispatches, ok rate, tokens per dispatch (input + output + cache read + cache creation,
only for dispatches that carry tokens; the count without is shown), split by work class; window share
(the highest `rate_limit_sample` utilisation per window type); and interventions per dispatch
(`decision` rows plus `approval_timeout` events, divided by dispatches). `reopenedIncidents` is the number of
`incident_reopened` events in the window (WCCA W2, ADR-0086: an incident seen again after its fix went out); the
same number is in `--json`. `mergedAgentPrsPerWeek` is 0 until W3.

**Tokens per verified-solved task** (WCCA W1, ADR-0085, spec 6.9). The snapshot's `verified` object (also the last
text line) counts, over the same window, the todos whose orders ran, how many were `solved` (verdict `ready` or
`no_change_needed`), `unreported` ones, `claimMismatch`, `orders`, `totalTokens` (every attempt, retry, review and
diagnosis), `tokensPerSolved` and `solvedOnlyTokensPerSolved`. It is the same `verifiedStats` the `/usage` command uses
(`/usage` adds one line per project with verification on, last 7 days). `null` when nothing was solved.

Data sources: `dispatch_end` events now carry `tokens` (`input`, `output`, `cacheRead`,
`cacheCreation`); older runs have none. The session runner records a `rate_limit_sample` event for
each window type at most once per `rateLimitSampleEveryMs` (15 minutes; a W4.1 config knob later).
Metrics are in tokens and window share, never dollars.
