# 0185 · One main session per project folder

Accepted for local implementation on 2026-12-30. Extends
[ADR 0182](0182-task-scoped-continuity-and-offline-intelligence.md).

## Context

The queue correctly started a new SDK conversation for each unrelated task, but the
previous idle entry stayed in the registry. The next task appeared as a second project
with a numbered name. A follow-up by name could target the old entry, and the extra
entry could prevent the operator from resuming the project.

## Decision

The queue and `/open` use the resolved directory as the project identity. The registry
allows one open main session for that folder. Existing task, provider and billing checks
still decide whether an SDK conversation can resume.

An unrelated task waits for the current worker to finish. Once the queue has recorded
the new attempt, the registry replaces the exact idle entry in one synchronous operation.
The new order keeps the project name and any chat focus. Its SDK state, controls and
message attribution start fresh. The ledger retains the earlier task and its history.

The queue checks that the new entry replaced the same one it reserved. If another
request changed the session during preparation, the launch must be checked again.
Separate folders with the same basename, side lanes and private worktrees retain
their own identities.

On startup, a snapshot from an older build can contain several entries for one
folder. Neo restores the most recently created entry together with its own order,
SDK provider and message attribution.
