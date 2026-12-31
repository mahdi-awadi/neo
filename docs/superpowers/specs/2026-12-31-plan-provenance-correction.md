# Plan provenance and safe dismissal correction

Development only · #2381 continues #2379 · ADR 0188

## Goal

Make the reviewed version govern every ordinary plan build and restore the
private workspace's held plan. Keep the operator's previous decisions intact.
The comparison is `cd7b99e9` against its frozen parent `33225759`. The #2380
design at `e0854765` stays parked.

## Interface

Use the existing `applyPlanAction` and todo queue paths. Share one check for
the current plan, its exact bytes and its approval. The card supplies the
reviewed version. The queue binds that approval to one todo and checks it
again before dispatch. The Execute judge still decides whether work is
finished, busy or ambiguous. Its verdict alone cannot authorize a different
file. Keep the existing wizard admission path.

The private workspace supplies the successful mutation's old and new content
to the plan watch after refreshing confined file facts. A path-only observation
can discover a candidate. It cannot prove who wrote a file.

## Acceptance criteria

1. A legacy unapproved plan without exact evidence cannot start or resume
   work through Approve, Execute, Run anyway or Run after it. An unverified
   version can enter review through adoption followed by a separate approval.
2. Historical approved records survive reopening and discovery. Retain prior
   evidence when a different version appears. Never backfill consent from disk.
3. Approval applies to the actual project, folder, path, plan, version and
   exact bytes. A checkbox change, missing file, unavailable confined reader,
   superseded review or unapproved redirect stops a build.
4. Queue admission commits the receipt and todo together. Missing, malformed,
   stale or replayed evidence cannot dispatch work, including after a wait or
   recovery. A valid approval queues once. Cancellation and failed submission
   leave newer versions and their decisions intact.
5. A verified private plan requiring approval blocks subsequent work before
   any implementation write. Reads and permitted plan revisions still work.
   The same hold survives a failed refresh or card delivery and blocks a
   premature ready claim. Recovery parks the original todo on its existing
   review. Only the exact version can release the live confined writer.
   If that writer is gone, cancel the held plan and request a fresh review
   in the project. Cancellation preserves the plan file and starts no work.
6. Candidate dismissal is confirmed and leaves the original in place.
   Cancellation uses its own confirmed action. Only a verified Neo document
   can produce an ordinary archive copy. Stale actions cannot affect a newer
   version. Keep English and Arabic card actions distinct.
7. Explain a refused stale build through the queue's existing reason guide.
   Preserve the unavailable-queue refusal for a card with no resumable writer.
8. Account for all 15 reported failures against the parent. Record focused
   controls, independent review and clean serial results for the exact repaired
   commit. Report inherited failures separately with a remedy and keep a
   failing gate open.
