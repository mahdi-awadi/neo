# Decision-answer verification fixture: await the launch boundary

Scope: tests/todo-verify.test.ts only. This is a local test-fixture correction, not a production behavior or architecture change. No publication or activation is authorized by this plan. The current operator order authorizes locally reviewed checkpoints.

## Diagnosis and evidence

The unchanged test `review finding 3: enforce, ends with an open decision and no verdict -> waiting on that decision, never done` fails at line396 both on isolated baseline6d58f0a9877298f7d0eea79852044dd3f005423f and on the current checkout containing the pending consumer-ledger changes. Both return queued instead of running. Logs: /tmp/neo-todo-verify-baseline-repro.log and /tmp/neo-todo-verify-root-repro.log.

decisionAnswered synchronously changes waiting to queued, clears waitingOn, appends the answer and schedules `void this.pump()` (src/engine/todo-queue.ts:1423,1459). Dispatch deliberately awaits awaitHandoff before admitting a launch (src/engine/dispatch.ts:956); onLaunched updates the todo to running later (dispatch.ts:1243; todo-queue.ts:530). The test asserts running before that asynchronous boundary.

The fixture does not settle its fake SDK run; its end helper removes the registry session and calls _finishForTest directly (tests/todo-verify.test.ts:60). This path does not need a prior recorded worker_context_launch/runDeps selection. It is distinct from the separately documented dispatch F1 retry-history fixture failure.

A diagnostic copy in an isolated worktree added a fake-start promise resolved by the existing injected start function, armed before decisionAnswered. It passed all three original assertions without changing production code or recording model/session history. Log: /tmp/neo-todo-verify-latch-probe.log. No live SDK or external service was used.

## Bounded worker brief

1. Own only tests/todo-verify.test.ts. Other workers are active; do not revert their edits. Read current file before modifying it.
2. Extend its existing fake start fixture with an event-driven launch observation helper. Record the actual Order received by the fake start and expose a promise for a specified launch count (or an equivalent one-shot next-launch latch). Handle an already observed launch without hanging. Keep fake run completion controls intact.
3. In the failing test, preserve both existing waiting/no-done assertions. Arm observation of the second launch before decisionAnswered, call decisionAnswered exactly once, and await that observed launch before the existing running assertion. Use the test runner timeout as the failure bound; do not add sleeps, retry/poll loops or repeated pump calls.
4. Strengthen the resumed behavior checks using the observed second Order: its task includes the original brief and decision question/answer; its id matches the todo's new orderId and differs from the old order; waitingOn has cleared; the same todo resumed and onDone remains uncalled. Ensure exactly two fake SDK launches were observed.
5. Do not alter production decisionAnswered/pump signatures, move onLaunched ahead of preparation, synthesize worker-context history, disable guards, resolve the fake SDK run to fabricate completion, or replace the eventual running assertion with queued.

## Validation and acceptance

- Preserve the existing red evidence above. Run the corrected named test, then the complete tests/todo-verify.test.ts file and bunx tsc --noEmit.
- If all pass, request final source review of the narrow fixture diff. No full-suite claim follows from these checks.
- Verify the promise observes the actual mock launch, that no duplicate start occurs, that the answer reaches the resumed Order, and that the waiting todo never becomes done merely because its decision was answered.
- Keep the broader failure gates explicit, including the independently documented dispatch F1 issue and any incomplete full-suite run. This baseline failure is not an environmental failure or a consumer-ledger regression.

## Decision

Reuse the existing fake SDK start seam and synchronize with its actual event. Rejected: timing sleeps (flaky), repeated pumping (can bypass the path under test), weakened status assertions (lose behavior coverage), production synchronization changes (wrong scope), and invented runDeps history (not involved here). No new runtime technology or architectural decision requires a separate ADR.

## Local checkpoint

- [x] Reproduce on unchanged baseline and current source.
- [x] Await the actual resumed mock launch without timing sleeps or production changes; preserve existing assertions and check the question/answer task.
- [x] Complete the full26-test file, full typecheck and configured planner final review.
- [x] Commit locally:98ffe83; lead combined192 tests/1,303 assertions across6 files, typecheck0. No full-suite claim or runtime activation.
