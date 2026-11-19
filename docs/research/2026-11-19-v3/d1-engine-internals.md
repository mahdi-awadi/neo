# D1 — Neo engine internals audit (queue self-healing input)

Read-only audit of `/home/neo`, branch `dev`. **Note:** `dev` moved during the audit, from b8e3ada to 2129c6a (W8 launch probes and composition: 1e990a9, feb7661, 424824e, 2129c6a). Line numbers are from 2129c6a. **Running build** = boot 2026-11-19T20:01:29Z at 0491442 (`engine_boots`). `git merge-base --is-ancestor`: 9717c6e, 4ffe75d, 0491442 are **live**; **34059d4 (the /reload owned-row fix) and the W8 commits are dev-only, not live**, so stall 3 can still happen today. The line numbers were taken with `grep -n` or numbered reads; a few ranges are approximate. Every `file:line` below was read today (**verified**) unless it is marked **not verified**. Config values come from `loadConfig()`. Ledger counts come from a read-only open of `data/ledger.db` at about 22:45 UTC on 19 Nov.

## 1. Reload and restart

**Path.** `/reload` (`src/engine/commands.ts:445`) → `requestReload` (`src/daemon.ts:672`) → `shutdown("/reload")`. SIGTERM and SIGINT use the same function (`daemon.ts:670`).

| Step | What happens | Evidence |
|---|---|---|
| 1 | `noteShutdown` records the cause. `lifecycle.beginDrain()` makes the pipeline, dispatch and queue refuse new work. | daemon.ts:653; reload.ts:21-27 |
| 2 | A failsafe timer runs `process.exit(1)` after `drainWindowMs + 2×stopFrontendsMs` = 90 s + 2×5 s = 100 s. | daemon.ts:657; reload.ts:132-135; config.ts:702 |
| 3 | `stopFrontends`: `bot.stop()` (confirms the Telegram offset) and `web.stop()`. Each hook has a 5 s limit. | daemon.ts:659, 1235; reload.ts:146-166 |
| 4 | `drainAndPersist`: it sends the wrap-up follow-up (FACTS + WIP note) to each **running** session. It polls every 1 s for up to 90 s, until no session is `running`. | reload.ts:76-85 |
| 5 | It calls `control.interrupt()` on each straggler (the SDK interrupt). | reload.ts:88-89 |
| 6 | It saves every open (running/idle) **non-side-lane** session: folder, SDK resume id, provider, task, last cause. | reload.ts:93-110 (`saveOpenSessions`) |
| 7 | Tool-call cards are cleared (bounded by `cardSweepMs`). History closes. `process.exit(0)`. | daemon.ts:664-667 |
| 8 | systemd restarts it: `Restart=always`, `RestartSec=2`, `KillMode=mixed`, `TimeoutStopSec=infinity`, `Slice=work.slice`. | `systemctl cat neo.service` (host unit) |

- **The drain waits only for registry sessions to leave `running`.** It does not wait for queue finalization, a commit finish, an in-flight handoff, or the async `onFinalized` of a run that ends during the drain. A dispatch that sees `draining()` ends with failure `reload` (dispatch.ts:2781, 2797). The queue treats `reload` as transient (todo-retry.ts:11): the todo goes to `retry` with the first backoff step, 15 min (config `todoRetryBackoffMs[0]`).
- **What is saved:** only the open-session snapshot (`saveOpenSessions`). **What is not saved:** the in-memory W8 claims (`queue-main-workspace.ts:57`), the queue sets `live`, `releasing`, `awaiting`, `awaitingCommit`, `attempts`, `ends` and `earlyAnswers` (todo-queue.ts:281-309), handoffs in flight (context-policy.ts:779, 784), commit-finish holds, API waits (`api-wait.ts:39`, a Map; only an `api_wait_ended` event goes to the ledger) and the cooldown. While the engine drains, a message gets "send that again in a moment" (pipeline.ts:412-413); it is not stored. Telegram keeps updates after `bot.stop()`. A message during a worker session switch is saved as a queued todo (lane `queue`) or a dispatcher report in the ledger (pipeline.ts:612-617).
- **What kills the workers:** stragglers get the SDK `interrupt()` (reload.ts:89). After `process.exit`, systemd stops the cgroup with `KillMode=mixed`. The code comment in `ledger.ts` (in `listPendingTodoFinalizations`) says this kills every worker of the old process. That systemd behaviour is **not verified** against the systemd docs today.

