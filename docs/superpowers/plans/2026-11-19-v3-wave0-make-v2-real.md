# Wave 0 — Make plan v2 measurable and live: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task. Each task has a checkbox (`- [ ]`).

**Goal:** the golden set gives a result that can conclude, the race against plain Claude Code runs by itself, and a
bundle of knobs can run on real orders with guard rails, at no extra token cost.

**Architecture:** four small changes make golden runs comparable and affordable (an idle usage read for the pace
guard, a harness lineage, one registry of behaviour knobs, a fast tier). A new `rollout` module then gives a share
of real own-work orders a candidate config. It uses the patch format of a replay candidate, and it picks the arm
inside `dispatchToProject`, where the order id exists. A zero-token conductor loop moves bundles from smoke to
canary to one card.

**Tech stack:** Bun 1.3.11, TypeScript, `bun:sqlite` (ledger v35 at writing), the existing replay and golden
modules (ADR-0114, ADR-0116, ADR-0123). No new dependency.

**Spec:** [`2026-11-19-neo-super-agent-v3.md`](2026-11-19-neo-super-agent-v3.md), sections 3.1, 4 and 7 (D13, D14).
Evidence: [`docs/research/2026-11-19-v3/`](../../research/2026-11-19-v3/) (`d1-engine-internals.md` §6 and §8,
`d2-surfaces-inventory.md` §7, `r4-selfimprove-eval.md` §1 and §2). Line numbers are from commit `2129c6a`.
A fresh reviewer checked this plan against the code on 19 Nov; its corrections are in the text.

## Global constraints

- Write the failing test first. `bunx tsc --noEmit` is clean. Run only the test files of the task plus
  `tests/history-firewall.test.ts`: `bun --no-env-file test --timeout 30000 <files>`.
- Plan v2 rule 1.4 holds. A change of worker behaviour sits behind a knob whose default is today's behaviour. The
  commit carries `Replay-Exempt: behind-knob <key>`.
- Customer work never gets a candidate config, a canary arm or a golden run. A replay run never gets a canary arm.
- A candidate or a rollout patch never changes `sandbox` or `unknownToolJudge` (spec rule 4).
- The evaluation budget stays a token cap (ADR-0114 §8). No operator screen shows dollars (ADR-0090 §6).
- `golden-loop.ts` stays light: the history code reaches it through `loop-gate` (`tests/history-firewall.test.ts`).
- Ledger migrations of plan v3, in this order: v36 `replay_entries.tier` (T5), v37 `check_results` (wave 1 T11),
  v38 `rollouts` and `order_arms` (T8). Never edit an old migration.
- Tasks of waves 0, 1 and 2 that touch the same file run one after the other. Shared files: `todo-queue.ts`,
  `daemon.ts`, `dispatch.ts`, `ledger.ts`, `ledger-migrations.ts`, `efficiency-cfg.ts`, the console locales.
- User-facing text has Arabic and English. Numbers stay left-to-right.
- No push, merge, CI or deploy. No restart inside a task. A task is "built on dev, not live" until its reload.
- Each knob gets a row in `docs/CONFIG.md`.

## Review focus

1. A customer order, a replay run or a loop run gets a canary arm. Expected: never. Test in T8.
2. A continuation after a handoff changes the arm. Expected: the arm follows the root todo of the chain. Test in T8.
3. A commit changes worker behaviour but keeps the harness lineage. Expected: the watched surfaces cover every
   file that builds worker-facing text, and only a `behind-knob` commit keeps the id. Tests in T3 and T4.
4. A canary compares two arms that run the same config. Expected: the report refuses a verdict. Test in T8.
5. A stopped canary keeps giving its patch to new orders. Expected: after stop, each new order gets control. Test in T8.

## Known risks

