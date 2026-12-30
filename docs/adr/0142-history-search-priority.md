# ADR 0142 · Give interactive history searches priority over catch-up

Accepted for local development on 2026-12-19.

Indexing had its own short retry timer and could issue up to sixteen embedding batches and eight
upload batches per pass by default. The gate released the query slot as soon as the embedding
arrived, while the vector service was still working on the query. A concurrent batch also made
cached searches lose meaning matches without looking in the cache.

Keep the query slot through vector lookup and release it on every exit. A search arriving during
an embedding batch can use the existing model-specific query cache. A cache miss still returns
keyword results immediately. Protect a follow-up for the configured embedding query timeout.

Allow catch-up only when the query gate is quiet, the one-minute host load does not exceed
available parallelism and the health monitor has no recent lag, memory or ledger pressure.
A late sample slows catch-up immediately. The existing recovery count restores it independently
of alert suppression. Recheck before another batch and when a short timer fires. During pressure
normal heartbeat passes still admit one embedding and one upload batch per model. Deletions,
safety checks and operator work retain their schedules. This can increase indexing delay.

Repository discovery for the memory view and history shares one in-flight request. A failed
discovery retains the last display list and reports a failure to the history walk. No search
or discovery failure extends the lifetime of a worker or clears a pending task.

Compare history pass timings, search modes and backlog after activation. Host load also includes
unrelated processes and I/O waits. This policy cannot bound the duration of a single SQLite call,
an existing external build or a remote service request.
