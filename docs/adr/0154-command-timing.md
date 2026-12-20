# ADR 0154 · Measure queue, launch and follow-up waits separately

Accepted locally on 2026-12-20.

A project message may wake a session or steer a running one. Queue admission may wait
for an earlier owner, preparation or a handoff. The first SDK context event on older
workers can even come from a result. None of those events alone measures when a
worker begins responding to a new request.

Record at most one ready, text and tool observation per launch on the initial turn.
Only the phase is stored in the new event data. Separate the time to accept a project
message from the time an input spends waiting for SDK handoff. The latter covers
engine-generated follow-ups too. Use monotonic time for durations within a process.
Keep the ledger's UTC timestamps for cross-event intervals. Observation failures
cannot reject a message or fail a worker. No payload, worker settings, execution
priority, policy or admission rule changes.

The [timing report](../metrics.md#command-timing) reads a single SQLite snapshot
without migration. Keep cohorts tied to their creation window, account for absent
starts and extra attempts, and separate old context events from actual startup marks.
Never join individual user messages to tool activity by row proximity. A queue
claim is a readiness check, a tool request can be refused, and a Claude input can
be pulled while another tool is still running. These observations cannot establish
time to completed work, first token or human time saved.
