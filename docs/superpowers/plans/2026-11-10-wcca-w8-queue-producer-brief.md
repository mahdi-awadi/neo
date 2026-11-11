# W8 Task 8: first queue producer integration

Status: bounded implementation brief, local source only. Implements the existing W8 spec and
ADR-0109; does not activate parallel slots, batches, schema migrations or a daemon restart.
Read alongside Task 7/8 of `2026-11-10-wcca-w8.md` and the dispatch-integration plan.

## Assignment and seam

First worker owns `src/engine/queue-main-workspace.ts` (new), queue integration in
`todo-queue.ts`, narrowly required `main-slots.ts`/`main-workspace.ts` changes, narrow ledger
readers, and corresponding tests. Coordinate ledger changes with its current owner. Do not edit
the in-flight `dispatch.ts`, `main-workspace-runtime.ts` or verification bundle. A separate
follow-up owns `pipeline.ts`, `main-checkout.ts` and `daemon.ts` after agreeing the interfaces.
No worker is alone in this checkout; preserve concurrent edits.

The helper is an adapter over the existing queue, ledger and workspace lifecycle. It does not
select todos, run a loop or start an SDK. `todo-queue.release` remains the sole selector/launcher.
Land helper plus real queue call sites together before reporting queue integration complete.
The existing SQLite ledger remains authoritative. ADR-0109 rejects a second scheduler, an
external queue, side-lane emulation and in-memory-only workspace lifetime; those decisions apply.

Proposed internal contract (names may follow nearby conventions):

```ts
type MainClaim = Readonly<{
  token: string; todoId: number; folder: string;
  placement: "canonical" | "worktree";
}>;
interface QueueMainWorkspace {
  claim(todo: TodoRow, facts: QueueAdmissionFacts): MainClaim | { wait: string };
  prepare(claim: MainClaim): Promise<PreparedMainWorkspace | { wait: string }>;
  launched(claim: MainClaim, attempt: TodoAttempt): void;
  refused(claim: MainClaim): Promise<void>;
  finalized(attempt: TodoAttempt, result: FinalizationResult,
    outcome: MainWorkspaceOutcome): Promise<void>;
}
```

`QueueAdmissionFacts` contains the actual existing holds, canonical registry state, pure config,
provider/readiness facts and deduplicated durable occupancy; no callback decides placement.
`claim` calls `decideMainPlacement` synchronously and installs a preparation claim before returning.
`prepare` calls the existing workspace lifecycle, not an alternative checkout implementation.
`launched` validates the captured claim and exact order/workspace identity. `finalized` calls
`finalizeTodoAttempt`, then `settleMainWorkspace`; queue code reconciles batches and pumps only
after that returns. There is no optional unused onFinalized adapter that constitutes completion.

## Reservation and actual queue call sites

1. Preserve `execution` in `submit` normalization and persisted todos. In `release`, retain the
   existing `releasing` lock for synchronous runnable-head selection, fact collection and claim.
   Skip only a synthesis held by its own dependency. An exclusive head, main PR round or
   change-set leg is a barrier and stays canonical.
2. Release the folder selection lock after the claim exists. Track preparation by todo/root so
   the selected queued row is not selected again; independently claimed siblings may prepare
   concurrently. Do not hold the project lock across source/bootstrap/runtime awaits. Canonical
   preparation blocks every sibling; private preparation consumes capacity without blocking the
   rest of its pool. Across projects the synchronous claim insertion shares host occupancy.
3. Source inspection may await, but must follow the synchronous claim and precede side effects.
   Once source identity is pinned, recheck capacity/holds under the same admission seam and call
   `reserveMainWorkspace` before checkout directories, bundles or containers are created. Replace
   the temporary claim with the durable reservation without a gap or double count. Pass fresh
   external active counts to reservation; the ledger already counts workspaces and consumers.
   Refactor `prepareMainWorkspace` to accept this reservation or a pre-reservation source read;
   do not recursively reserve it. A stale claim cannot prepare or release another generation.
4. `launch` passes the prepared execution object through the real `dispatchToProject` options.
   In `onLaunched`, capture the immutable `TodoAttempt` and record the todo as running before
   factory work starts. `onRefused`/throws settle only that claim/reservation, retaining uncertain
   resources. `release` continues selecting until capacity/hold rather than returning after one
   private launch. Retain today's one-slot canonical behavior where no W8 facts exist.
5. Counts are a union of actual registry/preparation attempts, live queue orders, pending order
   finalizations, reserved/running/finalizing workspaces and nonreleased durable consumers.
   Deduplicate an order appearing in registry, todo and workspace. Consumers are separate
   resource owners. Include closing, handoff, pending verification and direct canonical sessions;
   count all providers and main/side/customer/PR against host capacity. Idle retained workspaces
   consume no active slot; unresolved quarantine remains an ownership hold. Use indexed SQL
   occupancy readers, never a capped `listTodos` or recovery page as a count.
