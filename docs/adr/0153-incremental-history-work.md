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
