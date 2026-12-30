# Spec: no task is stuck without a named cause and an end (neo #2261)

Evidence: `docs/investigations/2026-12-23-stuck-tasks.md`. Decision: ADR-0167. Terms: `CONTEXT.md` (**Requested
stop**, **Holder**, **Session state**, **Transient end**). Order size big, kind bug.

## Goal

A stop looks like a stop. A wait says which task or session holds the project, what it is doing and what ends
it. No holder can keep a queue waiting without an action.

## Seam 1: requested stop

```ts
// src/engine/run-stop.ts (new)
export interface RunStop { by: Actor; code: "operator_stop" | "engine_reload" | "stall" | "idle" | "queue_retire" | "superseded"; at: number; todoId?: number; note?: string }
export const STOPPED_BY_OPERATOR = "stopped_by_operator";
export function requestStop(deps: { ledger: Ledger; registry: Registry; now(): number }, sessionId: string, stop: Omit<RunStop, "at">): Promise<RunStop | undefined>;
export function stopLine(stop: RunStop, now: number): string;     // "stopped by you from the console at 17:34 UTC" (resumeClock)
export function plainRunError(raw: string): string;                // the operator's sentence for a raw SDK diagnostic
```

- `SessionControl.interrupt(stop?: RunStop)`. `RunResult.stopped?: RunStop` is set only from it. An operator stop
  outranks an engine stop until the run end is recorded; within one rank the first wins. `stopLiveRun` runs once,
  but a later operator stop still updates the kept value.
- `requestStop` writes event `run_stop_requested` (session, CURRENT order, todo, who, surface, code) before it
  interrupts. `Actor` is the existing type in `tool-control.ts`. Each interrupt site passes a code. The registry keeps
  the stop of a session removed before its control is attached, and `attachControl` passes it on.
- Order of causes at the run end: early stop, success, operator stop, then today's chain. A run that never
  settles after an operator stop still ends as stopped, because dispatch keeps the stop itself.
- Operator stop: outcome `stopped`; todo `failed` with failure `stopped_by_operator`; no verdict, retry, re-queue
  as big or failure pause. The next queued todo starts as after any end. The text is `stopLine` plus
  "/todo retry N runs it again".
- `threadFacts` reads a stopped outcome or todo as "not failed", in both of its sources.
- `retry(id, { by })`: for `stopped_by_operator`, `company` is refused unless `operatorTurnMessage` returns an
  operator message later than the stop. A successful retry clears the code. The dispatch report tells the company not
  to retry or send the task again unless he asks. Code enforces the retry part; a new brief stays the company's judgement.
- Boot recovery reads `run_stop_requested` for the todo's current order id: a stopped run is not run again. A todo
  that was stopped, retried and then cut by a restart is retried as today.
- `plainRunError` runs after classification. The raw text stays in the ledger event of the run end.

## Seam 2: the holder

```ts
// src/engine/queue-holder.ts (new)
export interface HolderRef { kind: "todo" | "session" | "claim" | "handoff" | "commit"; key: string; todoId?: number; orderId?: string; sessionId?: string; since: number }
export type HolderState = "working" | "approval" | "plan" | "background" | "silent" | "hung" | "idle" | "stopping" | "limit" | "leftover";
export interface HolderView extends HolderRef { state: HolderState; lastActivityAt?: number; command?: string; ends: string; you: string }
export function readHolder(ref: HolderRef, deps: HolderDeps, now: number): HolderView;
export function holderText(v: HolderView, audience: "operator" | "worker"): string;
```

- Every refusal in `queue-main-workspace.ts` for a held project or a full host returns `{ wait, holder?: HolderRef[] }`,
  built from the same `facts()` that decided it. `decideMainPlacement` stays pure and does not change.
- One run is one holder: its session, order and todo are joined. A reused session shows its current todo.
- `TodoWait` gains `holder?: HolderRef[]` (identity only). The `todo_wait` event is written when the reason or the
  identity changes, not when the state changes. When a reload starts, the reason changes and the holder stays.
