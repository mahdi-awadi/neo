# Investigation: tasks that stick or stop with no clear reason (2026-12-23)

Source: ledger events and messages (`data/ledger.db`, a read-only copy), the daemon log, the proxy
access log and the code at `8a5754b2` (the running build). Times are UTC. Order: neo #2261.

## Summary

Two different faults look the same to the operator ("nothing is happening"):

1. **A run is stopped and Neo does not say that it was stopped.** It reports a failure with raw SDK text.
2. **A task waits and Neo does not say what it waits for.** The line says "Waiting: exclusive run".

## Cause 1: a console stop request shows as an unexplained failure

The proxy log has a `POST /kill` from a signed-in console session just before each cut run today.

| `POST /kill` | run cut | what was cut |
|---|---|---|
| 07:18:44.171 | 07:18:44.789 | eticket-v3 order 2009b9a0 (project note #1473) |
| 17:34:09.493 | 17:34:09.638 | eticket-v3 #2260, first run, 3 s after its start |
| 17:39:29.699 | 17:39:30.649 | eticket-v3 #2260, second run |
| 17:39:45.356 | 17:39:45.377 | neo #2261 (this investigation) |

A fifth request (17:39:20.654) cut no run. The log does not name the target project or show the intent.

In code:

- `killProject` (`src/engine/commands.ts`) calls `interrupt()` and records nothing: no event, no line.
  Typed `/kill` records a correction. The console button and the Telegram tap do not.
- The run ends with the summary `[ede_diagnostic] result_type=user …`. `consumeStream`
  (`src/engine/session-runner.ts`) writes "interrupted" only when the summary is empty.
- The todo ends `failed`. A "thread failed" attention item opens. The chief of staff sees an unknown
  failure and retries. Today it retried #2260 twice and #2261 once: a stop and retry loop.
- The console button is a small `×` on the project row (`src/frontends/web/app.ts`). The row does not
  say that it stops a running task. `confirmTap` accepts any second tap within 4 s, so a double-click
  stops the run. It is not proven that this happened.

## Cause 2: a wait does not name its holder

Five days, 171 todos, 93 with a wait. `exclusive_run`: 74 waits, 1762 minutes in total.

| todo | waited | what really held it | what Neo said |
|---|---|---|---|
| #2182 aqela | 252 min | a session still marked "waiting for plan approval" after the approval | "exclusive run" … "no run is recorded in this folder now; tap retry now" |
| #2149 eticket-v3 | about 3 h 30 | a hung shell command in a running session (`session_stuck: wedged`, 15 events) | "exclusive run", later overwritten by "engine reloading" |
| #2232 aqela | 115 min | a shell wait loop that could not end (fixed by ADR-0166) | "exclusive run" / "background task" |
| #2138 ops | about 31 h | "no verified size record": the handoff could not start | "an operator may need to look at it" |
| #2249, #2254 aqela | 163 and 152 min | normal order: continuations ran first | "exclusive run", no task number |
| #2260 eticket-v3 | 18 s | its own finished session (#2250), retired by the queue | "exclusive run" |

In code:

- `waitWords` turns the reason code into the text. No holder is named.
- The long-wait alert asks `waitHolder` (`src/engine/todo-queue.ts`). It reads only
  `ledger.mainAdmissionOwners()`. The admission decision also counts registry sessions and in-memory
  claims (`owners()` in `src/engine/queue-main-workspace.ts`). So the alert can say "no run is
  recorded" while a session holds the project.
- The watchdog sees a wedged session (`session_stuck`). That fact is not joined to the waiting task.
  `dispatchStallMs` is 0, so no dispatched run is aborted for silence (ADR-0007).

## Related facts

- **#2182 has a written, uncommitted fix** (todo #2188): the plan-approval block release. It waits for
  Approve & build. Files: `dispatch.ts`, `pipeline.ts`, `plan-watch.ts`, `session-status.ts`,
  `tests/plan-approval-block-release.test.ts`, one plan file. This is not a second fix to write.
- **#2260 moved from standard to big** at 17:39:07 (rule `money`, path
  `services/financial-service/domain/financepush/zz_probe_emptynumber_live_test.go`). A big task waits
  for its plan approval. This is the size guard working as written, not a stall.
- **#2138:** `8ae96693` (ADR-0141, 19 Dec, in the running build) ends the usual case. An unreadable or
  missing transcript, or a failed last order, can still hold a task (plan Task 3).

## Not verified

- Which project each `POST /kill` targeted, and whether the operator meant to stop the run.
- What exactly left the #2149 command hung.
