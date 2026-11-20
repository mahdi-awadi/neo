# Wave 1 — A self-healing engine: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task. Each task has a checkbox (`- [ ]`).

**Goal:** a queued todo starts, or Neo repairs the cause, or you get one card with the true cause and one action.
The five real stalls of 17 to 20 Nov replay as tests and end without you.

**Architecture:** first make every hold visible (typed wait reasons, a view of the in-memory claims, a record for
each skipped recovery). Then a pure `diagnose` function reads one snapshot of the queue and returns findings. A
heartbeat step shows them (observe) or repairs them (repair). The explanation of a wait extends the one read
model that exists, `waitingWork()` (ADR-0054). A simulation suite drives the real queue, admission and boot
recovery through crashes and reloads. A pinned build folder and a single-instance lock protect the boot.

**Tech stack:** Bun 1.3.11, TypeScript, `bun:sqlite`. One new development dependency: `fast-check` 4.10.3 (MIT).
It ran under `bun test` on this host in a probe (R2 §1).

**Spec:** [`2026-11-19-neo-super-agent-v3.md`](2026-11-19-neo-super-agent-v3.md), sections 3.3, 4 (rules 3 and 6)
and 7 (D17, D18, D19). Evidence: [`d1-engine-internals.md`](../../research/2026-11-19-v3/d1-engine-internals.md)
and [`r2-reliability-tech.md`](../../research/2026-11-19-v3/r2-reliability-tech.md). Line numbers are from commit
`2129c6a`. A fresh reviewer checked this plan against the code on 19 Nov; its corrections are in the text.

## Global constraints

- Write the failing test first. `bunx tsc --noEmit` is clean. Run only the test files of the task plus
  `tests/queue-liveness.test.ts` and `tests/history-firewall.test.ts`: `bun --no-env-file test --timeout 30000 <files>`.
- A repair is deterministic code. No model call decides a repair.
- A repair never starts a second run in a folder that has a live run. When the facts are not certain, the doctor
  shows a finding and repairs nothing.
- Everything here except the company rule of T5 is engine behaviour, not worker behaviour (class E0). That rule
  sits behind the knob `briefs.whyRule` with `Replay-Exempt: behind-knob briefs.whyRule`.
- One wait gives one card. A new finding replaces the old stuck alert for the same todo; it never adds a second card.
- The default of each new knob is today's behaviour. Each knob gets a row in `docs/CONFIG.md`.
- The ledger migration of this wave is v37 (`check_results`, T11). Wave 0 has v36 and v38.
- User-facing text has Arabic and English. Numbers stay left-to-right.
- No push, merge, CI or deploy. No restart inside a task. The unit file changes of T1 and T9 are your steps.

## Review focus

1. The doctor repairs a hold that a live run still owns. Expected: never; a finding must stand on two passes that
   are 60 seconds apart, and a live registry session blocks every repair for its folder. Tests in T4 and T6.
2. A repair repeats for ever on one todo. Expected: one repair for each finding and todo, then one card. Test in T6.
3. A todo that crashes the daemon restarts it for ever. Expected: only a graceful stop gives the zero wait; an
   unclean stop keeps the retry ladder and the attempt count. Test in T8.
4. A promoted build fails at boot. Expected: the previous build runs again within 3 minutes. Test in T9.
5. A test that fails only under load makes a verdict "failed". Expected: "pass" with a flaky record. Test in T11.

## Known risks

- **Disk.** The root disk is 89% full. A build folder with its `node_modules` is about 1.3 GB. T9 keeps 3 builds.
- **The ledger copy.** A plain file copy of a live WAL database is not consistent. T9's preflight uses `VACUUM INTO`.
- **The neo checks may load `.env`.** `.neo/checks.json` runs `bun test` without `--no-env-file`. That is a likely
  cause of the 0 of 12 passes, beside load. T11 finds the real cause first.

---

### T1 — One daemon at a time (quick) · reload: yes

- [ ] **Goal:** a second daemon process stops before any boot recovery runs.
- **Facts:** no lock exists. Boot recovery starts at `daemon.ts:191`. A second boot re-queues the first daemon's
  running todos, writes `dispatch_end` for its runs and sweeps its worktrees (D1 §1).
