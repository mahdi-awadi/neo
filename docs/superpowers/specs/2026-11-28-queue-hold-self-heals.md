# A stale "exclusive run" hold heals itself, and the alert names the real holder (ADR-0124)

Bug: waselni todo #1639 waited 176 min with "Waiting: exclusive run". Nothing ran. Operator order: fix it for good,
make it heal itself, and make the `todo_wait` alert name the real holder. Decision and rejected options: ADR-0124.

## Facts (checked in code and ledger, 28 Nov)

- Holder: registry session `e2ce8b4e` (waselni, a plan-execution run with no lane, status `running`). Its last worker
  event was at 16:11:54 (`worker_context_window`). It had no running todo, no pending finalization and no worktree.
  `ledger.mainAdmissionOwners()` did not show it. Only the adapter `owners()` (queue-main-workspace.ts:70-99) shows
  it. That function makes every `running` main session a canonical owner, so `exclusiveRunActive` is true (:138).
- The retire step (todo-queue.ts:556-564, `parkedSessionOf` :247) runs only inside `refusedWait`. Two paths skip it:
  `release()` returns early when the wait reason is unchanged (:954), and the claim-wait branch returns without
  calling it (:768). The first refusal (13:17) found the session mid-turn. After that, nothing checked again.
  `todo retry` (:1982) only calls `pump()`, so it also never reached the retire step.
- `parkedSessionOf` ignores background tasks (`control.tools.liveBackground()`). Between turns, `active()` is false
  even while a backgrounded shell runs (session-runner.ts:2164-2212).
- `waitHolder` (:1470) and `liveRunIn` (:1464) read only the ledger. So the alert said "no run is recorded; tap retry",
  which was wrong.
- `close()` only ends the input channel, with no interrupt (session-runner.ts:2273). An ok-ended canonical run is
  set `idle` and stays registered (dispatch.ts:2910-2916). Its `sdkSessionId` was saved earlier, so the next canonical
  run resumes it (`claim` → `resume: registry.findByFolder`, queue-main-workspace.ts:237).
- `lastActivityAt` moves only on streamed SDK events, deliveries and ends (dispatch.ts:2359, registry.ts:238-270).
  The live retire worked on gold #1635 and aqela #1644, so the clock does age between turns.
- Gold #1647 was a real running todo with live children. It must stay untouched.

## Terms

- **Settled** (CONTEXT.md:166) is the state of the session that holds the slot for nothing. Do not say "parked":
  CONTEXT.md uses that word for a todo waiting on a decision (:276, :647). In code, `parkedSessionOf` becomes the
  holder kind `settled`. The ledger event keeps its name, `session_retired_for_queue`.
- New term **Slot holder**: what holds a project's main lane, so that a queued todo cannot start. Plan step 6 adds it.

## Design: one seam

`src/engine/slot-holders.ts` (new, pure: reads only what it is given):

```ts
export type SlotHolderKind = "todo" | "turn" | "background" | "operator" | "settled" | "leftover";
export interface SlotHolder { kind: SlotHolderKind; key: string; sessionId?: string; todoId?: number;
  live: boolean; retirable: boolean; label: string }
export function slotHolders(folder: string, owners: readonly AdmissionOwner[], d: {
  ledger: Pick<Ledger, "todoByOrder" | "listTodos">; registry: Pick<Registry, "get" | "getControl" | "getDefault">;
  now: number; graceMs: number; bgCeilingMs: number; closedAt(sessionId: string): number | undefined }): SlotHolder[];
export const SETTLED_GRACE_MS = 30_000; // was PARKED_GRACE_MS, same value
```

`owners` comes from the new `QueueMainWorkspace.holders(folder)`. It returns `owners()` filtered to `main &&
folder === folder`, and adds `since` to in-memory claims (claim time). Admission counts the same owners, so the
alert never names something that admission did not count. Without an adapter (test fakes only, because the daemon
always composes one, daemon.ts:233), the queue passes `ledger.mainAdmissionOwners()` for the folder. In that mode,
a settled session is not busy, so it gets the brief and nothing stalls. That mode needs no retire step.

Classification of one owner. The first rule that matches wins. `s` = the registry session, `c` = its control.

| Kind | When | live | retirable |
|---|---|---|---|
| `todo` | A running main todo's order (its session is running or not yet bound), or a durable worktree/consumer row | yes | no |
| `leftover` | A ledger running/finalizing order with no running session here; no handle past the grace since `startedAt`; an in-memory claim past the grace; `closedAt` past the grace and still running | no | no |
| `turn` | `c.active()`, `c.queued() > 0`, no handle within the grace, a claim within the grace, or `closedAt` within the grace | yes | no |
| `operator` | `c.held()` (plan) or `s.blockedOn` | no | no |
| `background` | `c.tools?.liveBackground?.()` is not empty, and `bgCeilingMs > 0` with `now − lastActivityAt < bgCeilingMs` (or `bgCeilingMs = 0`) | `bgCeilingMs > 0` | no |
| `settled` | Anything else, including background past the ceiling | when quiet < grace | quiet ≥ grace, no lane, not `customerDriven`, source not `customer`, no `mainWorkspace`, not `registry.getDefault()`, and `c.close` or `c.interrupt` present |

A missing `tools` or `liveBackground` (old fakes, Codex) means no background task.

