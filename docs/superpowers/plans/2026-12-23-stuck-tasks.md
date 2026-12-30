# Stuck Tasks Implementation Plan (neo #2261)

## Summary for the operator

**What was wrong**
1. A stop from the console showed as a crash. Today your signed-in console sent a stop request right before
   eticket-v3 #2260 was cut (twice) and before this investigation was cut. It is the small `×` on a project row, and
   a double-click on it is enough. Neo showed "thread failed" and the chief of staff started the task again.
2. When a task waited, the line said only "exclusive run", or "no run is recorded" while a session held the project.
3. A hung command could hold a project for hours, and Neo sent no clear alert because the run looked alive.

**What changes**
- A stop says "stopped by you from the console at 17:34 UTC". It stays stopped until you retry it.
- Every waiting task names what holds it, what that is doing, since when, and what ends it. The same text shows everywhere.
- If the holder is hung or left over, you get an alert after 10 minutes with a button that stops what holds it.
- The console stop button says what it stops. A double-click cannot stop anything.
- The unfinished fix for the stale "waiting for plan approval" (#2188) is checked and committed first.

**Your one choice: what Neo does with a hung command that blocks another task**
- **Recommended (default): stop it after 60 minutes.** Only when it gave no output and used no CPU for the full 60
  minutes and a task waits behind it. Neo stops that command first, and the run only if it stays silent.
  This narrows your order of 6 November ("never abort for silence") to this one case.
- **Alternative: alert only.** Set `queueHungHolderMs` to `0`. Neo never stops it, and the queue waits until you tap Stop.

Approving this plan accepts the default. To choose the alternative, say "alert only".

**Not included:** the size guard's money rule on a test file name, anything inside eticket-v3, a confirm step for the
Telegram stop button, and the reason the #2149 command hung. Nothing is pushed. The fix is live only after a Neo restart, which you approve.

---

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A stop is recorded as a stop, every queue wait names its holder, and no holder keeps a queue waiting without an action.

**Architecture:** A typed `RunStop` travels from the stop control to the run end. Admission returns the holder it already
knows, and one module reads and renders it. A sweep like `wait-loop-guard.ts` samples CPU and acts on a hung holder.

**Tech Stack:** Bun, TypeScript, the existing SQLite ledger, `/proc`, the Docker socket lookup in `docker-exec.ts`. No new dependency and no migration.

**Spec:** `docs/superpowers/specs/2026-12-23-stuck-tasks.md` (AC1-AC10, state table). **ADR:** `docs/adr/0167-requested-stop-and-queue-holder.md`.

## Global Constraints

- Test first. Run only the test files a task names, then `bunx tsc --noEmit`. Commit by explicit path. No push, no restart.
- Never decide "stopped" from text. Only a `RunStop` value does.
- In `todo-queue.ts` name the stop's field `code`, never `reason`: `tests/queue-liveness.test.ts` scans that file for
  `reason: "..."`. A new wait word needs a `WAIT_REASONS` guide.
- Times use `resumeClock(at, now)` + " UTC". Console text is in both `locales/{en,ar}/console.json`; `#N` and times are LTR isolates.
- Command text goes only to the operator, through `findSecret`. It never enters a worker's receipt or a ledger event.
- Defaults: `queueHungHolderMs` 3600000, `CONFIRM_MIN_MS` 600. Existing: `wedgedAfterMs` 5 min, `todoWaitAlertMs` 10 min, `longTurnAlertMs` 20 min.

## Review Focus

1. Stop pressed while the task is still starting: the run never proceeds and ends as stopped (Task 2).
2. Stopped, retried, then cut by a restart: it retries, because the old stop belongs to an older order (Task 4).
3. A silent build inside a container: its CPU counts, so it is never stopped (Task 7).
4. A wait record written before this change: it shows its reason and is filled at the next pass (Task 6).
5. The holder ends just before the tap or sweep: nothing else is stopped (Task 7).

## Order and file ownership

Task 1, then 2 and 3 in parallel, then 4, then 5 and 6 in parallel, then 7, then 8. No parallel pair shares a file.

| Task | Owns |
|---|---|
| 2 | `run-stop.ts` (new), `types.ts`, `registry.ts`, `session-runner.ts` |
| 3 | `context-policy.ts`, `ledger.ts` (resume functions only) |
| 4 | `dispatch.ts`, `pipeline.ts`, `ledger.ts`, `todo-queue.ts`, `todo-retry.ts`, `idle.ts`, `reload.ts`, `plans.ts`, `thread-state.ts`, `producers/engine.ts`, `changeset-boot.ts`, `changeset-runner.ts`, `attention-actions.ts` (retry actor) |
| 5 | `commands.ts`, `web-channel.ts`, `dashboard.ts`, `frontends/web.ts`, `frontends/telegram.ts`, `web/app.ts`, `web/confirm.ts`, both `console.json` |
| 6 | `queue-holder.ts` (new), `queue-main-workspace.ts`, `todo-queue.ts`, `todo-wait.ts`, `project-view.ts`, `workspace-activity.ts`, `dispatch.ts` (wait reply) |
| 7 | `hung-holder.ts` (new), `proc-tree.ts`, `tool-control.ts`, `todo-queue.ts` (alerts), `attention-actions.ts`, `daemon.ts`, `config.ts`, `docs/CONFIG.md` |

Engine files are under `src/engine/`, except `src/types.ts`, `src/config.ts` and `src/daemon.ts`.

---

### Task 1: Review and commit the #2188 work and this design

**Files:** `src/engine/{dispatch,pipeline,plan-watch,session-status}.ts`, `tests/plan-approval-block-release.test.ts`, `docs/superpowers/plans/2026-12-22-stale-plan-approval-block.md`; then the design files.

- [x] Run `git status --short` and `git log --oneline -5`. If #2188's own worker already committed this work, skip its commit.
- [x] Read the diff against its plan. Check: a block is released on approve, drop and replace; `planApprovalBlock` releases only the block it set. Fix a fault in place, test first.
- [x] Run `bun test tests/plan-approval-block-release.test.ts tests/plan-watch-coalesce.test.ts tests/session-status.test.ts tests/pipeline.test.ts` and `bunx tsc --noEmit`. Expected: pass.
- [x] Commit those six paths: `Release the plan-approval block when the plan is answered on any surface (neo #2188)`. (AC5)
- [x] Commit `CONTEXT.md`, the ADR, the spec and this plan. Leave out `.codex-attachments/` and `2026-12-23-agent-sdk-0-3-356-and-5-6-model-pins.md`: they are not part of this work.

### Task 2: The requested stop, from control to run result

**Files:** Create `src/engine/run-stop.ts`, `tests/run-stop.test.ts`. Modify `src/types.ts`, `src/engine/registry.ts`, `src/engine/session-runner.ts` (Claude control ~2513, Codex ~2687, stubs ~2174 and ~2211, `consumeStream` ~1303). Test also `tests/session-runner.test.ts`, `tests/registry.test.ts`.

**Interfaces (produces):**
```ts
interface RunStop { by: Actor; code: "operator_stop" | "engine_reload" | "stall" | "idle" | "queue_retire" | "superseded"; at: number; todoId?: number; note?: string }
const STOPPED_BY_OPERATOR = "stopped_by_operator";
function strongerStop(a: RunStop | undefined, b: RunStop | undefined): RunStop | undefined; // operator outranks engine; then the first
function requestStop(deps: { ledger: Ledger; registry: Registry; now(): number }, sessionId: string, stop: Omit<RunStop, "at">): Promise<RunStop | undefined>;
function stopLine(stop: RunStop, now: number): string;
function plainRunError(raw: string): string;
// SessionControl.interrupt(stop?: RunStop): Promise<void>;  RunResult.stopped?: RunStop;  SessionInfo.lastProgressAt?: number
// Registry.noteProgress(id: string, now?: number): void;  handlers.onHeartbeat?.(progress: boolean)
```

- [x] Write failing tests:
  - `operator stop outranks an earlier engine stop`; `the first operator stop wins`.
  - `requestStop records before it interrupts`: `run_stop_requested` holds session, current order id, todo, `by`, surface and `code`; the fake control sees the event already written.
  - `a stop before the control is attached reaches it`: remove the session, then `attachControl` → `interrupt` gets the same `RunStop`.
  - `stopLine` → `"stopped by you from the console at 17:34 UTC"`; surface `telegram` → "from Telegram"; `command` → "with /kill"; an engine actor → "stopped by Neo: <reason>".
  - Runner: requested stop + `[ede_diagnostic]` result → `stopped` set. The same result with no stop → `stopped` undefined, `ok` false. Success, then stop → `ok` true.
  - `plainRunError("[ede_diagnostic] result_type=user ...")` → `"The worker's run ended in the middle of a step, and the SDK gave no reason."`; any other text is returned unchanged.
  - `tool_progress does not move lastProgressAt`: it moves `lastActivityAt` only; an assistant or subagent event moves both.
- [x] Run `bun test tests/run-stop.test.ts tests/session-runner.test.ts tests/registry.test.ts`. Expected: the new tests fail.
- [x] Implement. The runner keeps the stop in a local variable set only by `interrupt(stop)`. `summary` stays raw in the runner.
- [x] Run the same tests and `bunx tsc --noEmit`. Expected: pass. Commit.

### Task 3: A finished session that cannot be measured (#2138)

**Files:** `src/engine/context-policy.ts` (`engineHandoffNote` 1151, `recoverExpiredSession` 1189, `completeHandoff` ~1389), `src/engine/ledger.ts` (4340-4353). Tests `tests/handoff-failure-loop.test.ts`, `tests/pipeline.test.ts`, `tests/ledger.test.ts`.

**Interfaces (produces):** `ledger.endedResumes(folder, chatId): boolean` and `ledger.retireEndedResumes(folder, chatId): void` replace `completedResume` and `retireCompletedResume`. `engineHandoffNote` takes `cause: "write-failed" | "transcript-missing" | "transcript-unreadable"`.

- [x] Write failing tests, one per case, that call `recoverExpiredSession` and then check `lastSessionFor`:
  - Returns true for a transcript that is empty, malformed, a symlink, or missing; for a last order that ended `error`; for two old resume ids in the chat. Afterwards `lastSessionFor` is undefined, so no older id comes back.
  - Returns false for a transcript with a usage record, an order with no outcome, a customer order in the history, another chat, a running session, or unreadable git.
  - The note for a failed order does not contain "ended successfully". A symlink's target text is never in the note.
- [x] Change the existing tests that expect these transcripts or failed orders to stay held. Name ADR-0167 in the test title.
- [ ] Run `bun test tests/handoff-failure-loop.test.ts tests/pipeline.test.ts tests/ledger.test.ts`. Expected: the new tests fail.
- [x] Implement. "Unmeasurable" = `inspectTranscript` refuses the file or it has no usage record. Retire and record in the one existing transaction.
- [x] Run again with `bunx tsc --noEmit`. Expected: pass. Commit. (AC8)

### Task 4: The run end, the ledger and the queue respect the stop

**Files:** as in the ownership table. Tests `tests/dispatch.test.ts`, `tests/pipeline.test.ts`, `tests/todo-queue.test.ts`, `tests/todo-retry.test.ts`, `tests/queue-recovery.test.ts`, `tests/thread-state.test.ts`, `tests/ledger.test.ts`, `tests/reload.test.ts`, `tests/idle.test.ts`, `tests/plans.test.ts`.

**Interfaces:** Consumes Task 2. Produces `TodoQueue.retry(id: number, opts: { by: "operator" | "company"; operatorMessageAt?: number }): string`, outcome status `"stopped"`, and `TodoEnd.stopped?: RunStop`.

- [x] Write failing tests:
  - Dispatch: an operator stop → outcome `stopped`; todo `failed` with failure `stopped_by_operator`; text = `stopLine` + `/todo retry N runs it again`; no `[ede_diagnostic]` in any reply. It holds when `run.done` never settles, and when a reload stop came first.
  - Dispatch: the report to the company says not to retry or send the task again unless the operator asks.
  - Dispatch: the same result with no stop → `error`, reply uses `plainRunError`, raw text in the run-end event. A successful turn, then a stop → `done`.
  - Queue: an operator stop skips `decideEnd`, `requeuesBig`, the retry ladder and the failure pause; the next queued todo starts.
  - Queue: `retry(id, { by: "company" })` is refused with a reason when `operatorMessageAt` is absent or not later than the stop; allowed when later. `by: "operator"` is allowed. A retry clears `failure`.
  - Recovery: a `running` todo whose current order has an operator `run_stop_requested` ends `stopped_by_operator`. With a newer order id it gets the usual `restart` retry.
  - `threadFacts`: an old failure followed by a stop → no failed thread and no `thread_failed` item, from the outcome source and from the todo source. A direct pipeline session gives the same, with a non-alert final line.
  - A reload stop is still `reload` (transient). Idle close, queue retire and plan-card stop each record their code; the plan card records the operator.
- [ ] Run the listed test files. Expected: the new tests fail.
- [x] Implement. In `dispatch.ts`, `stopLiveRun(stop?)` updates the kept stop with `strongerStop` before the `stoppingRun ??=` return. Cause order: early stop, success, operator stop, today's chain.
- [x] Update every reader of outcome status: `ledger.ts` near 743 and the `IN (...)` list near 3389, both `threadFacts` sources, and the types at `run-heads.ts:42`, `thread-state.ts:17` and `trace.ts:212`.
- [x] In the todo tool, pass `by: "company"` and the time of the message from `operatorTurnMessage`. The changeset card, `retryLeg` and attention taps pass `by: "operator"`. For `commands.ts:657`, change only that call.
- [x] Run again with `bunx tsc --noEmit`. Expected: pass. Commit. (AC1, AC2)

### Task 5: Stop controls and the console

**Files:** as in the ownership table. Tests `tests/commands.test.ts`, `tests/web-channel.test.ts`, `tests/console-confirm.test.ts`, `tests/console-projects.test.ts`, `tests/console-i18n.test.ts`, `tests/dashboard.test.ts`, `tests/corrections-record.test.ts`.

**Interfaces:** Consumes `requestStop`. Produces `DashProject.stop: { kind: "task" | "session"; target: string; todoId?: number }`; `killProject(id, chatId, deps, { surface, target? })`; `POST /kill { id, target }` → `{ ok: true }` or `{ ok: false, code: "target_changed" }`; `confirmTap(armedAt, now): "arm" | "wait" | "fire"`.

- [x] Write failing tests:
  - `/kill <name>`, a Telegram tap and a console tap each record their surface and todo through the one `requestStop` path. `killSession` keeps its correction note.
  - `target` = `<sessionId>:<currentOrderId>`. A changed or absent target on the console path stops nothing and returns `target_changed`. The company session is still refused.
  - `confirmTap`: second tap at 599 ms → `wait` and still armed; at 600 ms → `fire`; at 4001 ms → `arm`. A new `target` for the same row is not armed.
  - Labels: `Stop task #2260`, `Stop this run`, `Close idle project`, in EN and AR. In AR, `#2260` is inside an LTR isolate.
  - A `stopped` order shows `⊘` and "stopped by you" in the console's and in `/recent`'s list, not `⏳` or `✗`.
- [x] Run the listed files. Expected: the new tests fail.
- [x] Implement. Add the locale keys, also `todo_stop_holder` for Task 7: EN "stop what holds it", AR "أوقف ما يحجزها".
- [x] Run again with `bunx tsc --noEmit`. Take one AR screenshot of a running row and an idle row. Expected: pass, numbers LTR. Commit. (AC3)

### Task 6: One holder fact on every surface

**Files:** as in the ownership table. Create `tests/queue-holder.test.ts`. Tests also `tests/queue-main-workspace.test.ts`, `tests/todo-queue.test.ts`, `tests/todo-wait-recheck.test.ts`, `tests/queue-liveness.test.ts`, `tests/main-slots.test.ts`.

**Interfaces (produces):** `HolderRef`, `HolderState`, `HolderView`, `readHolder`, `holderText` exactly as in the spec, Seam 2. `HolderDeps = { ledger; registry; thresholds: LivenessThresholds; longTurnAlertMs: number; queueHungHolderMs: number; cpuIdleSince?(sessionId: string): number | undefined }`. `TodoWait.holder?: HolderRef[]`.

- [x] Write failing tests:
  - `readHolder` returns each state in the spec's table, one case per row. With fresh heartbeats, old `lastProgressAt` and an idle CPU clock it is `hung`, not `working`. With no `cpuIdleSince` it is `silent`.
  - A holder that is only a registry session, only a claim, or a commit finish in another folder of the repository is returned and named. Session + order + todo of one run give one holder; a reused session names its current todo.
  - For one held todo, the wait line, `/todo`, the project view, the dispatch reply and `waitHolder` all contain the same `holderText`.
  - #2260: a finished session → `#2250 has finished, its session is closing`. #2254: `held by #2249 (working for ...)`. #2149: the reason changes to "engine reloading" and the holder stays. Full host: `3 of 3 slots in use` and the list.
  - `holderText(v, "worker")` has no command. A secret in the command is redacted for the operator.
  - A state change alone writes no new `todo_wait` event. A record without `holder` renders its reason and guide.
- [ ] Run the listed files. Expected: the new tests fail.
- [x] Implement. Build `HolderRef[]` from the owners that `facts()` already returns, in each held-project or full-host refusal of `queue-main-workspace.ts`. Do not change `main-slots.ts`. Remove the owner lookup in `waitHolder`.
- [x] Unreadable git keeps its own wait text that names git; a customer order in the history gives the side-lane text from Seam 4.
- [x] Run again with `bunx tsc --noEmit`. Expected: pass. Commit. (AC4, AC9, AC10)

### Task 7: Alerts, the stop button and the hung rule

**Files:** as in the ownership table. Create `tests/hung-holder.test.ts`. Tests also `tests/proc-tree.test.ts` (create if absent), `tests/tool-control.test.ts`, `tests/attention-actions.test.ts`, `tests/queue-liveness.test.ts`, `tests/todo-queue.test.ts`, `tests/config.test.ts`.

**Interfaces:** Consumes Tasks 2 and 6. Produces:
```ts
interface HungFacts { silentMs: number; cpuIdleMs?: number; toolUseId?: string; todoWaiting: boolean; exempt: boolean; commandStoppedAt?: number }
function judgeHungHolder(f: HungFacts, now: number, cfg: { queueHungHolderMs: number; wedgedAfterMs: number }): "none" | "stop_command" | "stop_run";
function createHungHolderGuard(deps: HungHolderDeps): { sweep(): Promise<number>; cpuIdleSince(sessionId: string): number | undefined };
// ProcFs.cpuTicks?(pid: number): number | undefined   (utime + stime + cutime + cstime, /proc/<pid>/stat)
// tool-control.ts: callPids(deps, call): Promise<{ host: number[]; container: number[]; unknown: boolean }>
```

- [x] Write failing tests:
  - `judgeHungHolder`: 60 min silent and idle, a todo waiting → `stop_command`. One minute less, `cpuIdleMs` undefined, no todo waiting, `exempt`, or knob `0` → `none`. Command stopped and `wedgedAfterMs` more silence → `stop_run`; progress after the stop → `none`.
  - Sampler: changed ticks or a changed pid set resets the clock. A container process that uses CPU keeps the holder `working`. A failed container lookup → `cpuIdleSince` undefined. It samples with the knob at `0`.
  - Sweep: `stop_command` calls `controlTool` once with an engine actor; `stop_run` calls `requestStop` with code `stall`, and the todo becomes `retry`. A holder that changed since the check → nothing is stopped. Two overlapping sweeps act once. The event holds ages and ids, no command text.
  - Alerts follow the table: #2149 at 10 min, with the holder text; #2232 background task at 20 min; a normal working holder and an approval never; a silent command that uses CPU at 20 min.
  - `todo_stop_holder`: `hung` → stops the command and the holder's todo goes on; `background` → stops that task; `idle` or `leftover` → operator stop of the run. The reply says which. A changed holder → "nothing was stopped".
  - Config: absent → `3600000`; `0` stays `0`; a negative or text value → the default.
- [x] Update the action list in `tests/queue-liveness.test.ts` (~92) to `["todo_retry", "todo_stop_holder", "todo_cancel", "snooze"]`.
- [x] Run the listed files. Expected: the new tests fail.
- [x] Implement. Move the pid lookup in `controlTool` (~146-163) into `callPids` and use it in both places. Add the sweep next to `waitLoops` in `daemon.ts` and pass `cpuIdleSince` to the queue. Replace `holderIsLive`'s muting with the state from `readHolder`.
- [x] Document `queueHungHolderMs` in `docs/CONFIG.md` next to `dispatchStallMs`, with the alternative `0`.
- [x] Run again with `bunx tsc --noEmit`. Expected: pass. Commit. (AC6, AC7)

### Task 8: Final check

- [x] Run every test file named in Tasks 1-7 together, then `bunx tsc --noEmit`. A known unrelated red test is "async checkout discovery"; report it, do not hide it.
- [x] Search `src/` for the texts "exclusive run", "no run is recorded" and "[ede_diagnostic]". Expected: none can reach the operator alone.
- [x] Run `/security-scan` on the change (process control and a new action on an admin route).
- [x] Have a fresh reviewer check the diff against AC1-AC10. Fix the findings, test first.
- [x] Set the ADR's status to accepted with the date of approval. Mark this plan's checkboxes. Commit.
- [x] Report "built on dev, not live". Ask the operator before a restart. Do not push.

## Result (23 December 2026)

- Built on `dev`, not live. 1882 tests in 70 files passed and `bunx tsc --noEmit` was clean. The full suite was not run.
- The unticked steps: in Tasks 3, 4 and 6 not every new test was seen failing first.
- The final review found five defects. All are fixed: remote and migration work is only alerted, an unanswered
  stop no longer blocks the guard, the run stop fires after the command stop, a limit wait is named and kept,
  and the queue retirement records no wrong todo.
- The deep scan has no new finding in the files of this work that blocks. It lists 10 high findings elsewhere
  (`apps/mobile/package-lock.json`, and vendored Dockerfiles under `agent/desks/research/_ext`).