- **An SDK update during a measurement.** The updater changes `package.json`, and T3 gives a new harness id for
  each SDK or CLI version. An update during the nights of T7 splits the runs over two keys. Hold SDK updates
  while a T7 pass or an E3 smoke is open (the updater's hold).
- **Script loops write the ledger.** The conductor (T9) and the audit (T12) are separate processes that write
  the ledger while the daemon runs. The immediate lifecycle writes of wave 1 T12 land in week 1, before T9.
- **A canary cannot prove a token saving** (spec section 3.1). Its verdict is "no harm" plus counts.

---

### T1 — The switches of 19 Nov become live (quick) · E0 · reload: this task is Reload A

- [ ] **Goal:** the running build reads the config written on 19 Nov and the golden loop has a loop state.
- **Facts:** config is read once at boot (`daemon.ts:169`). `config.json` already holds `policy.prodReach`,
  `replay.enabled`, `replay.golden.*` and `usage.plan.read: true`. The embedder runs on 127.0.0.1:8088. A built-in
  loop cannot be switched on by `tools/create-loop.ts` (`loops.ts:583-615`).
- **Steps:** 1) Run the full suite on final `dev`. 2) Restart when no todo runs. 3) You send
  `/loop golden-replay on`. 4) After one observed fire you send `/loop golden-replay live`.
- **Accept:** the ledger has a `rate_limit_sample` with a number below the warning level; `loop_state` has a row for
  `golden-replay`; `history_search` no longer reports mode `off`; the boot head contains `34059d4`.

### T2 — The pace guard has a number when the engine is idle (standard) · E0 · reload: yes

- [ ] **Goal:** a background gate does not answer "no" only because no worker ran for 3 hours.
- **Facts:** the pace signal answers "no" when no share sample is newer than `usage.pace.maxSampleAgeMs`
  (`pace.ts:112-140`). `paceOf` drops every sample of a window that ended (`pace.ts:64`). The plan read runs only
  after a subscription run result, once for each `usage.plan.everyMs` (`session-runner.ts:1008-1011`). So a quiet
  night holds the 02:15 golden fire. ADR-0114 rejected "run golden replays without a pace signal". ADR-0113 keeps
  "a separate idle query only to read the usage" as a later option. The status line reader exists
  (`usage.statusLine.path`) but needs your interactive session. The signal is built in `efficiency-boot.ts:102`.
- **Design:** the idle usage read of ADR-0113. Knob `usage.plan.idleRead` (default false). A heartbeat step
  `usage.idleRead` runs when no session runs, the auth is the subscription, and the newest sample is older than
  half of `maxSampleAgeMs`. It makes one run with zero tools, one short prompt and the cheapest model, only to
  trigger the plan read. At most one for each `usage.plan.everyMs`. The pace rule itself does not change.
- **Owns:** new `src/engine/usage-idle-read.ts`, `src/engine/efficiency-boot.ts` (the wiring at `:102`),
  `src/engine/usage-cfg.ts`, `src/daemon.ts` (one heartbeat step), an amendment to `docs/adr/0113-*.md`,
  `tests/usage-idle-read.test.ts`, `tests/budget-pace.test.ts`.
