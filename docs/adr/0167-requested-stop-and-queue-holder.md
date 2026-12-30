# ADR-0167. A requested stop is its own outcome, and every queue wait names its holder

Accepted on 23 December 2026 (neo #2261): the operator approved
`docs/superpowers/plans/2026-12-23-stuck-tasks.md`. Amends ADR-0007, ADR-0027, ADR-0058, ADR-0128 and ADR-0141.

## Context

Evidence: `docs/investigations/2026-12-23-stuck-tasks.md`. Two faults made Neo look stuck.

1. **A stop looked like a crash.** The console stop control sends `POST /kill`. It cuts the run and records
   nothing. The SDK then returns `[ede_diagnostic] ...`, so the todo ends `failed`, a "thread failed" item opens,
   and the chief of staff starts the task again seconds after the operator stopped it (#2260, #2261).
2. **A wait hid its cause.** Admission knows which run holds a project, but returns only a reason word. Other code
   then looks for the holder again, in another place, and can miss it. So the operator read "exclusive run", "no run
   is recorded" or "engine reloading" while a run held the slot (#2182, #2149, #2260). A holder that is alive but
   silent also muted the long-wait alert, so nothing asked for action for hours (#2149).

One gap stays from #2138: a finished session whose transcript cannot be measured can still wait for ever.
ADR-0141 released the case where the transcript is missing. It did not release an empty or unreadable one.

## Decision

**Requested stop.** `interrupt(stop?)` carries a typed `RunStop` (the ADR-0058 `Actor`, a `code`, the time, the
todo). It is recorded as a ledger event before the run is cut. An operator stop
outranks an engine stop; otherwise the first wins. The result carries it, and
only this value makes a run "stopped". Text is never matched. For the operator's stop: outcome status `stopped`,
todo failure code `stopped_by_operator`, no attention item, no automatic retry, no queue pause, no thread
failure. The company may put the todo back only while a later operator message is being answered; code checks
this. The engine's own stops keep their present codes (`reload`, `stall`). A turn that succeeded stays `ok`.

**Holder.** The admission decision returns `{ wait, holder }`. The holder is an identity (kind, todo, session,
since), stored with the wait. Its state, last activity and command are read when it is shown. One function
renders it for the wait line, `/todo`, sessions, the dispatch reply and the alert.

**No silent hold.** The long-wait alert is quiet for a holder that is really working, already has its own
card (an approval, a plan), waits for an API limit, or is about to be retired by the queue. It fires for a
silent holder, a hung one, a leftover, and, after `longTurnAlertMs`, a background task, a stopping run or a
silent command that uses CPU. The card names the holder and has a button that stops its command, its
background tasks, or the run when neither is the cause. The button refuses a limit wait.

**Hung holder: the operator's choice.** `queueHungHolderMs`, default 60 minutes, `0` = alert only. The engine acts
only when all of these are true: a todo waits behind the run; the run has had no activity for the whole time; it
is not waiting on the operator, a limit, a verification or a commit; it has a running command; and the processes
of that command, in containers too, used no CPU for the whole time. If CPU cannot be read, it only alerts.
Neo never auto-stops a command when any of those processes holds an open TCP connection (loopback too) or is a remote
or database client such as `ssh` or `psql`, or is a migration (an argument with `migrat`, or `goose`, `flyway`,
`liquibase`, `alembic`, `atlas`). Its CPU is still read for the alert. The SDK's
`tool_progress` heartbeat is not activity here: it continues while a command hangs (seen on #2149). It
stops the one command first (ADR-0058). If the run stays silent for `wedgedAfterMs` more, it stops the run as a
`stall`, which retries. This narrows the operator order of 6 November ("never abort for silence") to this one case. A run
that blocks nobody is never touched, and ADR-0007 stands: there is still no wall-clock limit.

**Unmeasurable finished session.** `recoverExpiredSession` also accepts a transcript that is empty, malformed or
not a regular file, orders that ended badly, and more than one old resume ID in the same chat, when every one of
those orders has ended. It never resumes any of those sessions. All other ADR-0141 checks stay: valid ID,
operator work only, same chat, nothing running, no pending handoff, readable git. The note says what is unknown
and does not claim that the orders succeeded. A customer order in the history still holds: the wait says so and
points to a side lane.

## Considered options

- **Detect a stop from the `[ede_diagnostic]` text.** Rejected: SDK text changes, and a real failure can have the same text.
- **Reuse the outcome status `interrupted`.** Rejected: it means "cut by a restart" (ADR-0054) and the thread
  facts skip it, so an older failure of the same thread would show again.
- **Mark a stopped todo `cancelled`.** Rejected: the run did work that may need review, and `/todo retry` acts on `failed`.
- **Keep the reason word and make the guess better.** Rejected: two sources for one fact caused this bug.
- **Store the rendered holder text.** Rejected: it is stale at once and writes an event on every tick.
- **Turn on `dispatchStallMs`.** Rejected: it cuts runs that block nobody, against the order of 6 November.
- **A wall-clock limit on runs.** Rejected by ADR-0007: it kills good long work.
- **Alert only (`queueHungHolderMs: 0`).** Not the default: on 20 December the queue would still wait until someone reads
  the alert. It is the alternative the operator can choose.
- **Stop on silence without the CPU test.** Rejected: a quiet build or test gives no output and is good work.
- **A new queue service (Redis, BullMQ, Temporal).** Rejected: the SQLite queue lost and misordered nothing. The fault
  is in what the decision returns, and a second store would add another source for the same fact.

## Consequences

- No database migration: `outcomes.status` is free text, and the wait record gains an optional field.
- An operator-stopped todo stays stopped after a restart of Neo.
- A wrong stop by the engine costs one command or one retry. The event records the evidence.
- A command that waits on remote work only raises an alert; the operator's Stop button still stops it.
