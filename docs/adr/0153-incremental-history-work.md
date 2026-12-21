# ADR 0153 · Check changed history chunks between indexing passes

Accepted locally on 2026-12-20.

A pass that added one text still joined the complete chunk, vector and point tables
several times on the daemon thread. Keep an index of missing work in SQLite TEMP
tables on the history connection. It contains model tags, chunk IDs, counts and flags.
The source tables remain authoritative. No durable schema migration is required.

Build the first index in `indexer.sliceRows` batches. Yield between transactions for
incoming commands. Temporary triggers record affected IDs, including all chunks sharing
a newly embedded text and any change to a keyword-only classification. Recheck those IDs
in the same transaction as the read. A rollback restores both the source data and the
work index. A write from a different connection changes SQLite's data version, so the
next read rebuilds. Retiring a model releases its temporary rows.

A synchronous read during initialization must finish the missing work before answering.
The indexer and semantic search can prepare it in slices. An empty store has full coverage,
and keyword-only chunks stay out of both the embedding queue and the coverage denominator.
Use SQLite's direct change count when reporting modified rows, since the connection also
records trigger writes. Explicitly finalize retained statements when the store closes.

## Code references · 21 December 2026

The paths step wrote a new lock heartbeat and a result for each reference.
In a replay of 192 references to one path, Git ran six times but the daemon
could go several seconds without servicing a timer. Git also ran after
the lock check, so a long final read could lose ownership before the write.

Mark references pending in the transaction that advances the repository
cursor. A failed write now leaves the old cursor available for a retry.
Renew the writer lock before each Git operation and after the last read,
immediately before committing results. Keep Git outside the transaction.
Group results within the existing 50-row read limit and the configured
slice size. Yield to incoming commands between slices. A failed Git read
leaves the affected references pending and other repositories can proceed.

Resolve HEAD once per project and pass. Read the first-parent log at that
commit only when an anchor is missing. Compare a named line range first
and search outward for moves, preserving the earlier match on a tie.
Whole-file checks stop at the first difference. Both forms still ignore
trailing whitespace.

The daemon can prefetch immutable Git blobs for one project in a slice
with a single `git cat-file --batch`. Only full commit IDs and single-line
paths enter the pipe. Give the command finite input and close stdin. Parse
lengths in bytes and preserve UTF-8 marks inside the output across pipe
reads. Reject ambiguous framing, truncated output and decoding errors.
Resolve missing entries through the ordinary per-file query, which can
distinguish absence from failure. Keep the existing timeout and bypass
batching for custom executors or explicit Git routing. The default accepted
batch size is 8 MiB including framing. Set `history.provenance.batchBytes`
to zero for individual reads. The same saved results and query-time rules
apply in either mode.
