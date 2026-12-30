# Plan: a shell wait loop must not hold a project (aqela #2232, 23 Dec 2026)

Bug order. Standard size (a few files in `src/engine`, no auth, money or migration). Test first.

## What happened

A worker ran `until grep -q "passed\|failed\|error" <task>.output; do sleep 3; done`. The file was
finished (`[exited with code 0]`) and said `FAILED`. The grep is lowercase, so it never matched. The
loop ran 22.5 h as a backgrounded SDK task. aqela looked idle. Todo #2232 stayed queued with
"The SDK still tracks a background task for this project".

## Root cause (verified in code)

Seven gaps line up. Each one alone is survivable. Together nothing ever ends the loop.

1. **No bound on a background task.** `workerShell.bgWaitCeilingMs` defaults to `0` (the operator's order of
   6 Nov: long real jobs must not be cut). `settleUnlessBackground` and ADR-0124's retire both use it, so with `0`
   a live background task holds the session and the queue forever (`session-runner.ts:2330`, `todo-queue.ts:297`).
2. **The one loop detector is too narrow.** `file-wait.ts` knows only `until ls <glob>`. An `until grep` loop is
   not recognised, so ADR-0162's notice never fires.
3. **Detectors only alert.** The watchdog is observer-only (`watchdog.ts` header). Its "background" notice is one
   line per session activity window.
4. **`tool_control` is blind to background calls.** `controlTool` and `controlByProject` read only
   `tools.running()`. A backgrounded call leaves that list when its tool result returns. Answer: "Nothing is
   running" while the loop lived.
5. **The stall monitor counts any live background task as proof of life** (`proc-tree.ts runningCallAlive`:
   `background.length > 0`), so a dispatched run with a dead wait never stalls out.
6. **The tracker knows the task ended, and nobody uses it.** `tool-calls.ts` keeps the output path of every
   backgrounded call (`logs`) and drops the task on its notification. A loop that names that path waits on a
   file that cannot grow.
7. **The worker rule says "end your turn; the SDK wakes you"** (K.3). A polling loop is never needed. It is
   a waste even when it works, so bounding it costs no real job.

Earlier cases of the same kind: waselni 4x stall aborts on background waits (13 Sep, preamble rule only),
eticket-v3 #1850 held 16 h (lost idle, ADR-0129), waselni #1639 slot held 176 min (ADR-0124), the
`until ls` file wait of 21 Dec (ADR-0162, alert only). Each fix patched one signal. This one bounds the
cause: a polling shell loop.

## Evidence from the real case (aqela transcript, 22 Dec)

The loops were `run_in_background: true` Bash calls made by a **helper** (subagent `agent-ab447…`), for example
`until grep -qE "passed|failed|error" …/tasks/bnfhyjjae.output; do sleep 3; done; tail …`. The tool result named the
loop's own log. The loop named the PRODUCER task's log in the same absolute form, and one loop used a relative
name (`until [ -s b0ndfl8p6.output ] && [ -s biw5ssf77.output ]`). The runner feeds helper-thread tool events into
the same tracker (`session-runner.ts:2401`), so the loop was tracked with its tool-use id. The ledger keeps no
command text, so match by the `.output` file NAME (task ids are unique), not by full path.

## Decision (ADR-0166)

As built (`d8040287`), two points differ from step 1: `kill` is not in the read-only list, and names come only
from the condition. See ADR-0166.

A **wait-loop guard** in code. Real work (tests, builds, deploys) is never bounded, as the operator ordered.
Only a shell that does nothing but poll is bounded: `until|while <pure test> ; do sleep N; done`.

1. `file-wait.ts`: new `waitLoop(command)`. Shape: a condition made only of read-only test commands (`[`, `[[`,
   `test`, `grep`, `rg`, `ls`, `stat`, `cat`, `tail`, `head`, `wc`, `pgrep`, `pidof`, `ps`, `kill`), a body that is
   exactly `sleep N`, then `done`. A work loop (`while true; do ./sync.sh; sleep 60; done`) and `while true` are
   not wait loops. Returns the `.output` file names the command mentions (max 8). No command text is kept.
