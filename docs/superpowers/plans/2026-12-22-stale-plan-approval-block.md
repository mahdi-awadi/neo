# Release the stale plan-approval block (aqela #7603, eticket-v3 #7597)

Status: the code and tests below are already written in the working tree (uncommitted). Neo asks for approval before the commit and the live clean-up.

## Problem

A worker held at a BIG plan gets a registry block: `noteBlocked(id, {kind:"decision", label:"plan approval: <title>"})`.
When the operator approves the plan in the console and the held session is not resumed, `createPlanWatch` lifts its own hold lazily, but nothing clears the registry block.
`todo-queue.parkedSessionOf` returns undefined while `blockedOn` is set, so `retireSettledHolder` never retires the parked session.
The queued build todo waits on "exclusive run" for ever (aqela #2182, #2186; eticket-v3 #2183) and `project_message` is refused as "awaiting-operator".
The order's guess (call `noteBlocked(id, undefined)` on the approve path) is not enough: the lift also happens lazily in `holding()`, in a revised-small plan, and when the card is not posted.

## Change (done in the working tree)

1. `src/engine/plan-watch.ts`: new `onRelease(planId)` option, fired once whenever `held` goes from a plan id to undefined (three lift sites), guarded by `faults.guard`.
2. `src/engine/session-status.ts`: new `planApprovalBlock(registry, id, now)` with `hold(plan)` and `release()`. `release()` clears only the exact block it set (kind, label, since), so an unrelated decision or approval block is never cleared. The label text lives only here.
3. `src/engine/dispatch.ts` (two watch sites) and `src/engine/pipeline.ts` (one site) use the helper for `onHold` and `onRelease`.
4. Because `held()` is read by `todo-queue.sessionHoldOf` and by `dispatch` before they act, the block clears on the next queue pass or message.

## Risks

- `session-status.ts` is flagged as "auth" by the size guard only because of its name; the change is an in-memory registry flag, not authentication or authorization.
- A release must never clear a newer, different block: covered by a test.
- A released block could let a session retire while the plan is still awaiting: `release` runs only after `holding()` found the plan no longer awaiting.

## Tests (test-first, shown failing before the fix)

`tests/plan-approval-block-release.test.ts` (9 tests): onRelease once on approval, never when not held, once on a plan revised small, once on a card not posted; helper clears only its own block, never throws for an unknown id; `held()` clears `blockedOn` after approval; `parkedSessionOf` returns the session once the block is lifted.
Also run: `bunx tsc --noEmit` (clean), the plan, todo-queue, session-status, dispatch and pipeline suites (all pass). Full suite: only unrelated failures (`async checkout discovery` fails the same way on HEAD without this change; the workspace-browser test passes alone).

## Delivery

- Commit locally by pathspec (4 source files, the new test, HANDOFF.md). No push, merge, pull, CI or restart.
- Built on dev, not live (ADR-0054): the running build needs an operator-approved restart to contain the fix.
- Live sessions: the stale blocks sit in the running daemon's memory. I found no agent-usable supported path to clear them: `project_message` is refused by the block itself and is chief-of-staff only; the console `/kill` needs an admin session. Report this and name the operator options (kill the two sessions in the console, or restart after approval).
