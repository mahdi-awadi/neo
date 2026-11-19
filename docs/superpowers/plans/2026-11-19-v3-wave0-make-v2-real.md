# Wave 0 — Make plan v2 measurable and live: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task. Each task has a checkbox (`- [ ]`).

**Goal:** the golden set gives a result that can conclude, the race against plain Claude Code runs by itself, and a
bundle of knobs can be tested on real orders at no extra token cost.

**Architecture:** three small changes make golden runs comparable and affordable (a harness lineage, one registry
of behaviour knobs, a fast tier with a list-price budget). A new `rollout` module then gives a share of real
own-work orders a candidate config, with the same patch format and the same dispatch deps as a replay candidate.
A zero-token conductor loop moves bundles from smoke to canary to one card.

**Tech stack:** Bun 1.3.11, TypeScript, `bun:sqlite` (ledger v35 at writing, next free version v36), the existing
replay and golden modules (ADR-0114, ADR-0116, ADR-0123). No new dependency.

**Spec:** [`2026-11-19-neo-super-agent-v3.md`](2026-11-19-neo-super-agent-v3.md), sections 3.1, 4 and 7 (D13, D14).
Evidence: [`docs/research/2026-11-19-v3/`](../../research/2026-11-19-v3/) (`d1-engine-internals.md` §6 and §8,
`d2-surfaces-inventory.md` §7, `r4-selfimprove-eval.md` §1 and §2). Line numbers are from commit `2129c6a`.

## Global constraints

- Write the failing test first. `bunx tsc --noEmit` is clean. Run only the test files of the task plus
  `tests/history-firewall.test.ts`: `bun --no-env-file test --timeout 30000 <files>`.
- Plan v2 rule 1.4 holds. A change of worker behaviour sits behind a knob whose default is today's behaviour. The
  commit carries `Replay-Exempt: behind-knob <key>`.
- Customer work never gets a candidate config, a canary arm or a golden run. A replay run never gets a canary arm.
- `golden-loop.ts` stays light: the history code reaches it through `loop-gate` (`tests/history-firewall.test.ts`).
- A ledger change is one new migration. Never edit an old one.
- User-facing text has Arabic and English. Numbers stay left-to-right.
- No push, merge, CI or deploy. No restart inside a task. A task is "built on dev, not live" until its reload.
- Each knob gets a row in `docs/CONFIG.md`.

## Review focus

1. A customer order, a replay run or a loop run gets a canary arm. Expected: never. Test in T8.
2. A retry or a continuation of a todo changes its arm. Expected: a todo keeps the arm of its first order. Test in T8.
3. A commit changes worker behaviour but keeps the harness lineage. Expected: a `behind-knob` key outside the
   registry fails the gate, and a knob flip changes the config hash. Tests in T3 and T4.
4. The pace probe lets background work run again and again without a fresh sample. Expected: one run for each
   `usage.plan.everyMs`, then hold. Test in T2.
5. A stopped canary keeps giving its patch to new orders. Expected: after stop, each new order gets control. Test in T8.

---

### T1 — The switches of 19 Nov become live (quick) · E0 · reload: this task is Reload A

- [ ] **Goal:** the running build reads the config written on 19 Nov and the golden loop exists in the loop state.
- **Facts:** config is read once at boot (`daemon.ts:169`). `config.json` already holds `policy.prodReach`,
  `replay.enabled`, `replay.golden.*` and `usage.plan.read: true`. The embedder runs on 127.0.0.1:8088. A built-in
  loop cannot be switched on by `tools/create-loop.ts` (`loops.ts:583-615`).
- **Steps:** 1) Run the full suite on final `dev`. 2) Restart when no todo runs. 3) You send
  `/loop golden-replay on`. 4) After one observed fire you send `/loop golden-replay live`.
- **Accept:** the ledger has a `rate_limit_sample` with a number below the warning level; `loop_state` has a row for
  `golden-replay`; `history_search` no longer reports mode `off`; the boot head contains `34059d4`.

### T2 — The pace guard has an answer when the engine is idle (standard) · E0 · reload: yes

- [ ] **Goal:** a background gate does not answer "no" only because no worker ran for 3 hours.
- **Facts:** `paceAllowsBackground` answers "no" when no share sample is newer than `usage.pace.maxSampleAgeMs`
  (`pace.ts:118-140`). `paceOf` drops every sample of a window that ended (`pace.ts:64`). The plan read runs only
  after a worker result (`session-runner.ts:1005-1020`). So a quiet night holds the 02:15 golden fire.
