# W8 standalone loop launch admission

Status: bounded implementation brief, 2026-11-11; design only, local source work. No runtime
activation, loop fire, restart, network/index/model invocation, publication or CI launch.
Read CLAUDE.md, CONTEXT.md (Loop, Session, Settled, Main slot), ADR-0109 and the shared-launch
admission brief. The controller/pipeline foundation is commit `09feecf`; preserve its P1 fixes.
Dispatch, ingress and replay caller integration is separately owned and remains in flight.

## Actual gap and boundary

- `loops.ts:945` and `1057` run manual/scheduled fires. After `preFire`, both call
  `runProjectLoop`; neither currently supplies the daemon's admission controller.
- `project-loop.ts:110` invokes `runOrder` without registry registration or ledger order
  persistence. Its order is real SDK input, not a todo. `spendLabels.loopRunId` records spend
  lineage but does not reserve launch capacity or prove order identity.
- `loop-runner.ts:56` checks the goal before the first iteration and between iterations.
  `loopRunExtras` constructs that check separately. A judge goal calls its own `runOrder` in
  `goal.ts`; guarding only `iterate` leaves judge workers outside admission.
- `preFire` runs the configured gate and distinguishes skip/done from worker. Script-only
  command/builtin fires terminate here; they must never reserve an SDK worker slot. A worker
  gate may itself execute a command before this classification returns: command-gate resource
  isolation is not part of this SDK-launch change and must not be claimed as covered.
- `loop-fire.ts` persists `loop_runs`, but currently calls `endRow(... outcome:error, gate:fire)`
  provisionally for a successful worker gate. The row therefore already has `endedAt` while
  the worker runs. `lastLoopRun(name)` is not an exact-id ownership reader.
- `runOrder` awaits instruction observation, including on rejection; Codex awaits bridge/turn
  cleanup. Loop-level `loopPlans` is also awaited in a `finally`. Preserve these completion
  boundaries rather than releasing at a model result event or fire start acknowledgement.

## ADR-0109 refinement and rejected alternatives

Extend the existing controller's private claims map with one **loop-fire canonical claim**,
identified by the actual persisted loop run. It owns preparation and the serial sequence of
goal checks, context gates and worker iterations for that fire. It is a canonical owner of its
resolved folder and consumes one host slot while preparing/running/settling. It is not a main
todo, private workspace, registry session or second scheduler. Existing SQLite orders and
loop_runs retain audit identity; no new table or migration is needed for this process-local
preparation authority. Use the existing ledger PKs for exact identity readers.

Reject fake Registry.add calls (no real interactive handle exists), fabricated TodoRows, a
separate loop lock/map, host-only admission (would not block private work on the same project),
and independent iteration claims that leave goal/context/plan reads exposed between workers.
Reject guarding only project-loop's iterate: judge goals launch first. Do not count sequential
judge/worker orders as simultaneous host owners. Do not use spend labels, recent-history pages,
latest-loop-by-name or event payloads as binding authority.

This preserves canonical loop execution; it grants no sealed/native tool capability and does
not make private resource composition available. Carry this narrow decision record into
ADR-0109 with its documentation owner; avoid unrelated ADR edits.

## Controller contract

Names may follow local conventions, but ownership must be explicit:

1. `claimLoop` takes an exact persisted worker-mode `loopRunId`, resolved folder and live holds.
   It synchronously validates identity/capacity and inserts a frozen opaque capability in the
   existing map. Capture immutable loop name, folder, how, observe and startedAt. Missing,
   terminal, script/builtin, foreign-folder or already-claimed runs refuse before preparation.
2. `bindLoopOrder(claim, order)` validates the actual immutable SDK Order against `orderById`:
   id, folder, source, chat, task and createdAt. Require own-work source and the expected loop
   chat identity, captured fire identity, and no other active binding to that order. Return an
   exact opaque order binding for this phase. A caller must not choose a registered session id
   or adopt a todo attempt. Binding changes the key from preparation to that order without
   adding capacity. Unbind only after its complete run/observation/cleanup has settled; retain
   the fire claim through inter-iteration checks and context gates.