**Boot recovery, in order** (daemon.ts):
1. `loadConfig` :169, `openLedger` :175, SDK selection and auth.
2. `recoverInterruptedDispatches` :191. It writes `dispatch_end {interrupted:"engine restart"}` for a `dispatch_start` with no end in the last 24 h (`dispatchRecoverWindowMs`, config.ts:668; ledger.ts:4700-4708).
3. `bootLaunchAdmission` :199. It probes and composes W8 only when some `parallelSlots`>1 (launch-admission.ts:28-37), registers the default project (:41) and runs `restoreSessions` (:42). Each saved session comes back **idle** under its old order id (reload.ts:183-187). That idle entry is what kept the dead run "owned" (fix 34059d4 is on dev, **not live**).
4. `createTodoQueue`, then `todo.recover` :251. Each `running` todo becomes `retry` with failure `restart`, or `failed` (todo-queue.ts:1831-1850). The lane worktrees are swept.
5. `launchAdmission.recover()` :252: one pass of 100 finalization rows (queue-main-workspace.ts:302-322). `recoverWorkspaces` :253 (only if W8 is composed).
6. `todo.releaseOrphans` :255. Waiting todos whose decision closed are resumed or cancelled.
7. `recordBoot` :307, `bootReason` :311.
8. `endInterruptedOrders(prevBoot.at)` :317. It adds an `interrupted` outcome only to orders created **before the previous boot** that had no event in the whole previous life (ledger.ts:3182-3195). So it runs **after** step 5, and it does not cover runs that this restart cut.
9. Later steps: verify worktree sweep :563, deploy reconcile :582, `notes.sweepQuestions` :630, heartbeat :1134, `bootReplay` and golden sweeps :1152-1158, Telegram :1232, web :1248, `closeOrphans` :1264, PR reconcile :1272, health timer :1283.

**`src/engine/update-engine.ts` does not update the engine.** It builds the toolchain updater (ADR-0009) with three sources: `sdk`, `plugins` and `mcp` (update-engine.ts:41-58). The SDK source bumps the pin on a branch in a temporary worktree, gates on tsc and tests, fast-forwards the base branch and reports `restartNeeded`. It never restarts the daemon (update-sdk.ts:68-120). Plugins and MCP verify and roll back per item (update-plugins.ts:107-156, update-mcp.ts:232, 286-300). A `busy()` check defers work while a session is running. A grep of `src/` and `tools/` found no engine self-update (no engine `git pull`, no self-restart, no health check after a restart, no rollback). `/gated` only shows what is built but not running.

**Two daemons at once: what breaks.** There is no single-instance lock: a grep for flock, pidfile and lockfile in `src/` found none.