- **Owns:** `src/engine/pace.ts`, `src/engine/usage-cfg.ts`, `tests/pace.test.ts` (or the file that tests `pace.ts`).
- **Adds:** knob `usage.pace.stale`: `"hold"` (default, today) or `"probe"`. With `"probe"` and no fresh sample, the
  answer is `{ ok: true, reason: "probe: one background run refreshes the sample" }` once for each
  `usage.plan.everyMs`. The time of the last probe is in ledger meta `pace:probe`. Not worker behaviour.
- **Tests first:** `stale + hold → no`; `stale + probe → yes once, then no until a fresh sample`;
  `a fresh sample over the pace → no in both modes`; `after a window reset with no sample, probe allows one run`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/pace*.test.ts tests/golden-loop.test.ts tests/history-firewall.test.ts`
- **Depends:** —

### T3 — A harness key that survives unrelated restarts (standard) · E0 · reload: yes

- [ ] **Goal:** golden runs made under one worker behaviour stay comparable across boots.
- **Facts:** `harnessKey` is `harnessSha[0..12] + "." + harnessCfg[0..12]` (`golden.ts:63`, `:527-529`).
  `harnessSha` is the boot head (`daemon.ts:1170`). Since 12 Nov there were 8 boots on 8 heads. The rotation, the
  compare, the rule probation and the skill gate read the current key only (`golden-loop.ts:63-75`,
  `golden-report.ts:131-133`, `rule-probation.ts:27-38`).
- **Design:** a harness lineage. Ledger meta `harness:lineage` holds `{ id, head, sdk, cli }`. At boot:
  1. If it is absent, the id is the first 12 characters of the boot head.
  2. If the SDK version or the Claude CLI version differs from the stored one, the id is new.
  3. Read each commit from `head` to the boot head. The id stays only when each commit that touches a watched
     surface of the change gate carries `Replay-Exempt: behind-knob <key>`. A commit with `Replay-Compare`,
     `removal` or `not-worker-behaviour` on a watched surface gives a new id. (The SDK update of 19 Nov carries
     `not-worker-behaviour`.) If git cannot answer, the id is new.
  The id replaces `harnessSha` in the key. The gate's verdict "not flagged" is not the test: a commit with a
  comparison result passes the gate and does change behaviour.
- **Owns:** new `src/engine/harness-lineage.ts`, `src/engine/golden.ts`, `src/daemon.ts` (the line that sets
  `harnessSha`), `tools/change-gate.ts` (its range check becomes one exported function), an amendment to
  `docs/adr/0114-*.md`, `tests/harness-lineage.test.ts`.
- **Interface:** `harnessLineage(d: { getMeta, setMeta, bootHead: string, sdk: string, cli: string,
  surfaceCommits(from: string, to: string): Array<{ sha: string; exempt?: "behind-knob" | "removal" | "not-worker-behaviour" }> | undefined }): string`.
  `surfaceCommits` lists the commits that touch a watched surface, or returns `undefined` when git cannot answer.
- **Tests first:** `first boot: the id comes from the head`; `docs-only commits between two boots keep the id`;
  `a behind-knob commit on a watched surface keeps the id`; `a commit with Replay-Compare gives a new id`;
  `a not-worker-behaviour commit on a watched surface gives a new id`; `a new SDK version gives a new id`;
  `a missing commit gives a new id`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/harness-lineage.test.ts tests/golden*.test.ts tests/change-gate*.test.ts`
- **Depends:** T4 lands in the same reload. Without T4 an exempt commit can hide a knob that is on.

### T4 — One registry of behaviour knobs (standard) · E0 · reload: yes

- [ ] **Goal:** each knob that changes what a worker is told, given or run with is in the config hash, can be set
  by a candidate, is checked by the change gate, and is listed at boot when it is on without evidence.
- **Facts:** `HARNESS_SECTIONS` has 11 config sections (`efficiency-boot.ts:187`). `applyCandidate` refuses every
  other key (`:211-222`). The sections `leads`, `learn`, `kinds`, `bestOfN`, `resultEvidence`, `sandbox`, `context`
  and `unknownToolJudge` hold behaviour knobs and are outside (D2 §7). The gate checks commits only, so a config
  flip is not seen (ADR-0114).
- **Owns:** `src/engine/efficiency-boot.ts`, `src/engine/replay.ts` (`REPLAY_DEPS_CLASS`), `tools/change-gate.ts`,
  `src/daemon.ts` (a boot step), the console locales (one attention kind), `tests/efficiency-boot.test.ts` (or the
  file that tests the hash), `tests/change-gate*.test.ts`.