2. `tool-calls.ts`: a foreground call and a backgrounded call both carry `waitLoop {since, names}` (foreground
   calls too: with `BASH_*_TIMEOUT` 0 a foreground loop never ends either). New `taskLogs()`: file name → `endedAt`
   (absent while the task is live). `endedAt` = the `task_notification` time, or the first time the live
   membership no longer holds the task.
3. New pure `wait-loop-guard.ts`: `judgeWaitLoop` returns `ended-task` when every task log the loop names is
   ended (at least one is named), judged from `max(loop start, latest endedAt) + endedGraceMs` (default 60 s);
   or `too-long` after `maxMs` (default 2 h, because a loop may wait on CI or a deploy that no SDK wake covers).
   `0` turns a limit off.
4. `tool-control.ts`: `controlTool` finds a **background** call by id. `controlByProject` lists background calls
   with the running ones, so the company's `tool_control` and `/stop` see a lone background loop. New actor
   `{ kind: "engine", reason }`; its steer tells the worker why and where the finished log is.
5. `wait-loop-guard.ts`: `createWaitLoopGuard(deps).sweep()` stops each judged loop through `controlTool`
   (SDK stopTask plus marker sweep), once; a failed stop is retried 3 times, then reported. Ledger event
   `wait_loop_stopped`. `daemon.ts`: heartbeat entry `waitLoops`.
6. Config `toolControl.waitLoopEndedGraceMs`, `toolControl.waitLoopMaxMs` (non-negative ints; docs/CONFIG.md).

The queue needs no change: after the stop the SDK membership empties, `liveBackground()` is empty, and
`sessionHoldOf` stops returning `background_task`.

## Follow-ups, not built here

- "A worker asked the operator to approve a plan but no card exists" (operator screenshot, 23 Dec). The Order 4
  pin plan is stale: commit 488ed991 already moved models to SDK aliases. Separate bug.
- Governor deny at start of a loop that names an ended log.

## Rejected

- Set `bgWaitCeilingMs` to a number: cuts real long jobs; operator order of 6 Nov stands.
- Detect any "dead" background task by silence: a quiet build is also silent. Only the loop shape is safe.
- `timeout` wrapper or command rewrite: standing brief rule forbids timeout wrappers, and the rewrite hides the cause.
- Read the output file's `[exited with code` line: needs a worker-named path read. Hostile input. The engine's own log list is enough.
- Set a limit on every background task: a quiet build looks like a stuck loop. Only the loop shape is safe.

## Acceptance (each is a test)

1. `waitLoop`: `until grep … ; do sleep 3; done` and `until [ -s a ] && [ -s b ]; do sleep 3; done` are wait loops.
   `while true; do ./sync.sh; sleep 60; done`, `sleep 5`, a counter loop and `npm test` are not.
2. Ended-task judged only after the grace measured from the later of loop start and task end; a loop that names a
   still-live task log is never judged; a loop naming a live and an ended log is not judged.
3. `too-long` after `maxMs`; a non-loop background task of any age is never judged; `0` disables each limit.
4. The tracker keeps `waitLoop` through backgrounding, drops it on the notification, and reports `taskLogs()`.
5. `controlTool` stops a backgrounded call by id. `controlByProject` with no id stops a project's lone background loop.
6. `sweep()` stops a judged loop once, records `wait_loop_stopped`, steers the worker; second sweep does nothing; a
   failing stop is retried then reported.
7. Config reader: defaults, `0`, bad values.
8. Regression (fails on HEAD): a background producer ends; a backgrounded `until grep … <producer>.output` loop
   runs; after the grace the sweep stops it; `liveBackground()` is empty and `sessionHoldOf` has no `background_task`.