- **Tests first:** `no idle read while a session runs`; `one idle read for each everyMs`;
  `no idle read in API-credit mode`; `after an idle read the pace has a fresh sample` (a fake runner);
  `the knob off is today's behaviour`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/usage-idle-read.test.ts tests/budget-pace.test.ts tests/golden-loop.test.ts tests/history-firewall.test.ts`
- **Depends:** —

### T3 — A harness key that survives unrelated restarts (standard) · E0 · reload: yes

- [ ] **Goal:** golden runs made under one worker behaviour stay comparable across boots.
- **Facts:** `harnessKey` is `harnessSha[0..12] + "." + harnessCfg[0..12]` (`golden.ts:63`, `:527-529`).
  Three sites read the boot head as the harness: `daemon.ts:858`, `:1170` and `:1179`. Since 12 Nov there were 8
  boots on 8 heads. The rotation, the compare, the rule probation and the skill gate read the current key only
  (`golden-loop.ts:63-75`, `golden-report.ts:131-133`, `rule-probation.ts:27-38`). The change gate watches 7
  surfaces (`tools/change-gate/surfaces.json`), but worker-facing text is also built in `dispatch.ts:616` and
  `:1704-1713`, `leads-cfg.ts:95`, `agent-teams.ts:18` and `pipeline.ts:879`.
- **Step 0, a separate commit:** extend `surfaces.json` with `src/engine/dispatch.ts` (the brief assembly),
  `src/engine/leads-cfg.ts`, `src/engine/agent-teams.ts`, `src/engine/pipeline.ts` (`dispatchDepsFrom`) and
  `src/engine/governor.ts`.
- **Design:** a harness lineage. Ledger meta `harness:lineage` holds `{ id, head, sdk, cli }`. At boot:
  1. If it is absent, the id is the first 12 characters of the boot head.
  2. If the SDK version or the Claude CLI version differs from the stored one, the id is new.
  3. Read each commit from `head` to the boot head. The id stays only when each commit that touches a watched
     surface carries `Replay-Exempt: behind-knob <key>`. A commit with `Replay-Compare`, `removal` or
     `not-worker-behaviour` on a watched surface gives a new id. (The SDK update of 19 Nov carries
     `not-worker-behaviour`.) If git cannot answer, the id is new.
  The gate's verdict "not flagged" is not the test: a commit with a comparison result passes the gate and does
  change behaviour.
- **Owns:** new `src/engine/harness-lineage.ts`, `src/engine/golden.ts`, `src/daemon.ts` (the three reads go
  through one `harnessId()`), `tools/change-gate.ts` (one exported function that lists the commits on watched
  surfaces with their trailer), `tools/change-gate/surfaces.json`, an amendment to `docs/adr/0114-*.md`,
  `tests/harness-lineage.test.ts`.
- **Interface:** `harnessLineage(d: { getMeta, setMeta, bootHead: string, sdk: string, cli: string,
  surfaceCommits(from: string, to: string): Array<{ sha: string; exempt?: "behind-knob" | "removal" | "not-worker-behaviour" }> | undefined }): string`.
- **Tests first:** `first boot: the id comes from the head`; `docs-only commits between two boots keep the id`;
  `a behind-knob commit on a watched surface keeps the id`; `a commit with Replay-Compare gives a new id`;
  `a not-worker-behaviour commit on a watched surface gives a new id`; `a new SDK version gives a new id`;
  `a change to briefWithProjectDocs gives a new id`; `a missing commit gives a new id`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/harness-lineage.test.ts tests/golden*.test.ts tests/change-gate*.test.ts`
- **Depends:** T4 lands in the same reload. Without T4 a `behind-knob` commit can hide a knob that is on.

### T4 — One registry of behaviour knobs (standard) · E0 · reload: yes

- [ ] **Goal:** each knob that changes what a worker is told, given or run with is in the config hash. A
  candidate can set a knob only when the patch really reaches the run. Boot lists a behaviour knob that is on
  without evidence.
- **Facts:** `HARNESS_SECTIONS` has 11 config sections (`efficiency-boot.ts:187`). `applyCandidate` refuses every
  other key (`:211-222`). A candidate config reaches a run only through `dispatchDepsFrom` (`pipeline.ts:879-960`).
  It forwards `leads`, `kinds`, `sandbox`, `resultEvidence` and `corrections` beside the 11 sections. It does not
  forward `learn`, `bestOfN`, `context` or `unknownToolJudge`. The gate checks commits only, so a config flip is
  not seen (ADR-0114).
- **Owns:** `src/engine/efficiency-boot.ts`, `src/engine/pipeline.ts` (`dispatchDepsFrom`), `src/engine/replay.ts`
  (`REPLAY_DEPS_CLASS`), `tools/change-gate.ts`, `src/daemon.ts` (a boot step), the console locales (one attention
  kind), `tests/efficiency-boot.test.ts` (or the file that tests the hash), `tests/change-gate*.test.ts`.