- **Adds:** `BEHAVIOUR_SECTIONS` (the 11 sections plus the 8 above) replaces `HARNESS_SECTIONS` in the hash and in
  `applyCandidate`. The gate refuses `Replay-Exempt: behind-knob <key>` when `<key>` does not start with one of
  these sections. Boot step `knobsWithoutEvidence(cfg, defaults, ledger)`: one attention item
  `knob_without_evidence` that lists each behaviour knob that differs from its default and has no promoted rollout
  (T8) and no operator override. It never blocks.
- **Tests first:** `a candidate may patch leads.contextPack`; `a flip of leads.contextPack changes harnessCfg`;
  `a behind-knob key with an unknown section fails the gate`; `boot lists an unproven knob and does not list a promoted one`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/efficiency*.test.ts tests/change-gate*.test.ts tests/replay*.test.ts`
- **Note:** this changes every config hash once. `replay_runs` has 0 rows, so nothing is lost. Land it before the first golden run.

### T5 — A fast tier, a list-price budget and a metric with power (standard) · E0 · reload: yes

- [ ] **Goal:** the golden loop fits the budget and reports a number that can show a 20% change.
- **Facts:** the caps count `spend.total`, which includes cache reads (`ledger.ts`, `replaySpendSince`). A standard
  entry costs $1.5 to $2.3 for each run. `replay_runs` has the columns `fresh_input_side`, `fresh_cache_read`,
  `tokens` and `minutes`. The report shows a one-run rate, "3 of 3" and tokens for each verified order
  (`golden-report.ts:136-140`). With 11 entries a pass rate has no power (spec section 3.1).
- **Owns:** `src/engine/golden-loop.ts` (`goldenBudget`, `pickRotation`), `src/engine/golden-report.ts`,
  `src/engine/efficiency-cfg.ts` (`GoldenCfg`), `src/engine/ledger.ts` (two read methods), `tools/replay.ts`,
  `docs/loops.md`, `tests/golden-loop.test.ts`, `tests/golden-report.test.ts`.
- **Adds:** knobs `replay.golden.nightUsd` and `weekUsd` (0 = use the token caps), `replay.golden.fastMaxUsd`
  (default 3), `replay.golden.rotation` (`"all"` default, or `"fast"`). Command `tools/replay.ts golden tier <cohort>`
  marks an entry `fast` when its cheapest known run costs at most `fastMaxUsd`. The report adds, for each pair of
  harness keys: the paired ratio of (fresh input side + output) for each entry, the geometric mean of the ratios,
  the count of entries above and below 1.0, and the line `no new failure: yes | no (entries …)`.
- **Tests first:** `the budget holds at the USD cap`; `rotation "fast" picks only fast entries`;
  `the geometric mean of known ratios`; `an entry that the baseline passes and the candidate fails is named`;
  `an entry with no baseline run is left out and named`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/golden*.test.ts tests/history-firewall.test.ts`

### T6 — The baseline arm runs by itself (standard) · E0 · reload: yes

- [ ] **Goal:** plain Claude Code runs on the fast tier without a command from you.
- **Facts:** the reserved candidate `claude-code` starts only through `/replay run … --candidate claude-code`
  (`golden-wiring.ts:127`). `HERMES_RACE` is the pattern for a built-in loop with a reserved candidate
  (`loops.ts:461-489`).
- **Owns:** `src/engine/loops.ts`, `src/engine/golden-loop.ts` (one more gate, kept light), `src/engine/golden-wiring.ts`,
  `src/engine/efficiency-cfg.ts`, `docs/loops.md`, `tests/golden-loop.test.ts`, `tests/loops.test.ts`.
- **Adds:** built-in loop `baseline-race`, off by default, observe first, trigger `replay.baseline.cron`
  (default `30 3 * * 6`). Gate, in order: replay and golden runs on; `replay.baseline.enabled`; pace; budget; then
  it starts a batch only for fast entries that have fewer than `runsPerEntry` graded runs under the baseline's own
  key (CLI version and model). Otherwise it skips with "the baseline is current".
