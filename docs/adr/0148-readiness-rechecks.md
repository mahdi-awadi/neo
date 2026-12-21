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

## Admission after preparation · 21 December 2026

The operator can pause or cancel a queued task while the previous session
writes its handoff. Recheck the queued row, pause, active holds, placement
and any CI assignment before recording an order for the project checkout.
A pause leaves the task queued. Cancellation creates no order. A successful
handoff stays saved so resuming the queue can use it without repeating work.

The queued project checkout can also yield during its initial Git inspection
([ADR 0156](0156-dispatch-git-reads.md)). Keep the claim while Git runs.
Recheck the owner, active turn, SDK identity, branch of a pull request,
queue holds and shutdown state before spending a handoff. Subscribe to
the end of a new commit hold even if that hold began in a sibling worktree.
Recheck again before creating an order if a handoff ran. Direct deliveries,
replays, side lanes and private workspaces retain their existing readers.