- **Adds:**
  - `HASHED_SECTIONS`: the 11 sections plus `leads`, `kinds`, `resultEvidence`, `corrections`, `learn`, `bestOfN`,
    `context`, `sandbox` and `unknownToolJudge`. The hash reads all of them.
  - `PATCHABLE_SECTIONS`: the 11 sections plus `leads`, `kinds`, `resultEvidence` and `corrections`. `applyCandidate`
    accepts only these. `learn` joins after it is wired through `dispatchDepsFrom` (step 2 of this task).
    `sandbox` and `unknownToolJudge` are never patchable.
  - The gate refuses `Replay-Exempt: behind-knob <key>` when `<key>` does not start with a hashed section.
  - Boot step `knobsWithoutEvidence(cfg, defaults, ledger)`: one attention item `knob_without_evidence` that lists
    each behaviour knob that differs from its default, has no promoted rollout (T8) and is not in
    `rollout.acceptedKnobs` (your list in `config.json`). It never blocks.
- **Tests first:** `a candidate may patch leads.contextPack`; `a flip of leads.contextPack changes harnessCfg`;
  `each patchable section changes a field of DispatchDeps`; `a patch on sandbox is refused`;
  `a behind-knob key with an unknown section fails the gate`; `boot lists an unproven knob and does not list an accepted one`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/efficiency*.test.ts tests/change-gate*.test.ts tests/replay*.test.ts tests/pipeline.test.ts`
- **Note:** this changes every config hash once. `replay_runs` has 0 rows, so nothing is lost. Land it before the first golden run.

### T5 — A fast tier and a metric with power (standard) · E0 · reload: yes

- [ ] **Goal:** the golden loop fits the token budget and reports a number that can show a 20% change.
- **Facts:** the caps count `spend.total`, which includes cache reads (`ledger.ts`, `replaySpendSince`). A standard
  entry costs 4.4M to 8.0M tokens for each run. `replay_runs` has the columns `fresh_input_side`,
  `fresh_cache_read`, `tokens` and `minutes`. The report shows a one-run rate, "3 of 3" and tokens for each
  verified order (`golden-report.ts:136-140`). With 11 entries a pass rate has no power (spec section 3.1).
  `replay_entries.label` holds the work kind and the report groups by it, so a tier needs its own column.
- **Owns:** `src/engine/ledger-migrations.ts` and `src/engine/ledger.ts` (v36: `replay_entries.tier`, values `fast`,
  `reserve` or null), `src/engine/golden-loop.ts` (`pickRotation`), `src/engine/golden-report.ts`,
  `src/engine/efficiency-cfg.ts` (`GoldenCfg`), `tools/replay.ts`, `docs/loops.md`, `tests/golden-loop.test.ts`,
  `tests/golden-report.test.ts`, `tests/ledger-migrations.test.ts`.
- **Adds:** knobs `replay.golden.fastMaxTokens` (default 10000000) and `replay.golden.rotation` (`"all"` default,
  or `"fast"`). Command `tools/replay.ts golden tier <cohort>` sets `tier = fast` when the cheapest known run of an
  entry costs at most `fastMaxTokens`. The report adds, for each pair of harness keys: the paired ratio of
  (fresh input side + output) for each entry, the geometric mean of the ratios, the count of entries above and
  below 1.0, and the line `no new failure: yes | no (entries …)`.
- **Tests first:** `rotation "fast" picks only fast entries`; `the geometric mean of known ratios`;
  `an entry that the baseline passes and the candidate fails is named`;
  `an entry with no baseline run is left out and named`; `the migration adds tier and keeps label`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/golden*.test.ts tests/ledger-migrations.test.ts tests/history-firewall.test.ts`
- **Depends:** T4 (the hash changes once; do it first).

### T6 — Both arms run without a command (standard) · E0 · reload: yes

