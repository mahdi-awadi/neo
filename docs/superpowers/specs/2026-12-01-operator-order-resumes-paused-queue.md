# An operator's order resumes a queue that the operator paused (ADR-0125)

Note #1254 (operator, 1 Dec 2026): adminli #1793 ("check GitHub issues make them all into tasks in queue") waited in
a queue that was "paused by request". It did not start until the operator resumed it by hand. Order: "when I give
such an order, don't wait, go right away." Decision and rejected options: ADR-0125.

Size: small. One shared helper, one submit field (`operatorMessageId`), one lift step in `submit`, one test file, two doc lines. It is a
little more than "one function", because `workClass` alone cannot tell an operator's order from a follow-up (below).

## Facts (checked in code and ledger, 1 Dec)

- #1793: `work_class interactive`, `created_by operator`, cause message 875232 = `role user`, `surface telegram`
  ("Forward to adminli and check GitHub issues..."), sent 6 s before the todo was made.
- `pause()` writes the reason literal `"paused by request"` (todo-queue.ts:2038). The other reasons protect the
  project: `#N failed` (failure policy `pause`), the writer-conflict pause, and `#N cut short by a restart`.
- `submit` (todo-queue.ts:1610-1698) reads the pause, queues the todo and replies "it starts after the queue is
  resumed". It calls no `release`. The wait `paused` is exempt from the stuck alert, so nobody is told.
- `workClass "interactive"` is not proof of an operator order. The chief of staff also dispatches as interactive
  on engine turns (a dispatch result marked `cause.engine`, dispatch-report.ts:127). And `workCauseFor` (dispatch.ts:3403)
  gives an OLD message's id when the brief names a `thread`.
- `operatorSizeFor` (dispatch.ts:3422) already reads "the live turn is the operator's own message" in code:
  the live cause is not `engine`, and `operatorMessageAmong` finds a `user` line on telegram or web.
- `release()` has a per-folder guard (`releasing`, :888) and checks `busy` outside main-workspace mode (:907).

## Decision (short)

A brief that comes from an **operator message** lifts a pause only when the pause reason is exactly the manual one.
The engine then releases the queue in FIFO order. It records the lift and says so in the reply. All other briefs, and
all other pause reasons, leave the pause alone. The reply then tells the dispatcher to ask the operator.

## Acceptance criteria

1. An operator-message brief (no side lane) for a project whose pause reason is `MANUAL_PAUSE_REASON` clears the pause,
   records `todo_queue_resumed` `{ project, by: "order", todoId, ahead, msgId }` after `addTodo` (msgId = the live
   operator message), and the queue starts at once.
   If the project is free and nothing is queued, the brief launches in the same `submit` call.
2. Older queued todos run first (FIFO). The reply (the `deps.reply` ack and the returned text) says: "the queue
   was paused by request; resumed because this order came from you — N older todo(s) run first".
3. A pause with any other reason (failed todo, writer conflict, restart cut) never lifts. A company, loop,
   attention or plan brief never lifts. The customer path is unchanged (`submitCustomer` returns first). The reply ends with one sentence: "Ask the operator whether to
   resume it now (/todo resume <project>); until then it waits."
4. A failed writer-conflict todo still blocks the lift. The lift and `resume()` share one code path for this check.
   The reply then gives the existing conflict text and the pause stays.
5. `pause()` and the lift test use one exported constant `MANUAL_PAUSE_REASON`. There is no second literal.
6. The dispatch tool sets the flag only from the live turn. An engine turn (a result report) that names an
   operator thread does not lift the pause.

## Edge cases

- **Side-lane brief** (`lane: "side"`, not big): no lift. A side brief never starts the main todos the operator
  paused. If it falls back to the main queue, it gets the AC 3 sentence.
- **Hold after the lift** (reload, cooldown, reserve) on a free, empty queue: the pause stays cleared. Dispatch refuses
  the brief as today, and the refusal text carries the lift note. The operator asked the project to run.
- **Races:** from `todoPaused` to `addTodo` the code is synchronous (no `await` on the main path), so no pause can
  land in between. `release(folder)` runs ONLY in the `mustWait` branch (older todos or a busy project), in every
  mode. A free, empty queue keeps its one direct `launch(t)`: a `release` there would launch the same todo a second
  time (`submit`'s direct launch does not set `releasing`). The lift step does NOT call `pump()` (that is
  `resume()`'s own step), for the same reason.
- **No new config knob.** The rule is the operator's standing order. The manual pause still holds against all
  other work (ADR-0125).
- **Out of scope (open):** `dispatch_batch` todos (created as company), plan "Approve & build" taps and attention
  taps. They get the AC 3 sentence and do not lift.

## Plan (3 steps, TDD) — built in `02ed4c9`, reviewed in `9c2e759`

1. [x] **Test first:** new `tests/todo-pause-operator-order.test.ts`. Cover AC 1-6: manual pause + operator flag →
   lifted, event recorded, head todo starts, FIFO order, reply text. A flag with a protective reason → stays paused
   and the reply asks. No flag (company or interactive) → stays paused and the reply asks. Failed writer-conflict →
   no lift. A side lane → no lift. Free empty queue → exactly one launch. Helper: an engine cause, or a non-user message → none. Run
   `bun test tests/todo-pause-operator-order.test.ts tests/todo-retry.test.ts tests/todo-queue.test.ts`.
2. [x] **Code:**
   - `src/engine/todo-queue.ts`: export `MANUAL_PAUSE_REASON` and use it in `pause()`. Extract
     `liftPause(folder)` from `resume()`: the conflict check, then `setTodoPaused(null)`. Each caller records its own
     event (`resume()`: `by: "command"`, and it keeps its `pump()`). In `submit`, before `mustWait`: if
     `p.operatorMessageId !== undefined && !sideKind && paused?.reason === MANUAL_PAUSE_REASON`, call `liftPause`.
     Then re-read `paused`. Widen the `release` at :1678 (`q.mainWorkspace && !paused`) to also fire when lifted, in
     the `mustWait` branch only. After `addTodo`, record the event. Add the lift note, or the AC 3 sentence, to the
     replies.
   - `src/engine/dispatch.ts`: export `operatorTurnMessage(ledger, live)` next to `operatorMessageAmong`. This is the
     first step of `operatorSizeFor`, which now calls the helper. The dispatch tool passes `operatorMessageId` (the
     helper's message id on the live cause; absent otherwise).
   - `src/engine/pipeline.ts`: the 4 `todo.submit` calls in `handleMessage` paths pass `operatorMessageId: cause.msgId`.
     They are the operator's only entry point.
   - Add the field to the submit params type.
3. [x] **Docs and checks:** CONTEXT.md "Paused queue": an operator message lifts a pause the operator set, and
   nothing else lifts it. Change the `pause()` reply line "new briefs join the end" to "your own new orders resume
   it". Run `bunx tsc --noEmit` and `bun test`. Commit locally on `dev`. No push or restart (it is restart-gated, ADR-0054).