- **Owns:** new `src/engine/instance-lock.ts`, `src/daemon.ts` (before `openLedger`, `:175`), `tests/instance-lock.test.ts`.
- **Interface:** `acquireInstanceLock(dir: string): { release(): void } | { heldBy: { pid: number; since: number } }`.
  The lock is a SQLite file `data/instance.lock.db` that the process holds with `BEGIN EXCLUSIVE` for its whole
  life. The operating system frees it when the process dies. The holder's pid and start time are in `data/instance.pid`.
- **Behaviour:** when the lock is held, the new process prints one line with the holder's pid and exits with code
  75. It changes nothing. The unit gets `RestartPreventExitStatus=75` (your step), so systemd does not start it
  again every 2 seconds.
- **Tests first:** `a second process gets heldBy and the first keeps the lock`;
  `the lock is free after the holder gets SIGKILL`; `release frees the lock`; `the exit code is 75`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/instance-lock.test.ts tests/daemon-launch-admission.test.ts`

### T2 — Every refusal reason has a guide, by type (standard) · reload: yes

- [ ] **Goal:** the compiler refuses a wait reason without a guide. The six missing guides exist. A held writer
  conflict raises an alert.
- **Facts:** `WAIT_REASONS` is typed `Readonly<Record<string, WaitGuide>>` (`todo-wait.ts:83`), so its key type is
  `string`, and `waitGuide` falls back for an unknown reason (`:156`). The scan of `tests/queue-liveness.test.ts:22-27`
  reads only double-quoted text. `order_finalization` (`dispatch.ts:1550`) and five `main_workspace_*` reasons
  (`dispatch.ts:878-887`, `:1356`) have no guide and no test. The reason `writer_conflict` exists with a guide
  (`main-slots.ts:7`, `:77`, `todo-wait.ts:122`), but a held conflict reports as `paused`: the release check at
  `todo-queue.ts:870` returns `paused` for it, and `decideMainPlacement` tests `paused` before `conflict`
  (`main-slots.ts:76-77`). `paused` is exempt from alerts (`todo-wait.ts:71`). `releaseOrphans` runs at boot only
  (`daemon.ts:255`). Side-lane waits write no wait record (`todo-queue.ts:1258-1305`).
- **Owns:** `src/engine/todo-wait.ts`, `src/engine/dispatch.ts`, `src/engine/todo-queue.ts`, `src/engine/main-slots.ts`,
  `src/engine/queue-main-workspace.ts`, `src/daemon.ts` (one heartbeat step), `tests/queue-liveness.test.ts`.
- **Adds:**
  - `export const WAIT_REASONS = { … } as const satisfies Record<string, WaitGuide>` and
    `export type WaitReason = keyof typeof WAIT_REASONS`. `MainPlacementReason` (`main-slots.ts:7`) is a subset.
    `onRefused` (`dispatch.ts:643`) and `refusedWait` (`todo-queue.ts:528`) take a `WaitReason`.
  - Guides for `order_finalization`, `main_workspace_binding`, `main_workspace_runtime`, `main_workspace_lifecycle`,
    `main_workspace_mode` and `main_workspace_identity`.
  - The conflict branch of `todo-queue.ts:870` reports `writer_conflict`. `decideMainPlacement` tests `conflict`
    before `paused`.
  - A heartbeat step `todo.orphans` that calls `releaseOrphans`. A wait record for a side-lane wait.
  - An optional `maxMs` in `WaitGuide`. It replaces `todoWaitAlertMs` for that one reason (one limit, one card).
- **Tests first:** `a held writer conflict reports writer_conflict and raises one alert after the limit`;
  `an orphaned decision wait ends on the heartbeat, not only at boot`; `each new guide has one alert case`;
  `the scan also reads single-quoted and template reasons` (the scan stays as a second net).
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/queue-liveness.test.ts tests/todo-queue.test.ts tests/todo-wait*.test.ts tests/main-slots.test.ts tests/dispatch-main-workspace.test.ts`

### T3 — Claims and skipped recoveries become visible (standard) · reload: yes

- [ ] **Goal:** every screen that explains a wait can name an in-memory claim and the reason a recovery skipped a row.
- **Facts:** the claims map is private (`queue-main-workspace.ts:57`). `waitHolder` reads only
  `ledger.mainAdmissionOwners()` (`todo-queue.ts:1426-1441`), so a leaked claim shows as "no run is recorded; tap
  retry". The recovery pass skips a row with no event and no log (`queue-main-workspace.ts:308`).
