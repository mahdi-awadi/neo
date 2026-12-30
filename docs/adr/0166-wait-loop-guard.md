# ADR-0166. A shell loop that only polls is bounded by the engine

Accepted on 23 December 2026. Amends ADR-0055, ADR-0058, ADR-0124 and ADR-0162.

## Context

In aqela, on 22 Dec, a helper started `until grep -qE "passed|failed|error" <task>.output; do sleep 3; done`
with `run_in_background`. The producer task had already ended and its log said `FAILED`. The pattern was
lowercase, so the loop never matched. It ran 22.5 hours as a background SDK task. The project looked idle.
Todo #2232 waited on "The SDK still tracks a background task". `tool_control` answered "Nothing is running".

This kind of case has come back many times (waselni stall aborts on background waits, eticket-v3 #1850,
waselni #1639, the `until ls` wait of 21 Dec). Each fix handled one signal. Seven gaps together let one loop
hold a project with nothing to end it:

1. `workerShell.bgWaitCeilingMs` is `0` by the operator's order of 6 Nov (real jobs must not be cut), so a
   live background task holds the session and the queue without limit (ADR-0124 uses the same ceiling).
2. The loop detector (`file-wait.ts`) knows only `until ls <glob>`.
3. The watchdog and ADR-0162 notices only alert.
4. `controlTool` and `controlByProject` read `running()` only. A backgrounded call is not in it.
5. The stall monitor counts any live background task as proof of life.
6. The tracker already knows when a task ended and which log it wrote. Nothing uses that.
7. The worker rule already says: end the turn, the SDK wakes you. A polling loop is never needed for a local task.

## Decision

Bound the cause, not the symptom. A **wait loop** is `until|while <read-only test>; do sleep N; done`: a shell
that does no work itself. The engine stops it when:

- **ended-task**: every task log its condition names is from a task that has ended, `waitLoopEndedGraceMs`
  (60 s) after the later of the loop's start and the task's end. The file cannot grow, so the loop cannot end.
  A condition with `||`, or with a part that names no task log, gets only the time limit below.
- **too-long**: it has polled for `waitLoopMaxMs` (2 h). A loop may wait on CI or a deploy that no SDK wake
  covers, so this limit is long, and the operator can set it.

`0` turns a limit off. The stop goes through `controlTool` (SDK stopTask, marker sweep, ledger event
`wait_loop_stopped`) with a new `engine` actor, and the worker gets a steer that says why. `controlTool` and
`controlByProject` now also see background calls. The queue needs no change: once the loop stops, the live
background list is empty and the `background_task` hold ends.

## Considered options

- **Set `bgWaitCeilingMs`.** Rejected: it cuts real long jobs, against the operator's order.
- **Stop any silent background task.** Rejected: a quiet build looks the same as a stuck loop.
- **A `timeout` wrapper or a command rewrite.** Rejected: briefs forbid timeout wrappers; it hides the cause.
- **Read the output file for `[exited with code`.** Rejected: it reads a worker-named path. The engine's own list
  of task logs is enough and is not hostile input.
- **Deny at the permission step.** Follow-up; it covers only the ended-task case.

## Consequences

- A legitimate polling loop on an external thing runs 2 h before it is stopped. The worker is told how to wait.
- Matching is by output file name: task ids are unique, and a relative name in a `cd dir; until [ -s x.output ]`
  loop still matches.
- A loop with a counter or extra commands is not a wait loop and keeps today's behaviour.