- **Tests first:** `the gate skips when every fast entry has its runs`; `a new CLI version starts a batch`;
  `observe reports the plan and starts nothing`; `off by default`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/golden-loop.test.ts tests/loops*.test.ts tests/daemon-pr.test.ts tests/history-firewall.test.ts`
- **You:** `/loop baseline-race on`, then `live`.

### T7 — Measure the spread: one A/A pass (quick, plus about $15 of budget) · E3 · reload: no

- [ ] **Goal:** the run-to-run spread is a measured number before any verdict.
- **Steps:** 1) With T2 to T5 live, let the golden loop run the fast tier twice under the live harness (2 to 3
  nights). 2) Run `tools/replay.ts golden spread <cohort>`. 3) Write the spread into section 3.1 of the spec and
  set `replay.golden.minEffect`.
- **Owns:** `tools/replay.ts` (`golden spread`), `src/engine/golden-report.ts` (`spreadOf(runs)`), `tests/golden-report.test.ts`.
- **Adds:** `spreadOf` returns, for each entry with 2 or more graded runs under one key, the log ratio of run pairs
  and their standard deviation. `minEffect` is the smallest ratio that a paired t-test finds at the count of fast entries.
- **Tests first:** `the spread of a fixture with known ratios`; `an entry with one run is left out`.

### T8 — A canary on real orders (big) · E0 for the machinery · D13 · reload: yes

- [ ] **Goal:** a named bundle of knobs runs on a share of real own-work orders, with a recorded arm, guard rails
  and an automatic stop.
- **Facts:** a replay candidate is a config patch that `applyCandidate` merges, and the runner dispatches with the
  candidate's own deps (`golden-wiring.ts:126-139`, `replay-runner.ts:59-61`). The ledger has every result a guard
  rail needs: spend, verdicts, retries, card taps, context events.
- **Owns:** new `src/engine/rollout.ts` (pure: eligibility, `armFor`, the report, the stop rule), `src/engine/ledger.ts`
  and `src/engine/ledger-migrations.ts` (v36: tables `rollouts` and `order_arms`), `src/engine/golden-wiring.ts`
  (the candidate builder takes a patch object too), `src/engine/todo-queue.ts` or the dispatch launcher in
  `src/daemon.ts` (the one place that picks the deps for an order), `src/engine/commands.ts` (`/rollout`), the
  attention actions and both console locales, `docs/adr/` (an ADR-0114 amendment: the evidence classes),
  `tests/rollout.test.ts`, `tests/rollout-wiring.test.ts`.
- **Interfaces:**
  - `armFor(orderId: string, r: { id: number; share: number }): "control" | "candidate"`: SHA-256 of
    `r.id + ":" + orderId`, first 4 bytes modulo 10,000, compared with `share × 10,000`.
  - `eligible(o: { source; replay: boolean; loop: boolean; project; size }, r: Rollout): boolean`.
  - `rolloutReport(id): { control: ArmStats; candidate: ArmStats; ratio?: number; stop?: string }`.
  - Table `rollouts`: `id, name, patch, share, projects, sizes, state, min_orders, started_at, ended_at, stop_reason`.
    States: `draft`, `canary`, `stopped`, `promoted`, `removed`.
  - Table `order_arms`: `order_id` (key), `todo_id`, `rollout_id`, `arm`, `harness_cfg`.
- **Rules:** one active rollout for each project. Own work only. A todo keeps the arm of its first order. A stop
  changes only new orders. A promoted rollout is a config overlay that boot applies in id order; an explicit key
  in `config.json` wins over it. Only you start, promote or remove (cards and `/rollout`). An agent can write a draft
  with `tools/rollout.ts draft`.
- **Arm stats:** orders, ended ok, engine verdict (pass, fail, none), retries, your taps, doctor findings, handoff
  failures, compactions for each helper run, fresh input side plus output tokens (median), list-price proxy, minutes.
- **Stop rule:** stop when the candidate has 3 or more failed verdicts or stuck findings above control at equal
  count, or one governor or sandbox error class that control does not have. One card shows the numbers. For a
  project with no engine verdicts yet, the rule reads retries, your taps, doctor findings and handoff failures.
- **What a canary shows:** `min_orders` (default 10 for each arm) is the count for the safety judgment. It is
  not a sample size for a token test: the cost of big todos spreads too wide (spec section 3.1). The report
  prints the token numbers with the words "not a controlled result". A bundle whose effect is a count
  (compactions, planner calls) is judged by that count.
- **Tests first:** `a customer order is never eligible`; `a replay run is never eligible`;
  `armFor is stable and near the share over 10,000 ids`; `a retry keeps the arm of the todo`;
  `a stopped rollout gives control to a new order`; `the stop rule fires at the limit and not before`;
  `a promoted overlay loses to an explicit config key`; `the report leaves out an arm with no orders`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/rollout*.test.ts tests/ledger-migrations.test.ts tests/todo-queue.test.ts tests/commands.test.ts tests/catalog-sync.test.ts tests/history-firewall.test.ts`