- **Owns:** `src/engine/queue-main-workspace.ts`, `src/engine/todo-queue.ts` (`waitHolder`), `tests/queue-main-workspace.test.ts`,
  `tests/queue-liveness.test.ts`.
- **Interfaces:**
  - `admission.snapshot(): ClaimView[]`, with `ClaimView = { token: string; kind: "todo" | "canonical-open" | "host";
    todoId?: number; orderId?: string; folder: string; since: number; bound: boolean }`. A claim records its start time.
  - Event `finalization_skipped` with `{ orderId, todoId, reason }`, written once for each change of reason. Reasons:
    `no_end_recorded`, `owned_running`, `owned_this_boot`, `ownership_unavailable`, `workspace_busy`.
  - `waitHolder` adds: the claims of the folder with their age, the finalization state of the owner order, and the
    last skip reason.
- **Tests first:** `a leaked claim is in waitHolder with its age`; `a skip is recorded once for each reason`;
  `the card of a todo behind a leaked claim names the claim, not "no run is recorded"`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/queue-main-workspace.test.ts tests/queue-liveness.test.ts tests/daemon-launch-admission.test.ts`

### T4 — The queue doctor, observe mode (standard) · reload: yes

- [ ] **Goal:** one pure function finds every hold that cannot end by itself. A heartbeat step shows each finding.
- **Owns:** new `src/engine/queue-doctor.ts`, `src/engine/waiting-work.ts` (an item carries its findings),
  `src/daemon.ts` (step `queue.doctor` between `mainFinalization` and `todo`, `:1041-1042`, synchronous),
  `src/config.ts` (knob), the attention kinds and both console locales, `tests/queue-doctor.test.ts`.
- **Interfaces:**
  - `diagnose(s: QueueSnapshot, now: number): Finding[]` (pure).
  - `QueueSnapshot = { bootAt; todos; owners; claims; sessions; finalizations; waits; handoffs; decisions }`. It is
    built from the ledger, the registry and `admission.snapshot()` (T3).
  - `Finding = { id: FindingId; todoId?: number; orderId?: string; folder: string; facts: Record<string, string | number>;
    cause: string; action: string; repair?: Repair }`.
  - Knob `doctor.mode`: `"off"` (default), `"observe"`, `"repair"`. Knobs `doctor.claimMaxMs` (600000),
    `doctor.runningGraceMs` (300000) and `doctor.leadIdleMs` (1800000).
  - For `lead_idle_helper_active`, each session of the snapshot carries `lastLeadCallAt` and `lastHelperCallAt`.
    The source is the helper watch of wave 2 task E1. Until E1 is live, the source is the change time of the
    transcript files of the session and of its helpers.
- **Findings:**

| Id | Condition |
|---|---|
| `self_block` | a queued todo's folder is owned by an order whose `finalization_todo_id` is that todo |
| `dead_owner` | an owner order was created before `bootAt` and no registry session runs under it |
| `leaked_claim` | a claim is older than `claimMaxMs`, and its todo is not queued, releasing or running, or its attempt is finalized |
| `running_without_session` | a todo is `running` for longer than `runningGraceMs` with no running session and no held wait (limit reset or API wait) |
| `handoff_without_progress` | a handoff wait is older than the handoff hold (360 s) and no handoff is in flight |
| `wait_over_limit` | a wait is older than its limit (`maxMs` of its guide, else `todoWaitAlertMs`) |
| `head_without_record` | a queued head has no wait record for 10 minutes and nothing runs in its project |
| `orphan_decision_wait` | a todo waits on a decision that is closed |
| `lead_idle_helper_active` | a todo is `running`, its lead made no call for longer than `leadIdleMs`, and one of its helpers made a call in the last 5 minutes (found on 20 Nov: #1437 stood 19.6 hours like this, cost anatomy §6) |

- **Observe:** a new finding writes one event `queue_finding`. With `doctor.mode` not `off`, the finding replaces
  the existing stuck alert of that todo (`todo-queue.ts:1394-1421`): one attention item for each todo, with the
  facts, the cause and the action. It closes when the finding is gone. `dead_owner` is sound only with the lock of T1.
- **Tests first:** one test for each finding with the smallest snapshot that shows it. Then the guards:
  `a running todo with a live session gives no finding`; `a claim that prepares for 30 s gives no finding`;
  `a handoff in flight for 100 s gives no finding`; `mode off does nothing`; `a todo never has two cards for one wait`;
  `a lead that waits 10 minutes for a helper gives no finding`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/queue-doctor.test.ts tests/queue-liveness.test.ts tests/catalog-sync.test.ts`