6. Canonical execution origin survives a slot increase: a prior canonical retry continues in
   that canonical checkout and drains any private pool first. A private origin remains private
   when slots drop. Extend placement facts with explicit proven origin; `ownedRetry` alone does
   not describe a canonical retry. Read immutable order/workspace ancestry; ambiguous legacy
   identity holds rather than fabricating a clean clone. Persist any newly required origin fact
   through an additive migration, never rewriting migrations 28/29.

## Dispatch handshake and lifecycle

Send this contract to the dispatch owner before editing queue hooks:

- Record canonical order identity, bind reserved workspace to that order, and register exact
  `requireTodoFinalization(attempt)` before SDK/runtime creation. Keep `onLaunched` synchronous
  and before factory awaits. Canonical batch attempts also register, without workspace rows.
- Every end/size/handoff/finalization callback closes over its original order plus generation.
  Do not reconstruct an attempt from whatever workspace happens to be current later.
- Keep workspace `running` while models/helpers/tools drain. Transition the exact row to
  `finalizing` before `onEnd`. A runtime may permit finalization reads only after full drain.
- `onEnd` changes todo state, creates a continuation and delivers results; it does not await
  observation whose start is gated on its return. Private dirty/stop-point facts must come from
  dispatch's confined facts, not `leftUncommitted(t.folder)` in the queue.
- After `onEnd` returns: release deferred observer; await observers/provenance/evidence
  persistence and drain; invoke required `onFinalized` with exact attempt and outcome. The queue
  records finalization, settles/imports or retains the checkout, transfers continuation through
  `settleWorkspaceAttempt`, reconciles batches, then pumps. Failures retain a durable hold.
- Route context continuation, decision continuation and size requeue through exact identity.
  `ledger.continueTodo(oldId,next,at,workspaceAttempt)` already creates the child, advances batch
  membership and sets `nextTodoId` atomically. Do not replace it with addTodo plus later linking.
  A same-row size retry still waits for prior finalization; stale callbacks cannot update it.

## Follow-up prerequisites: do not hide these behind test fakes

- Canonical interlock: expose the same admission authority to `pipeline` fresh open/resume and
  canonical dispatch. Its PREPARATION claim must precede the first context-policy/reply await;
  `pipeline` currently adds the registry session after those awaits. Check active workspace and
  consumer facts for the resolved canonical root. This is required before parallel safety is
  complete, even if queue tests pass. Do not add a second scheduler or project-wide await lock.
- Nonterminal private plans need an indexed existence query by owned order/root before cleanup,
  including plans beyond the first 1,000 rows. Add the needed index in a new migration if absent.
  Existing durable source-consumer holds remain authoritative but are insufficient before the
  plan-source consumer is reserved. Held plans retain their private source.
- Released continuation bootstrap: `prepareMainWorkspace` currently refuses released imported
  ownership; `MainCheckout.prepare` exports/bootstrap from `baseSha`. Allow the authorized new
  attempt to restore imported head B while preserving original pinned base A. Validate the
  exact owned canonical branch still equals B, export B and bootstrap B; retain A as ancestry/
  evidence baseline. Missing/moved B refuses. Never silently rebuild A.
- Production composition must supply real `readCanonicalHooks` and persisted `approveImport`
  gates; privateRun with owned resource lifecycle; strict security protocol/routing and neutral
  staged-tree materialization; writePatch; actual helper runner with lineage and drain; governed
  fetch authorization/DNS/transport; instruction approval and confined watches; handoff storage
  plus continuity clearing. `MainWorkspaceRuntimeDeps` lists these. An injected all-pass test
  factory proves queue contracts only. Daemon currently supplies none of this composition.
- Boot: after `endInterruptedOrders` and ordinary interrupted todo recovery, recover durable
  consumers with `listPendingWorkspaceConsumers(limit,cursor)` and rotating keyset position;
  recover at most `recoveryFinalizationsPerPass` order finalizations, then owned workspaces, then
  batches, then permit pump. `endRecorded=false` stays held/reported. An ended order can be
  finalized unavailable after cleanup evidence, never guessed successful. Recovery starts no
  SDK, helper, checks or fresh code container. Wire the same bounded pass into normal tick;
  avoid recursive `reconcileDispatchBatches.recoverFinalizations` calls. If an oldest unknown
  finalization page starves later ended orders, add a stable cursor to its indexed reader too.

## Acceptance and commands

Use real temporary SQLite ledgers and the existing injected SDK worker. Deferred latches prove:
two private preparations progress independently; concurrent submit/pump/end never exceeds caps;
canonical PREPARATION prevents private launch and vice versa; FIFO exclusive drains; pending
observe retains capacity and starts only after onEnd; old end/finalizer/size callbacks cannot
touch replacement; a continuation cannot launch before settlement; canonical dirty retry stays
canonical and private retry survives slot reduction. Include side/customer/PR and durable
consumer host-count cases, refusal/factory-throw cleanup, duplicate finalization, missing end
recovery, keyset progress, nonterminal plan beyond row 1,000 and released B/base-A restoration.

First fail the relevant new cases, implement, then run affected queue/ledger/workspace/dispatch
tests and `bunx tsc --noEmit`. Run the required full `bun test` before claiming the integrated
piece done; distinguish pre-existing failures. No model, host Docker, index, network, CI,
publication or runtime activation is needed for this worker brief.
