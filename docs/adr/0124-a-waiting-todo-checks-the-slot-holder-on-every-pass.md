# A waiting todo checks who holds the project's slot on every pass, from one holder read

**Status:** accepted for build (bug: waselni #1639 waited 176 min on "exclusive run", 28 Nov 2026).
**Spec:** `docs/superpowers/specs/2026-11-28-queue-hold-self-heals.md`.
**Builds on:** ADR-0057 (lanes), ADR-0109 (main todos share the queue, `queue-main-workspace.ts`), ADR-0052 (held
plans), commits c265808 and 9a4b990 (a settled session is closed for a waiting todo), 46c0a70 (no alert behind a live todo).

## Context

The admission code counts every open main-lane session (registry status `running`) as the project's exclusive run.
An open session that has **settled** (CONTEXT.md: SDK idle, no background task) still has status `running`, so it
holds the slot for nothing. A retire step for this exists (c265808), but it runs only when the todo's wait reason
CHANGES: `release()` returns early when the reason is unchanged, and the claim-wait branch (todo-queue.ts ~768) never
reaches it. In #1639 the session was mid-turn at the first refusal, settled 3 h later, and nothing checked again.
The long-wait alert read only `ledger.mainAdmissionOwners()`. That read does not show registry sessions, so the
alert said "no run is recorded; tap retry". Retry does not run the retire step, so that advice was wrong.

## Decision

1. **One holder read.** A pure classifier `slotHolders()` (new `src/engine/slot-holders.ts`) turns the admission
   adapter's own owner rows for a folder (`QueueMainWorkspace.holders(folder)`, the same `owners()` that admission
   counts) into holders of six kinds: `todo`, `turn`, `background`, `operator`, `settled`, `leftover`. Each holder has
   `live`, `retirable` and a plain-words `label`. The retire step, the alert's "Held by" text and the alert exemption
   (`liveRunIn`) all read this one result. Nothing else re-derives the holder.
2. **Level-triggered retire.** On every `release()` pass that does not start the head todo and whose reason is a
   session-hold reason, each `retirable` holder is closed gracefully (`close()`: the run ends as done; the SDK session
   stays resumable). The check does not depend on a change in the wait note. `todo retry` reaches it at once through
   `pump()`. It is idempotent: a closed session is never `retirable` again.
3. **Bounded exclusions.** A background task keeps a session live only within `workerShell.bgWaitCeilingMs` of its
   last activity (the bound at which `settleUnlessBackground` stops waiting). A session held at a plan or blocked
   on the operator is never retired (as now). Side-lane, customer, worktree and company sessions are never retired.

## Considered options

- **A timed reaper in `idle.ts`** (close any settled `running` session after N minutes). Rejected: it does not know
  if a todo waits. It would close the operator's sessions when nothing is queued, or leave the queue blocked for N
  minutes when a todo is queued. The idle sweep keeps its own job.
- **A shorter grace.** Rejected: #1639 did not fail because the grace was too long. It failed because the check never ran
  again. A shorter grace only closes sessions sooner after a turn ends.
- **Restart-only recovery** (the in-memory hold ends with the process). Rejected: a restart needs the operator's approval and stops
  all live work. The holder is visible to the engine now, so the engine fixes it now.
- **Re-time the wait note** (rewrite `todo-wait:<id>` on each pass so the edge check fires again). Rejected: it puts a
  write on every tick, and `since` loses its meaning (the alert measures from it). It also hides the real bug, which is that the check
  depends on a change.
- **Edit the ledger meta by hand** (delete the wait note to re-trigger). Rejected: a manual fix for one incident.
  The next settled session blocks again.
- **Deliver the waiting todo into the settled session** (count it as idle). Rejected: a brief delivered into an open
  session ends `delivered` with no verdict, no finalization and no verify (W6 review). The session may also be the
  operator's own conversation. A fresh canonical run resumes the same SDK session anyway.
- **Classify in `queue-main-workspace.ts` itself.** Rejected: admission must stay a counter of owners. The liveness
  rules (grace, background ceiling, controls) are queue policy. Keeping them in a pure module makes them testable
  without the adapter.

## Consequences

- An operator who replies more than 30 s after a turn ended, while a todo waits, finds the session retired. Their
  message queues behind the todo (FIFO), and the todo resumes the same SDK conversation. This was already true for
  the first refusal. It is now true on every pass.
- A ghost background-task entry (a task whose end notification never came) can delay a retire. The maximum delay is
  the background ceiling. With a ceiling of 0, it is never retired. The alert then names the task.

## Interim step built (2 Dec 2026, eticket-v3 #1821 and #1825)

The same fault held eticket-v3: its project session was mid-turn when the todos first waited, ended its turn at
04:34, and the wait stayed `exclusive_run`, so no pass looked at the holder again. The core of this ADR is built as
a small step: `retireSettledHolder` in `todo-queue.ts` runs on every refused pass of the head todo (also when the
reason is unchanged), and `parkedSessionOf` never counts a session with a running or backgrounded tool as settled.
Not built yet: `slot-holders.ts`, the holder-naming alert and the background ceiling (they stay behind Approve & build).
