# An operator's order resumes a queue that the operator paused; nothing else does

**Status:** accepted for build (note #1254, adminli #1793, 1 Dec 2026).
**Spec:** `docs/superpowers/specs/2026-12-01-operator-order-resumes-paused-queue.md`.
**Builds on:** ADR-0008 (todo queue, failure policy `pause`), ADR-0053 (threads, `dispatcher` origin), ADR-0072
(operator size override read in code from the operator's own message).

## Context

The operator paused adminli's queue (`/todo pause`). Later he sent an order for adminli. It was queued behind the
pause and waited silently, because the `paused` wait is exempt from the stuck alert. He resumed it by hand and
ordered: "when I give such an order, don't wait, go right away."

## Decision

1. A brief lifts a pause only when all three are true. The brief comes from an **operator message**: the live turn
   is not engine-written and is a `user` line on Telegram or the web. That is the same check as the size override
   (ADR-0072), in one shared helper. The pause reason is exactly `MANUAL_PAUSE_REASON` (one exported constant, which
   `pause()` also writes). The brief goes to the main queue, not a side lane.
2. The lift reuses `resume()`'s own step (`liftPause`): a failed writer-conflict todo still blocks it. When older
   todos wait, `release(folder)` runs the queue in FIFO order, so they start first. A free, empty queue launches the
   brief directly, once. An event `todo_queue_resumed`
   `{ by: "order" }` records it, and the reply says so plainly.
3. Every other case keeps the pause: a protective reason (failed todo, writer conflict, restart cut), or a
   company, loop, attention or plan brief. The customer path is unchanged. The reply tells the dispatcher to ask the operator whether
   to resume (`/todo resume <project>`).
4. No config switch.

## Considered options

- **Lift for every brief.** Rejected. A loop or follow-up brief would undo the operator's pause within minutes, so the
  pause would mean nothing. A protective pause (failed todo, writer conflict) would run work into a known fault.
- **Lift on `workClass "interactive"` alone.** Rejected. The chief of staff also dispatches as interactive on engine
  turns (a dispatch result), so its own follow-ups would lift the operator's pause.
- **Decide inside `submit` from `p.cause`.** Rejected. When a brief names a `thread`, the cause points to an OLD
  operator message, so a result turn would look like a fresh order. Only the caller knows the live turn, so it passes the live operator message id
  (`operatorMessageId`).
- **Reply only with a question, no lift.** Rejected. It is the behaviour the operator rejected ("don't wait, go
  right away"). It remains the answer for the cases in Decision 3.
- **A config switch (`todoOrderResumesPause`).** Rejected. The rule is the operator's standing order, and a switch
  adds an untested path with no known user. The reason string is an internal identifier, not a tunable value, so
  "no hardcoding" does not apply to it.
- **Start only the new todo, ahead of the older ones.** Rejected. It breaks the queue's FIFO rule (ADR-0008). It
  also leaves the older todos paused with no reason the operator can see. The reply names how many run first, so
  the operator can cancel any he wants to keep held.

## Consequences

- One operator order resumes the whole queue. Older todos the operator paused start first. The reply gives their
  count.
- Plan approvals, attention taps and `dispatch_batch` do not lift a pause yet. They get the "ask the operator"
  sentence.
