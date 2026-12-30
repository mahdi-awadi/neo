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

## Preparation before an order exists

A 58.7 s preparation recorded a zero-duration context gate. The ledger also
showed a context downgrade before the order and the first visible wait
appeared 48 s after the claim. The late gate does not include that work.

When a previous handoff already owns the session, time the wait separately.
When changing workers or passing an absolute checkpoint requires another
note before launch, time its creation too. Include each duration only when
that operation occurs. Keep both within total preparation. Show the existing
handoff wait on the queued task as soon as the transfer starts, even if the
next heartbeat is a minute away. A new status does not release the claim,
start the order, skip the note or change the session's context policy.

## Approval timeouts · 21 December 2026

The queue waited two hours on a tool while a message to the same worker
was accepted in 20 ms. Count each recorded timeout in the interval and
summarize the elapsed wait reported by the governor. The wait may have
begun earlier. Preserve missing timings as a count. Exclude command
arguments, reasons and decision text. No message can be matched to the
wait by its order or time alone. An open or manually answered approval
does not produce a timeout.