- `holderText` is the only renderer. Example:
  `held by #2141 (working for 48 min, last activity 2 min ago). It ends when that task ends.`
  `held by #2149: its command "python3 -" has been silent for 41 min. Tap Stop, or Neo stops it at 60 min.`
- Silence is time since `lastProgressAt` (new on `SessionInfo`): the last SDK event that is not `tool_progress`.
  `lastActivityAt` is not enough: heartbeats move it, so a hung command can read as working. Other users of
  `lastActivityAt` do not change. States, first match wins (`readHolder` also gets `cpuIdleSince(sessionId)`):

| Condition | State | Alert at | Engine stop |
|---|---|---|---|
| no live run or claim backs it | `leftover` | released by the queue, else `todoWaitAlertMs` | - |
| a stop or close is in progress | `stopping` | `longTurnAlertMs` | - |
| waits on a tool approval / on a plan | `approval` / `plan` | its own card | never |
| waits for an API limit to reset | `limit` | never (it goes on by itself) | never |
| between turns, task in the background | `background` | `longTurnAlertMs` | never (ADR-0166 for wait loops) |
| between turns, nothing running | `idle` | retired by the queue, else `todoWaitAlertMs` | - |
| progress inside `wedgedAfterMs` | `working` | never | never |
| silent, its command uses CPU | `working` ("command silent, using CPU") | `longTurnAlertMs` | never |
| silent, its command used no CPU for `wedgedAfterMs` | `hung` | `todoWaitAlertMs` | at `queueHungHolderMs` |
| silent, CPU unknown or no command | `silent` | `todoWaitAlertMs` | never |

- The command is shown only to the operator, shortened, and goes through `findSecret`. A worker's receipt has the state only.
- A full host says "N of N slots in use" and lists the holders. No surface prints "exclusive run" alone.

## Seam 3: alert and hung rule

```ts
// src/engine/hung-holder.ts (new; same shape as wait-loop-guard.ts)
export function judgeHungHolder(f: HungFacts, now: number, cfg: { queueHungHolderMs: number; wedgedAfterMs: number }): "none" | "stop_command" | "stop_run";
export function createHungHolderGuard(deps: HungHolderDeps): { sweep(): Promise<number>; cpuIdleSince(sessionId: string): number | undefined };
```