3. A sequential phase may bind a new actual order only after its predecessor settled. Both
   `settleLoopOrder` and `releaseLoop` compare exact capabilities and current generation;
   stale/copied/foreign release cannot remove a successor or another fire. Reject concurrent
   judge/worker execution through one claim rather than silently undercounting it.
4. `recheckLoop` rereads applicable holds, captured loop identity and host capacity, excluding
   only this exact owner. Private reservations/runs/finalizers/consumers/quarantine on the
   same canonical root always block. Canonical opens and private queue selection see the loop
   claim immediately, before the first asynchronous preparation call.

Preserve the current loop policy for existing canonical sessions rather than copying
`claimCanonical`'s idle-session rejection: a pinned idle company entry must not starve its
loops. `folderBusy` distinguishes a mid-turn/preparing worker from a warm session between turns;
observe fires currently bypass the busy-session check. Reuse those exact engine facts and
captured fire mode for loop admission. This compatibility is limited to ordinary canonical
sessions; observe/read-only is never permission to overlap an owned private pool or consumer.
An already admitted standalone loop prevents another standalone canonical fire on that root.
Existing live follow-up behavior is not redesigned here. Count any permitted warm worker and
the standalone loop separately against host capacity.

Normalize identity before claiming and use the approved canonical/private source boundary:
never open private checkout/scratch/control/consumer paths as canonical loop folders, and
never resolve Git metadata on the host merely to discover that a path was private. Use the
same identity for the persisted loop row, order and claim. Aliases must not create extra roots.
Do not scan a capped list as authority. Coordinate the full owned-storage identity seam with
its current owner; a missing required proof is a hold, not permission to launch.

## Actual launch/lifetime integration

After `preFire` yields `kind:worker`, acquire the fire claim synchronously before the manual
starting reply, `loopRunExtras` answer consumption, plan-start HEAD read, first goal check or
context preparation. Both manual and scheduled paths use one helper. Skip/done branches
retain existing gate reports and never claim. A worker-mode fire whose first command goal is
already met may briefly own preparation; release it without recording a fabricated SDK order.

Create one governed run wrapper for the fire and pass that same wrapper both to
`loopRunExtras`/`makeGoalCheck` and to `runProjectLoop`. This reaches the real judge and iteration
orders without changing goal judgement or building another runner. Before delegating each
actual Order: record it, validate/bind it, recheck holds, then call the existing injected/real
`runOrder`. Record its real outcome/session identity and settle its exact binding after the
returned promise and all owned observers/cleanup finish. Record loopRunId lineage as an audit
event and spend label; the captured capability plus exact ledger identity is the authority.
Retain judge-specific spend labels/read-only profile and worker/secretary profiles unchanged.

Keep the fire claim across goal commands, context selection, provider transitions, SDK retries,
iteration gaps and `loopPlans`. Preserve `runOrder`'s existing stale-resume retry as one order
binding. A judge timeout requests abort; it does not free capacity until the actual run settles.
`shouldStop` remains the existing cooperative check between iterations, not a fabricated /kill
handle or authorization to interrupt external work. Recheck drain/holds immediately before each
SDK call so a delayed gate/reply cannot launch during reload. Do not add auto-retry loops or
change the loop's iteration, cost/token, daily-fire or scheduling bounds.

Use an outer owned `try/finally` that also covers rejected start replies and setup exceptions.
Release only after known completion of all owned work, including asynchronous plan observation
and proposer cleanup. Presentation-only output need not retain capacity after resource cleanup.
If a failure cannot establish that an owned worker/cleanup ended, retain/report the exact claim
instead of releasing on timeout or arbitrary rejection. Do not turn an unknown outcome into a
successful loop. Ordinary run failures whose cleanup is proven complete can release normally.