- [ ] **Goal:** plain Claude Code runs on the fast tier next to Neo's arm, without a command from you.
- **Facts:** the baseline runs from `/replay run … --candidate claude-code`, or in the nightly loop when
  `replay.golden.candidate` is `"claude-code"` (`golden-loop.ts:103,115`, `daemon.ts:857-860`, ADR-0116). That
  replaces the Neo arm for the night, so no loop runs both arms. `HERMES_RACE` is the pattern for a second loop
  with a reserved candidate (`loops.ts:477-491`).
- **Owns:** `src/engine/loops.ts`, `src/engine/golden-loop.ts` (one more gate, kept light), `src/engine/golden-wiring.ts`,
  `src/engine/efficiency-cfg.ts`, `docs/loops.md`, `tests/golden-loop.test.ts`, `tests/loops.test.ts`.
- **Adds:** built-in loop `baseline-race`, off by default, observe first. Knob `replay.claudeCode.race`:
  `{ enabled: false, cron: "30 3 * * 6" }`. Gate, in order: replay and golden runs on; `race.enabled`; pace; budget;
  then it starts a batch only for fast entries that have fewer than `replay.golden.runsPerEntry` graded runs under
  the baseline's own key (CLI version and model). Otherwise it skips with "the baseline is current".
- **Tests first:** `the gate skips when every fast entry has its runs`; `a new CLI version starts a batch`;
  `observe reports the plan and starts nothing`; `off by default`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/golden-loop.test.ts tests/loops*.test.ts tests/daemon-pr.test.ts tests/history-firewall.test.ts`
- **Depends:** T5 (the fast tier).
- **You:** `/loop baseline-race on`, then `live`.

### T7 — Measure the spread: one A/A pass (quick, plus about 55M tokens of budget) · E3 · reload: no

- [ ] **Goal:** the run-to-run spread is a measured number before any verdict.
- **Steps:** 1) Hold SDK updates. 2) With T2 to T5 live, let the golden loop run the fast tier twice under the live
  harness (2 to 3 nights). 3) Run `tools/replay.ts golden spread <cohort>`. 4) Write the spread into section 3.1 of
  the spec and set `replay.golden.minEffect`.
- **Owns:** `tools/replay.ts` (`golden spread`), `src/engine/golden-report.ts` (`spreadOf(runs)`), `tests/golden-report.test.ts`.
- **Adds:** `spreadOf` returns, for each entry with 2 or more graded runs under one key, the log ratio of run pairs
  and their standard deviation. `minEffect` is the smallest ratio that a paired t-test finds at the count of fast entries.
- **Tests first:** `the spread of a fixture with known ratios`; `an entry with one run is left out`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/golden-report.test.ts`
- **Depends:** T1 to T5.

### T8 — A canary on real orders (big) · E0 for the machinery · D13 · reload: yes

- [ ] **Goal:** a named bundle of knobs runs on a share of real own-work orders, with a recorded arm, guard rails
  and an automatic stop.
- **Facts:** a replay candidate is a config patch that `applyCandidate` merges (`golden-wiring.ts:126-139`). No
  single place picks the deps of an order: the order id is made inside `dispatchToProject` (`dispatch.ts:973`),
  after the deps arrive (`todo-queue.ts:763`), and the launcher deps are built in `src/frontends/telegram.ts:624-627`.
  A handoff continuation is a new todo row (`continuationOf`, `todo-queue.ts:407-410`).
- **Design:** the arm is chosen in `dispatchToProject` right after the order id. For a candidate arm, the run deps
  are built again there from the patched config, through `dispatchDepsFrom`. The arm is keyed on the root todo of
  the continuation chain.
- **Owns:** new `src/engine/rollout.ts` (pure: eligibility, `armFor`, the report, the stop rule), `src/engine/ledger.ts`
  and `src/engine/ledger-migrations.ts` (v38: tables `rollouts` and `order_arms`), `src/engine/dispatch.ts`,
  `src/engine/pipeline.ts` (`dispatchDepsFrom` takes a patched config), `src/engine/commands.ts` (`/rollout`),
  `src/engine/attention-actions.ts` and both console locales, `docs/adr/` (an ADR-0114 amendment: the evidence
  classes), `tests/rollout.test.ts`, `tests/rollout-wiring.test.ts`.