Labels name the todo id or the session name and id prefix, the time (UTC, HH:MM), and what ends the hold:
- `turn`: "session waselni (e2ce8b4e) is in a turn, active 16:11"
- `background`: "… waits on a background task (log …) since 16:11"
- `operator`: "… waits for your answer: plan docs/… / approval / decision"
- `settled`: "… idle since 16:11; the queue closes it now"
- `leftover`: say which case it is (no live handle / a start that never finished / closed at HH:MM but has not ended /
  #N recorded running with no live run in this process), then the action: `/kill <name>` for a session. For a
  ledger leftover, keep today's text.

Wiring in `todo-queue.ts` (one owner of the file):
1. **Retire, one call site.** In `release()`, after `releaseOnce`, BEFORE the early return on an unchanged note. If
   `r.waits` is in `SESSION_HOLD_REASONS` and a head todo exists, close each `retirable` holder: set `closedAt`
   (in-memory map), call `close()` (else `interrupt()`), and record `session_retired_for_queue`
   `{project, todo, session, reason}`. If close throws, record `session_retire_failed` once per session, and the next
   pass tries again. Remove the retire block from `refusedWait`. Delete `parkedSessionOf`.
2. **`waitHolder`** returns the holders' labels joined with "; ". With no holder, it says "nothing holds the folder now;
   it starts at the next check". Never "tap retry".
3. **`liveRunIn(folder)`** = `holdersOf(folder).some(h => h.live)`. `holdersOf` is the one helper that calls
   `slotHolders`.

## Acceptance criteria

1. Regression #1639: a todo is refused with `exclusive_run` while the session is mid-turn. The session then settles.
   On the first pass after the grace, the session is closed exactly once and `session_retired_for_queue` is recorded.
   The note did not change between the passes. After the run ends (status `idle`), the next pass starts the todo.
2. The claim-wait branch (:768) and the unchanged-note early return no longer skip the check. A test drives each path.
3. `todo retry <id>` on a waiting queued todo runs the check in that same `pump()`. A settled holder is closed
   without waiting for a tick.
4. More passes after a close do not call `close()` again and do not record a second event (idempotent).
5. These are never closed: a session in a turn or with queued follow-ups, a session held at a plan or `blockedOn`,
   a running todo's session (gold #1647 shape), side-lane, customer, `customerDriven`, worktree and company sessions.
   A session with a live background task is not closed within `bgCeilingMs`. Past the ceiling it is closed.
6. The `todo_wait` detail "Held by:" uses the holder label for each kind (table above). For the #1639 shape, the
   detail no longer says "tap retry".
7. The alert stays quiet while some holder is `live`. The pass that closes a session raises no alert (the closing
   session is a live `turn` within the grace). A close that has not ended after the grace alerts as `leftover`
   and names `/kill <name>`.
8. `holders(folder)` lists a registry session that `mainAdmissionOwners()` does not have, and nothing from another
   folder.
9. The existing tests stay green, including the retire test with a control that has no `tools`
   (todo-wait-recheck.test.ts:202) and queue-liveness.test.ts. `bunx tsc --noEmit` and `bun test` pass.

## Edge cases

- The session wakes between the check and the close. This cannot interleave: the check and `close()` run in one
  synchronous block. A wake after the close (a task notification) finishes that turn, then the run ends (graceful).
- The operator's message arrives just after the close. `closed()` is true, so dispatch does not deliver into the
  session. The message queues behind the todo (FIFO). The todo resumes the same SDK session.
- `close()` throws or is absent. If it throws: one failure event, the next pass tries again, and after the grace the
  alert names it. If it is absent: `interrupt()` is used, the run ends in error, the registry entry is removed, and
  the saved `sdkSessionId` keeps it resumable.
- Two sessions in one folder: each one is classified. Every retirable one is closed. A held one stays held.
  `heldPlanOf` (findByFolder only) still sets the `plan_held` reason. The classifier, not `heldPlanOf`, decides
  per session.
- No control handle: the session is not retired (there is nothing to close, and removing a live process's entry
  risks two writers). After the grace it is `leftover`, labelled with `/kill <name>`.
- A ghost background-task entry (an end notification was lost): the session is held for at most `bgCeilingMs`
  (600 000 by default). With a ceiling of 0, it is never retired and the alert names the task.
- `retry` while the folder is in `releasing` returns `preparing`. That pass does not retire. The next tick does.
- A direct `submit` launch (:1699) does not go through `release()`. It relies on the next tick.
- A paused queue or a `plan_held` reason is not a session-hold reason, so no retire happens.

## Out of scope

The idle sweep, stall limits, ledger-leftover recovery, cancelling a running todo, and restarting the daemon.

## Task plan (TDD: write the failing test first in each step)

| Step | Files (one owner each) | Tests | Depends on |
|---|---|---|---|
| 1 Classifier | `src/engine/slot-holders.ts` (new) | `tests/slot-holders.test.ts` (new): one table case per kind and rule, labels, two sessions, a fake with no `tools` | — |
| 2 Adapter read | `src/engine/queue-main-workspace.ts` (`holders`, claim `since`) | `tests/queue-main-workspace.test.ts`: AC 8 | — |
| 3 Queue wiring | `src/engine/todo-queue.ts` (retire in `release()`, `waitHolder`, `liveRunIn`, remove `parkedSessionOf`) | `tests/todo-wait-recheck.test.ts`: AC 1-5. `tests/queue-liveness.test.ts`: AC 6-7 | 1, 2 |
| 4 Config doc | `docs/CONFIG.md:73` (`todoWaitAlertMs`: quiet while a live holder holds; the holder is named) | — | 3 |
| 5 Glossary | `CONTEXT.md` (add **Slot holder** under Running work, next to **Settled**) | — | — |
| 6 Verify | — | `bunx tsc --noEmit`, `bun test` (5 preamble length tests already fail on dev: not from this change), `/security-scan` not needed (no input handling) | 3 |

Steps 1, 2, 4-draft and 5 can run in parallel. Step 3 waits for the agreed types from steps 1 and 2. Fix the
`slotHolders` signature above before work starts. Commit locally per step. No push, no restart. The fix is "built
on dev, not live" until a reload that the operator approves (ADR-0054).