| Shared resource | What happens with two processes | Evidence |
|---|---|---|
| Telegram long polling | One process gets 409. 409 is treated as unrecoverable: `exit(1)` after 1 s, with **no drain and no session save**. | telegram.ts:1530-1560, 1187-1194 |
| Web console port | The second bind fails. `keepBinding` retries for ever (`webBindRetryMs`). | web.ts:833-865; daemon.ts:1248 |
| Boot recovery | **Worst case.** Process B's boot cuts A's live work (also `takeOpenSessions`, `bootReplay` marks A's replays cut, `closeOrphans` closes A's escalations): `todo.recover` re-queues A's running todos, `recoverInterruptedDispatches` writes `dispatch_end` for A's runs, and the finalization recovery can then finalize them. A run could run twice. The worktree sweeps (verify, lanes, golden) can remove A's live worktrees. | daemon.ts:191, 251-253, 563, 1155 |
| Heartbeat and loop scheduler | Each process ticks: loops fire twice, and so do digests, backups and updates. **Not verified:** whether `loop_state.last_run` dedupes a loop. | daemon.ts:1030-1134 |
| Session registry, claims, handoff and commit holds, API waits, cooldown | Each process has its own copy, so the admission caps and folder exclusivity are per process. | registry; queue-main-workspace.ts:57; context-policy.ts:779 |
| SQLite ledger | Shared, with a busy timeout. Safe at row level, but the invariants above break. | daemon.ts:175 |

## 2. Handoff (ADR-0021, context-policy.ts)

- **Triggers** (`decideContext`, :372-399): emergency (a cold resume of a known full session is *cleared*, not handed off), stale-resume, absolute-checkpoint, heavy, projected-overflow, above-sweet-spot, max-turns, max-age. Worker-transition triggers (`decideWorkerTransition`, :74-92): context-downgrade and model-change. Boundaries: `resume`, `settled`, `checkpoint`. Call sites: pipeline.ts:358 (resume gate), pipeline.ts:1443 (settle), dispatch.ts:1186 (worker transition), dispatch.ts:1646 (resume gate), dispatch.ts:2928 (end).
- **What needs the old session.** The handoff turn *resumes* the old SDK session by id (`resume: session.sdkSessionId`, :1219-1226). The old process does not have to be alive, but the transcript must be resumable. The worker must then write `neoNotePath(folder)` **in this turn** with all 6 sections (:1240-1245). Under `requireContinuity`, the old note moves to `.prev` first, so a worker that writes nothing fails (:1166-1187). A dirty tree defers a handoff unless the band is emergency (:828-856). The worker-transition path passes `allowUncommitted` (dispatch.ts:1168).
- **Timeouts:** the handoff turn is 180 s (`handoffTimeoutMs`, config.ts:716), then it is interrupted (:1229-1236). The folder is held at most 2×180 s = 360 s (`handoffHoldMs` :766-769, `trackHandoff` :784-805). A handoff that outlives the hold goes in `hungHandoffs`; the next gate then starts fresh (:779, 816).
- **Failure limit:** 2 `handoff-failed` rows for the same session id in a 30 min window (defaults :1070-1071; config 2 and 1 800 000). This is read from `context_events`, so it survives a restart. `todo retry` writes `handoff-failed-reset` (todo-queue.ts:1944).
- **`engineWrittenHandoff`** (:1155-1161) is called **only** at dispatch.ts:1176-1184, in the worker-transition path, once the failure block is reached. It keeps a complete saved note, or builds one from the task and the last 3 assistant texts, then runs `completeHandoff` strict. The other four `runHandoff` call sites have **no** engine-note exit. A non-strict handoff falls back to `idleStateNote` (:1281). A strict absolute-checkpoint handoff only records `handoff-failed`.
- **Wait reasons a handoff produces:** `handing off` (queue, todo-queue.ts:857-866), `handoff` (W8 placement, main-slots.ts:81), `canonical_open_held` (a canonical open with `handoff` set, queue-main-workspace.ts:127, 217) and `worker_transition` (dispatch.ts:1150-1191: active, unsafe, legacy-context, no verified note).
- **In memory only:** `handoffsInFlight`, `hungHandoffs`, `deferredSeen` (context-policy.ts:779-822), and the queue's `awaiting` and `earlyAnswers` (an answer that arrives during a handoff is lost on restart). **In the ledger:** `context_events` (handoff, handoff-failed, -reset, deferred, resumed) and `pendingHandoff`. The note file and its `.prev` are on disk.

## 3. Queue admission: every hold, claim and gate