- **Interfaces:**
  - `armFor(rootTodoId: number, r: { id: number; share: number }): "control" | "candidate"`: SHA-256 of
    `r.id + ":" + rootTodoId`, first 4 bytes modulo 10,000, compared with `share × 10,000`.
  - `eligible(o: { source; replay: boolean; loop: boolean; project; size }, r: Rollout): boolean`.
  - `rolloutReport(id): { control: ArmStats; candidate: ArmStats; verdict?: string; stop?: string }`.
  - Table `rollouts`: `id, name, patch, share, projects, sizes, state, min_orders, started_at, ended_at, stop_reason`.
    States: `draft`, `canary`, `stopped`, `promoted`, `removed`.
  - Table `order_arms`: `order_id` (key), `root_todo_id`, `rollout_id`, `arm`, `harness_cfg`.
- **Rules:**
  - One active rollout for each project. Own work only. A stop changes only new orders.
  - A patch may change only `PATCHABLE_SECTIONS` (T4). A patch on `sandbox` or `unknownToolJudge` is refused.
  - A share of 1.0 is allowed: every eligible order gets the patch, the report compares with the weeks before,
    and the stop rule still acts.
  - Only you start, promote or remove (cards and `/rollout`). An agent can write a draft with `tools/rollout.ts draft`.
  - A promotion is your tap. It copies `config.json` to a dated backup, writes the patch keys into `config.json`,
    and adds each key to `rollout.acceptedKnobs`. The ledger keeps the record. No hidden config layer exists.
- **Arm stats:** orders, ended ok, engine verdict (pass, fail, none), retries, your taps, doctor findings, handoff
  failures, compactions for each helper run, planner runs for each order, fresh input side plus output tokens
  (median), minutes.
- **Stop rule:** stop when the candidate has 3 or more failed verdicts or stuck findings above control at equal
  count, or one governor or sandbox error class that control does not have. One card shows the numbers. For a
  project with no engine verdicts yet, the rule reads retries, your taps, doctor findings and handoff failures.
- **What a canary shows:** `min_orders` (default 10 for each arm) is the count for the safety judgment. It is not
  a sample size for a token test (spec section 3.1). The report prints the token numbers with the words "not a
  controlled result". A bundle whose effect is a count is judged by that count. The report refuses a verdict when
  the `harness_cfg` of the candidate arm equals the control's.
