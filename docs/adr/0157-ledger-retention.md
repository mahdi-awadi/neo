# ADR 0157 · Bound the cost of retaining delivery history

Accepted for local development on 2026-12-20.

Saving one Telegram reply route used to assemble up to 20,000 retained identifiers and test
each existing row against that set. Event cleanup did the same with 50,000 identifiers. Both
run synchronously on the command path. A route or dispatcher report also committed before
cleanup, so a failed eviction could leave a durable write behind a reported error.

Select the excess oldest rows by timestamp, breaking ties by insertion order. An empty excess
skips the sort. SQLite can walk the existing time index for events. Keep the existing event
cleanup interval and the one-insert path between cleanups. This change needs no new schema.
Write each route or cross-chat binding and its eviction in a single transaction. Warm the bounded
route cache only after a successful write or a ledger hit.

For dispatcher history and finished tasks, the first expired ID in descending order is the
inclusive cutoff. An absent cutoff deletes nothing. Only delivered reports and done or cancelled
tasks count toward their respective windows. Keep all existing protections for referenced tasks.
Queue a report and trim its history in one commit.

Only launching work or changing its order binding can conflict with a workspace consumer during
a task update. Within the transaction, check for an open consumer before walking a continuation
chain. With a matching hold, the same launch and order restrictions still apply.

## Cleanup on a busy ledger · 21 December 2026

SQLite acquires a write lock even for a deletion that affects zero rows.
On the heartbeat, first check whether an eligible attention item exists.
For the history feed, the difference between the oldest ID and the
sequence watermark gives an upper bound on the number of rows. Check the
actual count if that bound leaves room for expired entries. This also
handles gaps after earlier cleanup. The deletion still computes the
cutoff itself. A concurrent change can delay cleanup until a later pass
without making the current pass delete a protected row.