Columns. **Store:** M = memory, L = ledger. **Guide:** has an entry in `WAIT_REASONS`. **Test:** `queue-liveness.test.ts` checks a reason in 2 ways. The source scan (:17-36) covers every reason that has a guide. The generic loop (:47-61) checks for each guide entry that one alert is raised after the limit. The only real scenario test is :74-93, for an `exclusive_run` leftover holder. **Exit:** whether the hold ends by itself. Holds that are not wait reasons (`retry`, `waiting`, batch, launcher) have no test case. **NO** = no automatic exit.

| Hold or reason | Set at | Cleared at | Store | Guide | Exit |
|---|---|---|---|---|---|
| `preparing` (folder) | todo-queue.ts:852-853 `releasing` | :906 finally | M | yes | auto |
| `preparing` (claim on the same root) | queue-main-workspace.ts:232 | `refused` :263, `finalized` :272 | M | yes | **NO if the claim leaks** (#1427 was one leak; the fix 9717c6e covers only canonical runs) |
| `handing off` / `handoff` | context-policy.ts:784 | the promise settles, or 360 s | M | yes | auto (bounded) |
| `finishing a commit` / `commit_finish` | commit-finish.ts:223 | done, or `holdMaxMs` 30 min (:226) | M | yes | auto |
| `paused` (operator) | `/todo pause` (or `onFailure=pause`, todo-queue.ts:1842, 1854; config is `continue`) | `/todo resume` | L | yes (alert exempt) | NO, by design |
| writer conflict (reported as `paused`) | `heldConflictTodo` todo-queue.ts:338-339 | `todo retry` of the failed conflict todo (:1949-1965) | L | as `paused` | **NO**, and **no todo_wait alert**, because `paused` is exempt (todo-wait.ts:71). **Not verified:** whether `attention.engine` raises it. |
| `engine reloading` / `engine_draining` / `draining` | lifecycle (reload.ts:25) | the process exits | M | yes | auto |
| `API cooldown` / `api_cooldown` / `cooldown` | ApiCooldown | it expires | M | yes | auto |
| `interactive reserve` / `interactive_reserve` | meter `heldByReserve` | the window reset | M (meter) | yes | auto |
| `busy` | todo-queue.ts:402, only without the W8 adapter; the daemon passes it, so this path is unused | — | L+M | yes | — |
| `retry` status (backoff 15 m, 1 h, 4 h, 12 h) | todo-queue.ts:1851 (boot), :1014-1048 (end: `classifyEnd` → `nextRetry`) | `promoteDue` :1324-1329 | L | not a wait reason | auto |
| `waiting` on a decision | todo-queue.ts:1366 | answer, or `releaseOrphans` (**boot only**, daemon.ts:255) | L | no | NO while the decision is open |
| batch synthesis waits for its children | todo-queue.ts:873-877 | the batch releases | L | no | auto, if the children end |
| no operator launcher | `pumpAll` todo-queue.ts:1376 | Telegram registers it | M | `no_reason` alert | auto |
| `queue_paused`, `writer_conflict` | main-slots.ts:76-77 | as above | L | yes | as above |
| `unsupported_state` (`mainTodoOrigin`='unknown') | main-slots.ts:83; ledger.ts:2987-2991 | never | L | yes ("never") | **NO** |
| `invalid_facts` | main-slots.ts:85-89 | a config fix | M | yes | NO without a config fix |
| `fifo_head` | main-slots.ts:90 (`isQueueHead` is always true, queue-main-workspace.ts:138) | — | — | yes | dead code |
| **`exclusive_run`** | main-slots.ts:91. The owners are: running todo rows, **orders with `finalization_required=1` and a NULL result**, workspace rows (ledger.ts:2976-2985), running registry sessions, and in-memory claims (queue-main-workspace.ts:73-104) | dispatch finalize (dispatch.ts:1379-1388), `finalized` :272, recovery :302-322 | **L+M** | yes | auto only when the order has an outcome or `dispatch_end`, the order is not "owned", (the 100-row page is a rotating cursor: a delay, not a missing exit). **NO** when (a) a run cut by a restart started more than 24 h before the boot (no `dispatch_end` is written; `endInterruptedOrders` catches it only after the *next* restart), or (b) an in-memory claim is never finalized. |
| `exclusive_drain`, `owned_retry_exclusive` | main-slots.ts:93, 99 | as `exclusive_run` | L+M | yes | as above |
| `canonical_session` | main-slots.ts:94, 109; queue-main-workspace.ts:136-139, 222 | the session becomes idle or closes | M | yes | auto, unless a registry entry stays `running` |
| `project_capacity`, `host_capacity` | main-slots.ts:100-110 | a run ends | L+M | yes | as the owners |
| W8 capability facts (`git_unavailable` … `port_range_unavailable`, `unsupported_provider`) | main-slots.ts:111-119; mapped to `main_workspace_unavailable` without W8 (queue-main-workspace.ts:236) | a probe or config change | M (probe cache) | yes | only when slots>1 or for an owned retry |
| `canonical_open_held`, `canonical_pool_active`, `stale_*`, `workspace_*` | queue-main-workspace.ts:111-130, 214-223 | the next pass | M | yes | auto |
| `worker_transition` | dispatch.ts:1131-1191 | a note (worker or engine) | L+M | yes | auto, **except** `legacy-context` (no size record, transitionWaitText says an operator may be needed) and `unsafe` (git unreadable) |
| `closing`, `plan_held`, `stale_running_no_control` | dispatch.ts:1451, 1462, 1525 | the run ends, the operator taps, or **not verified** | M | yes | plan_held: operator; stale_running: not verified |
| `budget`, `sandbox_missing`, `work_kind`, `guard_mismatch`, `customer_*`, `lane_*`, `replay_*`, `pr_*`, `not_found` | dispatch.ts (see grep) | config, install or cancel | L/M | yes | several are "never" by design |
| **`order_finalization`** | dispatch.ts:1550 | — | L | **NO guide** | not checked |
| **`main_workspace_binding`**, `main_workspace_runtime`, `_lifecycle`, `_mode`, `_identity` | dispatch.ts:878-890, 1356 | — | — | **NO guide** | not checked |

**Test blind spot (verified):** the source scan matches only double-quoted literals (`onRefused\?\.\("…"\)`, queue-liveness.test.ts:25). The single-quoted and variable reasons in the last two rows escape it. So do the side-lane waits (`session writer conflict`, `canStartSide`, customer placement); they are skipped without a wait record (todo-queue.ts:1258-1305).

## 4. What a wait shows today

- **The wait record** (`todo-wait:<id>` in meta): reason, text, since and at, written by `refusedWait` (todo-queue.ts:528-541) and `release` (:913-922). It is cleared when the todo starts or is cancelled (:543-550). Each change writes one `todo_wait` event and one `todo-wait ->` log line.
- **`waitAlerts`** (:1397-1421) runs after each pump. After `todoWaitAlertMs` (10 min) a non-exempt wait raises one high item: kind `todo_wait`, key `todo:<id>`. A queued head todo with no record raises `no_reason`. The card says: title `#<id> has waited <N> min and has not started`, then the detail lines: `<wait text>` / `Held by: <holder>` / `It ends when <guide.ends>.` / `What you can do: <guide.you>.`, with taps `todo_retry`, `todo_cancel` and `snooze` (queue-liveness.test.ts:87).
- **`waitHolder`** (:1426-1441), only for exclusive_run/drain, canonical_session/pool_active, project_capacity and busy. It reads **only** `ledger.mainAdmissionOwners()`. A holder is "live" if its registry entry is `running` or its todo is `running`. Otherwise it says "a leftover, waiting will not clear it".
- **Surfaces:** the `todo` tool (dispatch.ts:3944-3953: list, add, reorder, cancel, retry, pause, resume, verify); `/todo` (commands.ts:289-293), whose list shows `⏳ <wait text>` per queued todo (todo-queue.ts:1465-1466); and `todo retry` on a queued todo, which re-checks, quotes the last wait and resets the handoff-failure block (:1938-1946). The `sessions` and project view show the first wait text (project-view.ts:414). `/list` renders sessions; I found no wait text in `renderList` (commands.ts:1081-1180; `describeSession` not read). `/gated` shows only restart-gated commits (restart.ts:174).
- **Facts missing for the three stalls:**
  1. *Stale in-memory claim (#1427).* No surface lists `claims` (queue-main-workspace.ts:57 is private). `waitHolder` reads ledger owners only, so the card would show today "no run is recorded in this folder now; tap retry now" (derived from code; the R.4 card is newer than the 17 Nov stall), and retry re-hits the same claim. Missing: claim token, todo, order, placement, age, and whether its attempt is finalized.
  2. *Run cut by a restart.* Missing: the holder order's `finalization_required` and result, whether an end is recorded (outcome or `dispatch_end`), and whether the 24 h `dispatch_end` window covered it.
  3. *Run cut by /reload, then "exclusive drain".* Missing: **why recovery skipped the row**. `owned()` and `!endRecorded` skip silently (queue-main-workspace.ts:308), with no event or log. Also missing: the registry status of the restored entry under that order id, the boot time against `orderCreatedAt`, and the cursor position (100 rows per pass).

## 5. Heartbeat

- **Cadence:** one self-rearming tick. `heartbeatMs` = min(60 s, the shortest enabled interval loop), with a floor (heartbeat.ts:12, 36-41), aligned to the boundary (daemon.ts:1030-1034). `runHeartbeatTick` calls `faults.contain` per step (heartbeat.ts:59-69). `contain` does **not await** a promise (fault.ts:144-151), so async steps overlap and step order does not sequence async work.
- **Steps** (daemon.ts:1035-1127), each run every tick unless the step limits itself (per-step limits **not verified** except where the code says so): `idle` (close idle sessions) · `dispatcherInbox` · **`mainFinalization`** (`launchAdmission.recover`) · **`todo`** (`todo.pump` → release, `pumpSides`, `waitAlerts`) · `cardsPrune` (daily) · `toolNotices` · `updates` (24 h) · `watchdog` (`sweepStuck`) · `attention.engine` · `attention.scan` · `memory.targets` · `attention.digest` · `notes.prune` · `proposals.prune` · `notes.sweepQuestions` · `attention.restart` · `attention.skillify` · `learn.skills` · `learn.traceReview` · `learn.operatorModel` · `learn.ruleProbation` · `learn.skillGate` · `history` · `history.feedPrune` · `backup` · `disk.guard` · `incidents` · `efficiency.prune` (daily) · deploy `hosts` (every `heartbeat.everyMs`) and `deploys` (when built; deploy-boot.ts:445-452) · `changesets` (when on) · `scheduler` (`tickLoops`).
- **Where a new invariant check goes:** between `mainFinalization` and `todo` (daemon.ts:1041-1042). Write it as a **synchronous** ledger-and-registry check, so it runs after the recovery's synchronous part and before the pump. A clean alternative is to call it at the end of `todo.pump`, next to `waitAlerts` (todo-queue.ts:1392). The recovery pass is async for workspace rows, so a step placed after it cannot assume the recovery finished.

## 6. Golden set and replay

- **`harnessKey`** = `harnessSha[0..12] + "." + harnessCfg[0..12]` (golden.ts:63, 527-529). `harnessSha` is **the boot head SHA** (daemon.ts:1170). `harnessCfg` is the SHA-256 of the config sections `models, workers, planner, implementer, subagents, briefs, verify, contextPolicy, workerContext, sizes, workerToolOutput` (efficiency-boot.ts:187-194). So **every restart onto a new HEAD gives a new key**, even a docs-only commit; a commit that is not booted changes nothing. Since 12 Nov there were 8 boots on 8 heads (`engine_boots`).
- **`pickRotation`** (golden-loop.ts:63-75) counts graded runs **under the current key only**. It picks the `entriesPerNight` (2) entries with the fewest graded runs, then the oldest last run, then the id. **`goldenReport`** groups runs per key (golden-report.ts:89-121). `covered` means every entry has ≥1 graded run. `compareHarnesses` refuses a key that is not covered (:131-133). Ledger: golden-v1 has **11 entries**, and `replay_runs` has **0 rows**. **Projection (not verified by runs):** at 2 entries per night, one key needs ≥6 nights to cover 11 entries. With a restart every ~1 day, no key is ever covered, so compare, the rule probation (`goldenSince` filters to the live key, rule-probation.ts:27-38) and the skill gate cannot conclude.
- **`replay.candidates.<name>`** may patch only those 11 harness sections. A plain object merges deeply. An array or a scalar replaces. An unknown key fails closed (efficiency-boot.ts:211-222). `candidates` is `{}` today.
- **"Better":** the report and compare only show deltas: one-run rate, 3 of 3, tokens per verified order (golden-report.ts:136-140). The decisions are elsewhere. The rule probation calls it "worse" if the after-rate is lower than the before-rate. The skill gate calls it "won" only if the rate is the same or higher **and** it uses fewer tokens per verified order (skill-gate.ts:95-103).
- **Loops:** `GOLDEN_REPLAY` (cron from `replay.golden.cron` = `15 2 * * *`) and `HERMES_RACE` (cron `45 3 * * 0`; `replay.hermes.enabled:false`) are in loops.ts:461-489. Both have `enabledByDefault:false` and `observe:true`. `loop_state` has no row for either, so both are **off**. `/loop <name> on` sets the schedule (`setEnabled`, loops.ts:1262-1275). `/loop <name> live` clears observe (`setLoopObserve`, :1240-1258). In observe mode, the gate only reports its plan (golden-loop.ts:9-10). **`tools/create-loop.ts` cannot switch on a built-in:** `createLoop` refuses an existing name, `updateLoop` refuses a built-in, and both refuse `observe:false` (loops.ts:583-615).

## 7. Verification cost for the neo project

- **`.neo/checks.json`:** setup `bun install --frozen-lockfile`; checks `bunx tsc --noEmit` and `bun test --timeout 30000 --only-failures`; reproduce `bun test --timeout 30000 {files}`; dependsOn `tsconfig.json`, `bunfig.toml` and `tests/preload.ts`. `--only-failures` only *hides passing output* (`bun test --help` on this host).
- **How the checks run:** in a detached worktree at the run's HEAD, with the frozen policy files written over it (verify.ts:4-7). Verify config: `maxConcurrent:1` (one verification per host at a time) **plus** one slot per repository, FIFO (verify.ts:177-190); `checkTimeoutMs:0` and `totalTimeoutMs:0` (no limit). The slot is taken only in verify.ts:338 (one hub, verify-hub.ts:444). Golden grading runs the project checks directly (golden-grade.ts:128-133) and the SDK updater runs tsc and tests in its own worktree (update-sdk.ts:68-101), so **two full suites can run at once** on the host; mode `off` globally and `observe` for neo.
- **Wall time (ledger `verifications`, neo, 12 rows):** p50 990 s, max 1480 s. One sample: install 16 s, typecheck 55 s, **test 1 151 s**. Results: 8 `fail`, 3 `blocked`, 1 `unavailable`, **0 pass**. Recent reasons are "test failed (exit 1)" and "review: 3 deficiencies". I did not check the cause.
- **Cache:** an in-memory Map, max 200, keyed on **orderId** + folder + head + policy + env + required + input (verify.ts:300-303, 379-380). There is no cross-order or cross-restart reuse.
- **Flaky tests:** no retry or quarantine for checks. `checkRetries:2` is the number of **worker fix follow-ups** (verify-finish.ts:147, 178). `staleRetries` re-verifies a moved head (:165). `rerun` is the data-kind producer. "Flaky" is detected only by the reproduce and golden classifiers (reproduce.ts:243, 253; golden.ts:313, 329).

## 8. P0 pace

- **`paceAllowsBackground`** (pace.ts:118-140) says **no** when the meter holds; when any window in `usage.pace.windows` (= `["seven_day"]`) has no share sample newer than `maxSampleAgeMs` (3 h); or when share > elapsed + `spend.paceSlack` (0.05). It is wired at efficiency-boot.ts:102. Samples are the `rate_limit_sample` events of the last 8 days plus in-memory limits (pace.ts:94-111). They are written from SDK rate-limit info in running sessions, throttled to 15 min (spend-book.ts:22; session-runner.ts:499-512). The status line reader is off (`usage.statusLine.path` is ""). The plan-window read (`via:"usage"`) also runs only after a Claude run result (session-runner.ts:1005-1020). **Effect:** after 3 h with no worker running, pace is "unknown or stale", so a 02:15 golden fire is held (derived from code). Also, `paceOf` keeps only samples whose `resetsAt` is in the future (pace.ts:64), so after the 23:00 UTC reset every old sample drops out until a new run reports.
- **Ledger since 2026-11-19 20:01 UTC:** **7 rows, all `seven_day`, all with a real `utilization`**, rising from 0.77 to 0.84; resetsAt 1795129200 (23:00 UTC 19 Nov). Examples: `20:02:13Z {"type":"seven_day","utilization":0.77,"resetsAt":1795129200,"status":"allowed_warning"}`; `22:42:34Z {…"utilization":0.84,…}`. Before 16:00 on 19 Nov, 218 of 300 rows had no utilization. There are no `five_hour` rows.

## 9. W8 (launch-admission.ts, as of 2129c6a)

- **At b8e3ada** (the brief's baseline): `gitAvailable`, `sealedProfileAvailable`, `localExecutorAvailable`, `checkImageLocal`, `dockerAvailable` and `frozenChecksAvailable` were literal `false`. **At 2129c6a:** these six are `NO_LAUNCH_FACTS` (launch-probes.ts:26-29) unless some project has `parallelSlots`>1. Then they are cached, fail-closed probes. `sealedProfile` is still the literal `()=>false` (daemon.ts:201-204). `parallelSlots` is `{}`, so nothing is probed or attached (launch-admission.ts:28-37).
- **Still missing before parallel worktrees can run** (ADR-0120 amendment 4, 424824e):
  1. The sealed runtime producer (`makeMainWorkspaceRuntime` and its services). Without it, dispatch refuses with `main_workspace_runtime`.
  2. An import-approval producer.
  3. A commit security-clearance producer.
  4. Host settings (`localDockerHost`, `ownedRoot`, `gitBinary`, `gitHome`, `dockerBinary`, `dockerConfigDir`) and a local check image per project (`checkImages` is `{}`).
  5. A socket trust setting (a `root:docker 0660` socket fails).
  6. An attention item for a quarantined workspace.
  7. Container integration proof (W8 Task 12).
  8. For the self-healing plan: guides and tests for the `main_workspace_*` and `order_finalization` refusals (§3).

## Not verified
- systemd `KillMode=mixed` semantics (only the unit file and a code comment were read).
- Loop double-fire with two daemons.
- Who clears `stale_running_no_control`.
- Whether `attention.engine` raises a writer-conflict hold.
- The internal cadence of each heartbeat step.
- Persistence of held messages (`holdMessage`).
- Whether the running build contains 2129c6a.