- The alert times are in the table. Alert time is measured on the wait and, for `longTurnAlertMs`, on the holder's state.
- The card gets the action `todo_stop_holder` ("Stop what holds it"). The server checks that the holder is still the
  same, then acts by state: `hung` or `silent` with a command stops that command; `background` stops that task (both
  with `controlTool`, so the holder's todo goes on). A limit wait, and a holder that works again or waits for
  the operator, are refused. Anything else is an operator stop of the run. The reply says which.
- One sampler in the guard reads CPU on every daemon tick for silent holders, also when the knob is `0`. `ProcFs`
  gains `cpuTicks?(pid)` (own plus reaped-child time). It covers the command's process tree and the processes of
  its `docker exec` calls (the lookup `controlTool` already uses). A changed total or a changed set of processes
  counts as use. If a container lookup fails, CPU is unknown.
- Added after the final review: Neo never auto-stops a command when the work may run elsewhere or is a migration (an
  open TCP connection, a remote or database client, a migration command). Its CPU is still read for the alert: busy
  reads "using CPU", idle reads `silent`, never `hung`. A migration that uses a Unix
  socket and matches none of these can still be stopped.
- `stop_command` needs silence and no CPU use for the full `queueHungHolderMs`, a todo waiting behind it, and no
  approval, plan, limit wait, verification or commit finish. `stop_run` follows if silence lasts `wedgedAfterMs` more.
- `stop_command` calls `controlTool` with `by: { kind: "engine" }`. `stop_run` uses `requestStop` with code `stall`; a
  todo then follows its retry ladder and effect review. A direct session is stopped and can be resumed.
- Config `queueHungHolderMs`: default `3600000`; `0` = alert only. In `src/config.ts` and `docs/CONFIG.md`.

## Seam 4: a finished session that cannot be handed off (#2138)

- `5e4ea89f` did not end that block; `8ae96693` (ADR-0141) did, on 19 December. This closes the cases it left.
- `recoverExpiredSession` also accepts a transcript that is unmeasurable: `inspectTranscript` refuses it, or it has no
  usage record. A measurable transcript keeps its normal handoff.
- `ledger.endedResumes(folder, chatId)` replaces `completedResume`: every operator order with a subscription resume id
  in this folder and chat has an outcome, good or bad. `retireEndedResumes` retires them all in the one transaction,
  so no older id comes back.
- A customer order in that history still holds the todo. The text says so and gives the way out: cancel it and send it as a side lane.

## Console

- A project row carries `stop: { kind: "task" | "session"; target: string; todoId?: number }` from `dashboard.ts`.
  `target` is session id plus current order id. Labels: "Stop task #N", "Stop this run" (no todo) or "Close idle project".
- `POST /kill` takes `{ id, target }`. If the target changed or is absent, the server stops nothing and returns
  `{ ok: false, code: "target_changed" }`; the console shows the catalogue text and refreshes.
- `confirmTap` ignores a second tap inside `CONFIRM_MIN_MS` (600). The arm is bound to `target`.
- All text is in the EN and AR catalogues. `#N` and times are LTR isolates.

## Acceptance criteria

1. **Operator stop.** From the console, Telegram, `/kill <name>` or the plan card: the todo ends "stopped by you from
   <surface> at HH:MM UTC" with the retry command. No diagnostic text, no attention item, no automatic retry, no company
   retry without a later operator message, also after a restart. The event names who, where and which todo.
2. **Real ends stay real.** The same diagnostic without a stop is `failed`, with a plain sentence for the operator and
   the raw text in the ledger. A stop after a successful turn stays `ok`. A reload stop still retries.
3. **Console.** The control names what it stops. A double-click does not stop anything. A tap on a changed target
   stops nothing and says so. EN and AR exist; `#N` stays LTR in Arabic.
4. **One fact.** For the same held todo, the wait line, `/todo`, sessions, the dispatch reply and the alert name the same
   holder and state. A holder that is only a registry session or a claim is named too.
5. **#2182.** A plan approved or dropped on any surface ends the "waiting for approval" hold (the #2188 work).
6. **#2149.** A silent command that uses no CPU in front of a queued todo: alert at 10 min that names it, with Stop;
   at 60 min the command is stopped, then the run if it stays silent. With `0`, alert only. A silent command that uses
   CPU, also inside a container, is never stopped, and alerts only at `longTurnAlertMs`. Heartbeats do not hide a hang. A reload in between keeps the holder's name.
7. **#2232.** A background task past `longTurnAlertMs` that holds a queue is named in the wait and raises the alert.
   ADR-0166 still stops a wait loop; the engine stops no other background work.
8. **#2138.** A finished session with an empty, malformed or missing transcript, or a failed last order, is replaced by
   an engine note and the todo starts at the next pass. If git is unreadable, the wait says that.
9. **#2249, #2254.** A todo behind normal work names the task in front of it and raises no alert.
10. **#2260.** A todo behind its project's own finished session says "#2250 has finished, its session is closing" and
    starts when it closes.

## Edge cases

- Stop during start (no live handle yet), two stops, stop during a reload: the operator's stop wins.
- Stop of a side lane, a direct session, or a customer session's lane: recorded, same end rule for each.
- The holder ends between the check and the tap or sweep: nothing is stopped.
- A holder in another folder of the same repository (commit finish): named as `commit`.
- Old `todo-wait` records without `holder`: shown with the reason and `waitGuide`, filled at the next pass.

## Not included

The size guard's money rule on a probe test file name. Anything in eticket-v3. A confirm step for Telegram's
one-tap stop. The cause of the #2149 command hang.

All of this is "built on dev" until Neo restarts, which needs the operator's approval.