- **Depends:** T4.

### T9 — The rollout conductor (standard) · E0 · reload: yes

- [ ] **Goal:** a bundle moves from smoke to canary to one card without hand work.
- **Owns:** new `tools/rollout.ts`, new `docs/rollouts/queue.json`, `docs/loops/rollout-conductor.json` (a script
  loop, zero tokens, off by default), `src/engine/rollout.ts`, `src/engine/golden-loop.ts` (the gate reads the next
  candidate from ledger meta `golden:next-candidate` before `replay.golden.candidate`), `tests/rollout-conductor.test.ts`.
- **Steps of one pass:** 1) Read the first bundle of the queue that is not ended. 2) If it needs E3, ask for one
  candidate pass on the fast tier, and wait for "no new failure" and the paired token ratio. 3) Write the draft and raise the card "start the
  canary". 4) When each arm has `min_orders`, raise the card with the numbers and the rule-based advice: promote,
  stop or extend. 5) After "remove", open one todo in the neo project: delete the knob and its code.
- **The first queue** (order by expected gain; each bundle names what judges it):
  1. `planner-guard` (wave 2 E1): E2, judged by counts (compactions and planner calls for each helper run). All
     projects, size big.
  2. `plan-sections-and-searchers` (wave 2 E2, with `subagents.searcher.enabled` and `leads.contextPack.enabled`):
     E2, judged by counts (planner calls for each plan task, search calls in Bash).
  3. `advisor-off-for-helpers` (wave 2 E3): E3 for the token claim, then E2 for safety.
  4. `small-reads-and-tools` (`workerToolOutput.reads`, `subagents.*.noSkills`, `workers.<path>.denyTools`,
     `briefs.waitRule`): E3 for the token claim, then E2 for safety.
  5. `verified-done-observe` (`verify.mode` observe with the tester and the review vote): E0.
  6. `learning` (`learn.skills.propose`, `learn.skills.gate`, `corrections.goldenCheck`, `learn.operatorModel.file`):
     E3 for the token claim, then E2 for safety.
- **Tests first:** `a pass with an empty queue does nothing`; `an E3 bundle waits for its smoke`;
  `the card comes only when both arms have min_orders`; `"remove" opens exactly one todo`.

### T10 — Verdicts that mean something (standard, with your steps) · reload: yes

- [ ] **Goal:** guard rails read engine verdicts. Today 7 of 74 done orders have one, and all 7 say "failed".
- **Depends:** wave 1 T11 (the check runner) for the neo project.
- **Steps:** 1) After wave 1 T11, make sure that a neo order gets "verified" on a clean tree. 2) Add
  `.neo/checks.json` to eticket-v3, waselni and gold, one order for each project. You accept each policy.
  3) Set `verify.projects.<name>.mode` to `observe` for them. 4) Measure after 7 days.
- **Accept:** 80% of done orders in neo and eticket-v3 carry a verdict, and at least one neo order is "verified".

### T11 — More golden entries, and a reserve (standard, repeats) · reload: no

- [ ] **Goal:** 12 neo entries, then entries for eticket-v3, waselni and gold. One fifth are reserve entries.
- **Owns:** `tools/replay.ts` (`golden label <cohort> <todoId> reserve`), `src/engine/golden-loop.ts` (the rotation
  skips entries with the label `reserve` unless `rotation` is `"all"`), `tests/golden-loop.test.ts`.
- **Facts:** `replay_entries` has a `label` column, so no migration is needed. The scan script is
  `golden-scan.sh` in the session scratchpad; move it to `tools/replay/scan.sh`.
- **Tests first:** `a reserve entry is not in a fast rotation`; `a full rotation includes it`.

### T12 — The removal rule has a tool (quick) · E0 · reload: no

- [ ] **Goal:** a knob without a result cannot stay for ever.
- **Owns:** new `tools/knobs.ts`, `docs/loops/` (one weekly script loop), `tests/knobs-audit.test.ts`.
- **Adds:** `tools/knobs.ts audit` lists each behaviour knob (T4) that is off by default and has no rollout row
  older than `rollout.removeAfterDays` (default 45), and each knob whose rollout is `removed` but whose key is still
  read in `src/`. The weekly loop raises one item with the list.
- **Tests first:** `a knob with a promoted rollout is not listed`; `a removed knob that is still read is listed`.
