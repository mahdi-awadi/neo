# 0128. One liveness check for the wait alert, and an unversioned folder can hand off

Status: accepted (operator order, bug fix, 17 Dec 2026). Build: todo on `dev`, restart-gated (ADR-0054).

Amended by ADR-0167: when a wait names its holder, the holder's state decides the alert, so a live but
silent holder no longer keeps it quiet. A wait with no named holder still uses the liveness check below.

## Context

The console showed "Needs you 3": `#2065`, `#2061` and `#2046` "has waited N min and has not started".
Investigation (read-only ledger queries and code, 17 Dec) found three causes:

- **A. False alert, wrong key.** The alert stays quiet while a live run holds the folder
  (`liveRunIn`, `todo-queue.ts` ~1495). It looked up `registry.get(t.orderId)`. The registry keys a session by
  the order that first created it, and later todos reuse the folder's session (`dispatch.ts` ~1431). The lookup
  missed, so a live run looked like a leftover. The card itself said "Held by #2060 (running)".
- **B. False alert, a wait reason missing.** `finishing a commit` (a live run committing its own work, at most
  30 min) was not a holder wait, so the 10 min already spent quietly behind that run counted.
- **C. Real stall.** `research` could never start. Its folder (`/home/neo/agent/desks/research`) is git-ignored by
  `/home/neo/.gitignore`. `uncommittedIn` returns `undefined` for an ignored folder (ADR-0048), and
  `dispatch.ts` ~1163 read that as "unsafe", which blocks the handoff the old session needs. The wait text said
  "git could not be read"; git reads fine. The condition never changes, so the todo never starts.

## Decision

1. **One liveness check.** A single `liveHolderIn(folder)` (a running main-lane todo in the ledger **and** the
   folder's session `running`, found by folder, not by order id) answers both "is the card's holder live" and
   "may the alert stay quiet". `finishing a commit` joins `HOLDER_WAITS`.
2. **A three-state git read** next to `uncommittedIn`: `repo`, `unversioned` (a folder inside a working repo
   that the repo ignores) or `unreadable` (not in any repo, a missing folder, a timeout, a signal or any other git
   failure: fail closed). A handoff treats `unversioned` as safe with no file list. `unreadable` still blocks.

## Rejected

- Raising `todoWaitAlertMs`: hides the symptom; a real stall would alert late.
- Un-ignoring `/agent/`: the ignore is intended (desks hold working files, not source). A handoff must not need the
  repo to track the desk, so the engine reads the ignore as "nothing versioned to lose". A desk in no repo at all
  stays `unreadable`: that is a real git problem, not an ignore.
- Treating `undefined` as safe everywhere: `unreadable` (a broken repo) must still fail closed.

## Consequences

The alert fires only for a todo that waits while no live run holds its folder. A todo in an ignored desk folder
can start. Not changed: a wait keeps its first start time when the reason changes (`todo-queue.ts` ~1465, on
purpose).

## Direct sessions and background tasks · 21 December 2026

One queued task waited behind a direct order. The order was awaiting
permission when the task arrived. Later its foreground turn ended but
a background command kept checking a workflow. The queue correctly held
the slot. The status line said nothing was in flight and the long-wait
card suggested retrying. The workflow was still making progress.

Check for an attached active worker as well as a running queued task.
A registry entry on its own remains insufficient. Distinguish tool
approvals and background tasks from a generic slot wait in the receipt,
queue and timing report. Recheck even if admission still returns the
same reason. Keep the original queue time. Close an obsolete retry
card while the hold is present. If the worker disappears and the task
still cannot start, the wait can alert again immediately.

Show how many background tasks the SDK still tracks between turns.
This count cannot establish progress. After a long silence, send one
informational notice with no command text or termination advice.
The existing file-check warning takes precedence. Do not send queued
work into a session while an approval or a background task holds it.