- **Tests first:** `a customer order is never eligible`; `a replay run is never eligible`;
  `armFor is stable and near the share over 10,000 ids`; `a continuation after a handoff keeps the arm`;
  `a stopped rollout gives control to a new order`; `the stop rule fires at the limit and not before`;
  `a draft that patches sandbox is refused`; `two arms with one harness_cfg give no verdict`;
  `a promotion writes the keys and a backup of config.json`; `the report leaves out an arm with no orders`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/rollout*.test.ts tests/ledger-migrations.test.ts tests/dispatch-main-workspace.test.ts tests/pipeline.test.ts tests/commands.test.ts tests/catalog-sync.test.ts tests/history-firewall.test.ts`
- **Depends:** T4. Wave 1 T12 (immediate lifecycle writes).

### T9 — The rollout conductor (standard) · E0 · reload: yes

- [ ] **Goal:** a bundle moves from smoke to canary to one card without hand work.
- **Owns:** new `tools/rollout.ts`, new `docs/rollouts/queue.json`, `docs/loops/rollout-conductor.json` (a script
  loop, zero tokens, off by default), `src/engine/rollout.ts`, `src/engine/golden-loop.ts` (the gate reads the next
  candidate from ledger meta `golden:next-candidate` before `replay.golden.candidate`), `tests/rollout-conductor.test.ts`.
- **Steps of one pass:** 1) Read the first bundle of the queue that is not ended. 2) If it needs E3, ask for one
  candidate pass on the fast tier, and wait for "no new failure" and the paired token ratio. 3) Write the draft
  and raise the card "start the canary". 4) When each arm has `min_orders`, raise the card with the numbers and the
  rule-based advice: promote, stop or extend. 5) After "remove", open one todo in the neo project: delete the knob
  and its code.
- **The first queue** (order by expected gain; each bundle names what judges it):
  1. `planner-guard` (wave 2 E1): a rollout with a share of 1.0 after your decision D15, judged by counts
     (compactions and planner calls for each helper run). All projects, size big.
  2. `plan-sections-and-searchers` (wave 2 E2, with `subagents.searcher.enabled` and `leads.contextPack.enabled`):
     E2, judged by counts (planner calls for each plan task, search calls in Bash).
  3. `advisor-off` (wave 2 E3, only if its step 2 finds a setting that works): E3 for the token claim, then E2.
  4. `small-reads-and-tools` (`workerToolOutput.reads`, `subagents.*.noSkills`, `workers.<path>.denyTools`,
     `briefs.waitRule`): E3 for the token claim, then E2 for safety.
  5. `verified-done-observe` (`verify.mode` observe with the tester and the review vote): E0.
  6. `learning` (`learn.*`, `corrections.goldenCheck`): after `learn` is patchable (T4 step 2); E3, then E2.
- **Tests first:** `a pass with an empty queue does nothing`; `an E3 bundle waits for its smoke`;
  `the card comes only when both arms have min_orders`; `"remove" opens exactly one todo`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/rollout*.test.ts tests/golden-loop.test.ts tests/history-firewall.test.ts`
- **Depends:** T7 (`minEffect`), T8, and wave 2 E1, E2 and E3 for bundles 1 to 3.

### T10 — Verdicts that mean something (standard, with your steps) · reload: yes

- [ ] **Goal:** guard rails read engine verdicts. Today 7 of 74 done orders have one, and all 7 say "failed".
- **Depends:** wave 1 T11 (the check runner) for the neo project.
- **Steps:** 1) After wave 1 T11, make sure that a neo order gets "verified" on a clean tree. 2) Add
  `.neo/checks.json` to eticket-v3, waselni and gold, one order for each project. You accept each policy.
  3) Set `verify.projects.<name>.mode` to `observe` for them. 4) Measure after 7 days.
- **Accept:** 80% of done orders in neo and eticket-v3 carry a verdict, and at least one neo order is "verified".

### T11 — More golden entries, and a reserve (standard, repeats) · reload: no

- [ ] **Goal:** 12 neo entries, then cheap entries for eticket-v3, waselni and gold until the fast tier has 14.
  One fifth of all entries are reserve entries.
- **Facts:** the tier column of T5 holds `reserve`. The scan script is `tools/replay/scan.sh` (moved from the
  session scratchpad on 19 Nov).
- **Owns:** `tools/replay.ts` (`golden tier <cohort> <todoId> reserve`), `src/engine/golden-loop.ts` (the rotation
  skips `reserve` entries unless `rotation` is `"all"`), `tests/golden-loop.test.ts`.
- **Tests first:** `a reserve entry is not in a fast rotation`; `a full rotation includes it`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/golden-loop.test.ts tests/replay*.test.ts`
- **Depends:** T5.

### T12 — The removal rule has a tool (quick) · E0 · reload: no

- [ ] **Goal:** a knob without a result cannot stay for ever.
- **Owns:** new `tools/knobs.ts`, `docs/loops/` (one weekly script loop), `tests/knobs-audit.test.ts`.
- **Adds:** `tools/knobs.ts audit` lists each behaviour knob (T4) that is off by default and has no rollout row
  older than `rollout.removeAfterDays` (default 45), and each knob whose rollout is `removed` but whose key is still
  read in `src/`. The weekly loop raises one item with the list.
- **Tests first:** `a knob with a promoted rollout is not listed`; `a removed knob that is still read is listed`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/knobs-audit.test.ts`
- **Depends:** T4, T8.