- **Depends:** T1, T2, T3.

### T5 — `todo why`: the true cause, as a tool (standard) · reload: yes

- [ ] **Goal:** you and the company session read the cause of a wait from facts. The company session never guesses.
- **Facts:** on 19 Nov the company session reported "a leftover entry in memory" and advised a restart. The true
  holder was the todo's own earlier order in the ledger, and a restart did not end it. The `todo` tool has no
  action that explains a wait (`dispatch.ts:3944-3953`). One read model for waiting work exists: `waitingWork()`
  (`src/engine/waiting-work.ts`, ADR-0054); `waitHolder` and `waitGuide` already explain part of a wait.
- **Owns:** `src/engine/waiting-work.ts` (the item gains claims, finalizations and findings), new
  `src/engine/todo-why.ts` (the renderer), `src/engine/dispatch.ts` (tool action `why`, and the company line in the
  lead-line block), `src/engine/commands.ts` (`/todo why <id>`, `:289-293`), `src/engine/attention-actions.ts` (a "Why"
  tap on the stuck-todo card), both console locales, `tests/todo-why.test.ts`, `tests/waiting-work.test.ts`.
- **Interface:** `renderWhy(item: WaitingItem, locale): string`. The queue view, the console and the tool all
  render the same item. No second explanation model exists.
- **Adds:** knob `briefs.whyRule` (default false). When it is true, the company session gets this rule: "Before you
  say why a todo waits, call `todo why`. Say only what it returns. Advise a restart only when it says that a restart
  ends the wait." Commit trailer: `Replay-Exempt: behind-knob briefs.whyRule`.