Admission refusal produces a structured hold and existing stopped outcome, zero SDK calls and
zero spend. Manual callers receive the reason; scheduled callers remain quiet except the
existing rate-limited notice/attention policy. Classify it as a pre-execution gate hold, not
an unsuccessful executed iteration: do not increment quiet-failure alerts or consume a daily
SDK-fire count. Preserve the scheduler's existing lastRun/one-shot policy; do not silently add
an immediate retry or re-enable an at-trigger. Emit a bounded event so holds are inspectable.

## Persistence and composition seams

Add `loopRunById(id)` to ledger using the existing PK and row mapper. Correct the provisional
worker-gate write through a narrow gate-facts update (gate/fire detail only); do not call an end
operation before work ends, clear a prior terminal result, or rewrite migrations. Admission
requires the persisted running worker-mode row. Existing best-effort telemetry may remain for
script paths; absence/failure of required identity persistence refuses SDK launch.

Loop runs do not currently own private containers or resumable durable workspaces. Do not add
workspace rows or include every historical unfinished loop row as permanent host occupancy.
Process-local claims end with the owning process; boot must not replay unfinished loop orders
or infer success from them. Preserve existing interrupted-order reporting, and ensure these new
order rows do not masquerade as pending todo finalizations. Any future durable loop resource
requires its own proven recovery contract before it can use this simple lifetime model.

Next worker owns `loops.ts`, `project-loop.ts`, narrow controller/loop-fire/ledger API changes and
their tests, plus agreed injection lines in daemon/Telegram/web-channel. Coordinate those lines
with root; do not touch the active dispatch/ingress/replay/todo-queue caller worker's files.
No worker is alone in the codebase; preserve concurrent edits. Inject the same early daemon
controller into all three scheduled calls (normal, secretary, memory-tidy), Telegram `/loop`
and run buttons, and web-channel `launchLoop`. Required production deps must fail closed when
missing; optional isolated test seams must not become an unwired production bypass.

## TDD and acceptance

Use real temporary ledgers/controller and deferred fake SDK handles; no models or host commands.

- `tests/queue-main-workspace.test.ts`: exact loop identity; script/terminal/wrong-folder refusal;
  copied/foreign/stale capabilities; fabricated or reused order binding; one host owner across
  sequential orders; other workers still count; private/consumer/unknown holds both directions.
  Prove self-recheck excludes only its own binding, preserving the earlier host P1 fixes.
- `tests/loop-fire.test.ts`: successful worker gate remains nonterminal until actual finish;
  exact PK reader is not latest-by-name; missing persistence holds. Script-only/gated/capped
  paths never reserve. Admission holds preserve quiet and daily-spend semantics.
- `tests/loops.test.ts` and `loops-w4.test.ts`: latch manual start reply, initial judge, iteration,
  context gate and end-plan collection separately; each blocks private queue admission. A private
  preparation first prevents goal/SDK preparation. Two fires competing for the final slot yield
  one start. Exercise secretary, proposer, observe, idle default and warm canonical compatibility.
- `tests/project-loop.test.ts` and `goal.test.ts`: real order persistence/binding for initial judge
  and every iteration; provider flip never resumes the wrong SDK; judge timeout waits for abort
  completion; known startup throw releases; unknown settlement holds; late callbacks cannot
  settle the next order. Budget, denials, instruction observation and spend lineage remain intact.
- `tests/scheduler.test.ts` plus composition tests: all actual daemon/manual call sites share the
  same controller, script-only ticks remain runnable without ghost worker capacity, and drain
  during a preparation latch prevents a later SDK start. Test real helpers, not source strings
  alone. Private readiness remains unavailable when its producer is absent.

Fail the focused cases first, implement, run the affected cohort and `bunx tsc --noEmit`, then
the required full `bun test` when root's environment permits. Report blocked/pre-existing tests
separately; never substitute a passing fake producer. Finish with changed path:line items,
commands/results and remaining composition gaps. Built locally is not live.
