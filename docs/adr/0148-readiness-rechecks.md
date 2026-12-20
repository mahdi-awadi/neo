# ADR 0148 · Keep readiness checks fast and count one waiting interval

Accepted locally on 2026-12-20.

The queue reconsiders a waiting project on every pump. A repeated refusal can release
and reacquire a placement hundreds of times before a worker ever starts. Treat repeated
`eligible` and `claimed` observations within the same claimed phase as a single interval.
The first timestamp remains the start of the wait. A retry or other phase change opens a
new interval. The event series records engine time throughout the wait and counts actual
starts separately. Historical rows are unchanged.

Keep the readiness checks on every pump so a repaired repository or completed handoff can
release work immediately. Verify repository readability when a worker switch actually
requires it, including absolute checkpoints. The normal keep decision and an active wait
need no full working tree scan. Expired-session recovery independently checks the tree
after verifying the session and transcript evidence.