- **Tests first:** `a todo behind a normal running todo says so and offers no repair`;
  `a todo behind a leaked claim names the claim and its age`; `a todo behind its own unfinished order names that order`;
  `the rule text is absent when the knob is off`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/todo-why.test.ts tests/waiting-work.test.ts tests/commands.test.ts tests/brief-ceilings.test.ts tests/catalog-sync.test.ts`
- **Depends:** T3, T4.

### T6 — Repair mode, proven on the real stalls (standard) · D17 · reload: yes

- [ ] **Goal:** the five real stalls replay from fixtures. Observe mode names the true cause. Repair mode starts the todo.
- **Owns:** `src/engine/queue-doctor.ts` (repairs), `src/engine/queue-main-workspace.ts` (`releaseClaim`), new
  `tools/doctor/fixture.ts`, new `tests/fixtures/stalls/*.json`, new `tests/queue-doctor-stalls.test.ts`,
  `src/engine/daily-brief.ts` (one line).
- **Fixtures** (the smallest set of ledger rows, exported read-only with `tools/doctor/fixture.ts <todoId> --at <time>`):
  `1427-stale-claim` (17 Nov), `1435-handoff-note` (19 Nov 07:43), `1437-restart-cut` (19 Nov 09:30),
  `1437-reload-drain` (19 Nov 16:38), `1437-helper-wait` (20 Nov 15:49). The tool also turns a future stall into a
  fixture with one command.
- **Repairs:**

| Finding | Repair |
|---|---|
| `self_block`, `dead_owner` | finalize the order as `unavailable` through `finalizeTodoAttempt`, the path that recovery uses |
| `leaked_claim` | `admission.releaseClaim(token, "doctor")` |
| `running_without_session` | the one-todo form of `todo.recover`: the todo goes to `retry` |
| `handoff_without_progress` | the engine-written handoff note of T7 |
| `orphan_decision_wait` | `releaseOrphans` |
| `lead_idle_helper_active` | one message to the lead through `project_message`: the helper's type, calls, compactions and written files. The lead decides to wait or to stop its helper. The doctor never stops a helper. |

- **Guards:** a repair runs only when the same finding stood on two passes at least 60 seconds apart. At most
  `doctor.maxRepairsPerHour` (default 6). After one repair of a finding on a todo, the same finding on that todo
  gives one card "the repair did not hold" and no second repair. Each repair writes one event `queue_repair`.
- **Tests first:** for each fixture: `observe names the true holder`, `todo why renders that holder` and
  `repair makes claim() admit the todo within two passes`. Then: `the same finding after a repair gives one card
  and no repair`; `the hourly limit holds`; `a live session in the folder blocks every repair`. For
  `1437-helper-wait`: `observe names the helper and its counts` and `repair sends one message to the lead and no second one`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/queue-doctor*.test.ts tests/queue-main-workspace.test.ts tests/todo-queue.test.ts`
- **Depends:** T4, T5. `handoff_without_progress` needs T7.

### T7 — Every handoff path has an exit (standard) · E0, no knob · reload: yes

- [ ] **Goal:** no handoff path can block a queue after the failure limit.
- **Facts:** your decision D9 of 19 Nov is in the ADR-0021 amendment: a handoff never waits for a person; Neo
  writes the note after the failure limit. Today only the worker-transition path does it: `engineWrittenHandoff`
  (`context-policy.ts:1155-1161`) is called at `dispatch.ts:1176-1184` only. The other four `runHandoff` call sites
  have no such exit: `pipeline.ts:358`, `pipeline.ts:1443`, `dispatch.ts:1646`, `dispatch.ts:2928`. The
  transitions `legacy-context` and `unsafe` have no automatic exit (D1 §2, §3).
- **Owns:** `src/engine/context-policy.ts`, `src/engine/pipeline.ts`, `src/engine/dispatch.ts`, `docs/adr/0021-*.md`
  (one line: the amendment now covers all five paths), `tests/context-policy*.test.ts`, `tests/queue-liveness.test.ts`.
- **Change:** after the failure limit on any path, the engine writes the note with `engineWrittenHandoff` and
  completes the handoff. `legacy-context` uses the same exit. `unsafe` (git cannot be read) stays one card, because
  that is the true cause. This finishes an order that is already decided, so it has no knob. The commit carries
  `Replay-Exempt: not-worker-behaviour: finishes the ADR-0021 amendment of 19 Nov on the four remaining handoff paths`.
- **Tests first:** for each of the four call sites: `two failed note turns, then the engine note, then the queue moves`;
  `a complete saved note is kept as it is`; `legacy-context ends with the engine note`; `unsafe gives one card`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/context-policy*.test.ts tests/handoff*.test.ts tests/queue-liveness.test.ts tests/pipeline.test.ts`

### T8 — A reload resumes at once (standard) · D19 · reload: yes

- [ ] **Goal:** a run that a graceful reload or restart cut starts again in the first queue pass after boot.
- **Facts:** a cut todo goes to `retry` with a 15-minute wait: `TODO_RETRY_BACKOFF_MS_DEFAULT` (`config.ts:78`),
  applied by `recover` (`todo-queue.ts:1850`). The queue sets `awaiting` and `earlyAnswers` are memory only
  (`todo-queue.ts:289`, `:307`), so an answer that arrives during a handoff is lost at a restart. The boot reason
  is recorded (`boot-reason.ts`): `/reload`, `SIGTERM`, or an unclean stop. The SDK cannot attach to a worker that
  is already running (R2 §4), so workers cannot survive a restart.
- **Owns:** `src/engine/todo-queue.ts` (`recover`), `src/engine/reload.ts`, `src/engine/commands.ts` (`/reload idle`,
  `/reload now`), `src/config.ts`, `tests/todo-retry.test.ts`, `tests/reload.test.ts`.
- **Adds:** knob `todoRetryEngineCutMs` (default 900000 = today; D19 sets 0). With 0, a todo that a **graceful**
  stop cut (`/reload` or `SIGTERM`) gets no wait and keeps its attempt count. After an unclean stop the retry
  ladder and the attempt count stay as today, so a todo that crashes the daemon cannot restart it for ever. A todo
  that two graceful stops in a row cut with no new commit counts one attempt. `/reload idle`: the engine restarts
  at the first moment with no running session; after `reload.idleMaxWaitMs` (default 6 hours) it asks with one
  card. `/reload now` is today's behaviour. Early answers are stored in ledger meta and read at boot.
- **Tests first:** `a todo cut by /reload starts in the first pump after boot`; `its attempt count does not change`;
  `after an unclean stop the 15-minute wait and the attempt count stay`; `/reload idle restarts only when no session runs`;
  `an early answer survives a restart`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/todo-retry.test.ts tests/reload.test.ts tests/todo-queue.test.ts tests/commands.test.ts`

### T9 — A pinned build (standard) · D18 · reload: yes, and one unit change by you

- [ ] **Goal:** the engine runs a promoted build folder. A build that fails at boot rolls back by itself.
- **Facts:** the unit runs `bun run /home/neo/src/daemon.ts` with `Restart=always`. A crash during a merge boots a
  half-merged tree. `update-engine.ts` updates the SDK pin, plugins and MCP servers only (D1 §1). The boot head and
  the SDK version are read from `process.cwd()` (`daemon.ts:287`, `:297-302`), and `bootFacts` is in
  `src/engine/producers/restart.ts:188`. The unit's start limit is 90 seconds (the systemd default).
- **Owns:** new `tools/build.ts`, new `src/preflight.ts`, `src/daemon.ts` (`:287-305`: the boot head from
  `$NEO_BUILD_DIR/BUILD`, the SDK version from the build's `node_modules`), `src/engine/producers/restart.ts`
  (`bootFacts` compares `BUILD` with `dev`), `.gitignore` (`builds/`, `current`), `docs/` (one page),
  `tests/build-promote.test.ts`, `tests/producer-restart.test.ts`.
- **Design:**
  - `tools/build.ts promote <sha>`: 1) refuse when the check runner (T11) has no green record for `<sha>`, unless you
    pass `--force`. 2) `git archive <sha>` into `/home/neo/builds/<sha12>/` (no git worktree, so the attention scan
    stays quiet). 3) Write the file `BUILD` with the full sha. 4) `bun install --frozen-lockfile` there. 5) Run
    `src/preflight.ts`: load the config, import the engine modules, copy the ledger with `VACUUM INTO` and run the
    migrations on the copy, then delete the copy. 6) Switch: make the link `current.new`, then
    `mv -T current.new current`. 7) Keep the last 3 builds.
  - `tools/build.ts rollback`: point `current` at the previous build.
  - `tools/build.ts health --timeout 120`: wait for the boot row of this start. On a timeout: roll back and exit 1.
  - The unit drop-in (yours): `Environment=NEO_BUILD_DIR=/home/neo/current`,
    `ExecStart=… bun run /home/neo/current/src/daemon.ts`,
    `ExecStartPost=… bun /home/neo/current/tools/build.ts health --timeout 120`, `TimeoutStartSec=180` and
    `RestartPreventExitStatus=75` (T1). `WorkingDirectory=/home/neo` stays, so `data/`, `config.json` and `.env` are shared.
  - Without `NEO_BUILD_DIR` the daemon reads the working tree, as today.
- **Tests first** (a temporary repo): `promote makes the folder and BUILD holds the sha`;
  `the link always resolves during a switch`; `a failed preflight leaves current as it was`;
  `rollback restores the previous build`; `pruning never removes the target of current`;
  `with NEO_BUILD_DIR the boot head is read from BUILD`; `without it, from the working tree`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/build-promote.test.ts tests/producer-restart.test.ts`
- **Depends:** T11 for the green record. T11 lands first in week 2.

### T10 — The simulation suite (standard) · reload: no

- [ ] **Goal:** the real queue, admission and boot recovery run through random crashes and reloads in tests. A
  stall of the kind seen on 17 to 19 Nov fails a test before it reaches you.
- **Owns:** `package.json` and `bun.lock` (development dependency `fast-check` 4.10.3), new `tests/sim/queue-model.ts`,
  new `tests/sim/queue-sim.test.ts`, new `tests/sim/regressions/`, new `tools/sim/sweep.ts`, `docs/loops/sim-sweep.json`
  (a script loop, zero tokens, off by default), small seams in `src/engine/todo-queue.ts`, `queue-main-workspace.ts`,
  `context-policy.ts` and `reload.ts` where they read `Date.now()` or make an id directly.
- **Model commands:** `AddTodo`, `Pump`, `RunEnds` (ok, failed, handoff), `Crash` (drop the registry, the claims and
  the queue object; build them again with the real boot sequence: `bootLaunchAdmission`, `createTodoQueue`,
  `todo.recover`, `launchAdmission.recover` (= `admission.recoverFinalizations`), `launchAdmission.recoverWorkspaces`,
  `todo.releaseOrphans`), `ReloadDrain` (end each running run with `reload`, then `Crash`), `HandoffNoteFails`,
  `ApprovalTimeout`, `Pause`, `Resume`, `AdvanceClock`, `DoctorPass`.
- **Properties:**
  - Safety 1: one folder never has two canonical main runs.
  - Safety 2: a finalized order never owns a slot.
  - Liveness 1: after quiescence (no run in flight, the clock past every limit, the doctor in repair mode) each
    queued todo is started or has exactly one open finding with an action.
  - Liveness 2: with the doctor off, each stall is one of the finding ids of T4. A stall with no finding id fails.
- **Runs:** 200 seeds in the normal suite, inside 20 seconds. `bun tools/sim/sweep.ts --seeds 5000` in the nightly
  loop. A failing seed is saved under `tests/sim/regressions/` and the suite replays it from then on.
- **Tests first:** `Crash builds the queue again through the real boot functions`;
  `a planted defect (a claim that nothing finalizes) is found inside 200 seeds`; then the four properties.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 60000 tests/sim/ tests/queue-liveness.test.ts tests/queue-main-workspace.test.ts`
- **Depends:** T4, T6.

### T11 — A check runner that tells the truth (standard) · reload: yes

- [ ] **Goal:** a verification of the neo project is fast, runs alone on the host, and does not fail for a test
  that fails only under load.
- **Facts:** a neo verification takes 990 s at the median. Its test step took 1,151 s in one sample. 0 of 12 passed.
  The cache is in memory and keyed on the order (`verify.ts:300-303`). No time limit is set. Golden grading
  (`golden-grade.ts:128-133`) and the SDK updater (`update-sdk.ts:68-101`) do not take the verify slot
  (`verify.ts:177-190`), so two full suites can run at once. A failed check is never run again (D1 §7). Full runs
  took 963 s to 2,857 s with 3 to 55 failures, by host load (D2 §10). The neo policy runs `bun test` without
  `--no-env-file`, so the suite can load `.env`.
- **Step 1, the cause:** read the stored output of 3 failed neo verifications. Name the tests that failed and why.
  If `.env` loading is a cause, the policy changes to `bun --no-env-file test …` and you accept the new policy.
- **Owns:** `src/engine/verify.ts`, `src/engine/golden-grade.ts`, `src/engine/update-sdk.ts`, `src/engine/ledger.ts`
  and `ledger-migrations.ts` (v37: table `check_results`), new `tools/checks/flaky.ts`, `tests/verify*.test.ts`.
- **Adds:**
  - One host slot for each runner of a full suite: verification, golden grading and the SDK updater.
  - A result cache in the ledger, keyed on the tree hash of HEAD, the policy hash and the environment hash. It
    stores a pass only.
  - Knob `verify.checkTimeoutMs` default 2700000. A check over the limit gives `unavailable`, never `fail`.
  - A failed test check runs the policy's `reproduce` command once for the failed files. A pass there gives the
    verdict `pass` with `flaky: [files]`. Two failures give `fail`. One attention item for each flaky file in a week.
  - `tools/checks/flaky.ts report` lists files by their flaky count.
- **Tests first:** `two verifications of one tree run the suite once`; `fail then pass alone gives pass with a flaky record`;
  `fail twice gives fail`; `over the time limit gives unavailable`; `golden grading waits for the slot`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/verify*.test.ts tests/golden-grade*.test.ts tests/ledger-migrations.test.ts`

### T12 — SQLite hygiene and the engine health line (quick, two parts) · reload: yes

- [ ] **Part a, week 1: immediate lifecycle writes.** Two processes on the ledger do not fail a lifecycle write.
- [ ] **Part b, weeks 3 to 4: the engine health line** in the brief.
- **Facts:** `db.transaction()` is deferred. About 104 call sites use it and one uses `.immediate()`. A deferred
  read-then-write can fail with a snapshot error when a tool writes at the same time (R2 §6). Tools such as
  `tools/replay.ts` open the ledger while the daemon runs. The ledger is about 560 MB.
- **Owns:** `src/engine/ledger.ts` (the lifecycle writes of todos, orders and finalization use `.immediate()`),
  `src/engine/sqlite.ts`, `src/daemon.ts` (a daily step `ledger.checkpoint`), `src/engine/daily-brief.ts`,
  `tests/ledger-concurrency.test.ts`, `tests/daily-brief.test.ts`.
- **Adds:** a daily `wal_checkpoint(TRUNCATE)`. One attention item when the WAL file is larger than
  `ledger.walAlertBytes` (default 536870912). A brief line "engine health": findings found and repaired, reloads and
  the minutes to resume, simulation seeds and failures, flaky files.
- **Tests first:** `a read-then-write lifecycle transaction with a second writer does not throw`;
  `the health line shows only when it has a number`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/ledger-concurrency.test.ts tests/daily-brief.test.ts tests/ledger*.test.ts`
