# Baseline metrics snapshot (W0.7)

`bun tools/metrics-snapshot.ts [--ledger <path>] [--since YYYY-MM-DD] [--json]` prints a read-only
report from the ledger (default `data/ledger.db`, last 30 days). It opens the file with
`readonly: true` and never writes.

It reports, per UTC day and in total: dispatches, ok rate, tokens per dispatch (input + output + cache read + cache creation,
only for dispatches that carry tokens; the count without is shown), split by work class; window share
(the highest `rate_limit_sample` utilisation per window type); and interventions per dispatch
(`decision` rows plus `approval_timeout` events, divided by dispatches). `reopenedIncidents` and
`mergedAgentPrsPerWeek` are 0 until W2/W3.

Data sources: `dispatch_end` events now carry `tokens` (`input`, `output`, `cacheRead`,
`cacheCreation`); older runs have none. The session runner records a `rate_limit_sample` event for
each window type at most once per `rateLimitSampleEveryMs` (15 minutes; a W4.1 config knob later).
Metrics are in tokens and window share, never dollars.
