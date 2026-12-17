# A finished turn ends from facts, questions become cards, and a reload waits for work

**Status:** accepted and built on dev (operator order, 3 Dec 2026). Restart-gated.
**Builds on:** ADR-0003 (one activity clock), ADR-0007 (session-state events), ADR-0027 (todo retries),
ADR-0037 (commit finish).

## Context

eticket-v3 #1850 (airline logo upload) finished at 2 Dec 18:48 UTC. The worker sent its final report
(`end_turn`). All 5 background shells and 5 subagents had reported done. The engine still held the session
"in turn" for 16 hours: with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS` only the CLI's `idle` ends a turn, and
no `idle` was seen. The result was never sent. The todo showed "running 17h". #1861 waited behind it.

Stream pulses kept the activity clock fresh, so the watchdog sent only one long-turn FYI, 16 hours late.

The worker's final report also said "a push needs your fresh approval", "OQ1 and OQ2 are still unanswered by
you" and "waits for your answer to Q1–Q5". It raised no `ask_operator` card. The operator was told that
decisions were sent, but none reached the operator.

A reload at 11:20 then cut the finished task as `reload`, so it was set to run again. Its line said "left 56
uncommitted files": these were older untracked folders that the run never touched. That day had about 15
reloads, and each one cut 2–4 running tasks.

## Decision

1. **Lost idle (session-runner).** After a turn's `result`, when no tool call runs, no SDK task is live and no
   input is queued, the engine waits `workerShell.turnIdleGraceMs` (default 180000; 0 = off). If the CLI's
   `idle` has not come by then, the engine ends the turn itself and settles (`session_idle_inferred` event).
   Any state change or delivery cancels the wait, and a late `idle` does not settle twice. Every CLI state
   change is recorded as a `session_state` event.
2. **Watchdog.** A session in a turn on the turn-end label (`waiting`) past `stuckAfterMs` is a lost idle. It
   gets a real alert that repeats every `alertRepeatMs`, not a long-turn FYI.
3. **Questions become cards (dispatch).** At a settled end, the final message can ask the operator for an
   answer or an approval (`unasked-question.ts`) while no decision is open for the order. Then the worker gets
   ONE follow-up: raise it with `ask_operator`, or say that nothing is needed. This applies only where the
   worker has `ask_operator`, and never to customer work.
4. **Reload after a finish.** The task's last turn before the drain can end ok, with nothing running and no
   tool call after it. Then the end is not a `reload` cut, so the task is done and does not run again. The
   "left N uncommitted files" line and its attention item count only the run's own files (the commit finish
   baseline), when the run knows them.
5. **`/reload` waits.** `/reload` waits for running todos and in-turn sessions. The queue queues new work and
   does not start it, so nothing is cut. It reloads when nothing runs, or after `reloadWaitMaxMs` (default
   30 min). `/reload now` keeps the immediate drain.

## Considered options

- Disabling session-state events: this would bring back the earlier problem that a `result` while background
  agents work is not the end (ADR-0007).
- An AI judge for "does this message ask the operator": this costs a model call on every end. The narrow
  phrase list errs toward one extra turn, and it can move to a judge later behind the same function.
- Plan cards that list open questions: not built. Fix 3 already nudges a planner whose final message leaves
  questions open.

## Open

We do not know why the watchdog did not repeat its FYI overnight on 2–3 Dec. The new `session_state` events
and the lost-idle alert make the next case visible.
