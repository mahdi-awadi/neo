# ADR 0161 · Let requests run between heartbeat steps

Accepted locally on 2026-12-20.

The daemon serves web requests on the same thread that starts its periodic
maintenance. Multiple seconds of login latency lined up with minute boundaries,
particularly when the host was busy reading files from disk. Even independent
steps used to run in a single uninterrupted sequence. Returning a resolved
promise alone would keep the work in the microtask queue.

Yield with `setImmediate` between named steps. Preserve their order, individual
fault boundaries and independent asynchronous work. Rearm the aligned timer
after the sequence ends. Stop before starting any further steps when shutdown
begins during a yield. Skip the reload inventory when no reload is pending.

Measure only the synchronous time inside each step. If their sum reaches the
heartbeat's defensive minimum interval, log the durations under static step
names. No project names or message bodies are included. Network waits and
other tasks running during yields are outside this measure.

The maximum time inside any one step still matters. Large reads and writes
need separate bounds and measurement. Yielding introduces no extra workers,
new provider calls, scheduling interval or changes to admission policy.

## Bound the remaining synchronous work

The engine refreshes open attention items every minute. Commit one refresh
together so a set of projects needs only one durable write. Keep each project's
savepoint and report failures after leaving the writer lock. A failed project
keeps its previous findings. A failed outer commit cannot announce new items.

The periodic restart check can wait on several Git commands. Run the existing
producer on a local reader thread, one request at a time. It uses the daemon's
Git read timeout and receives only the restart comparison inputs. The daemon
still owns all ledger access. A failed read leaves prior findings in place, and
closure prevents any late result from updating a draining daemon. The explicit
`/gated` command still asks for current facts.

The restart scan and the usage reader share the lifecycle code for isolated
reads. Each gets its own thread, no inherited environment or command-line
arguments, and no provider session. A thread starts on demand. A worker exit
rejects the pending request, and the next refresh creates a fresh thread.
