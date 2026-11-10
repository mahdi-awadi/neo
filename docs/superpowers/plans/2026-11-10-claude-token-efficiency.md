# Claude Token Efficiency Implementation Plan

> **For agentic workers:** Implement the seven authorized steps sequentially with TDD using the existing execution workflow. Do not add a new approval round for local implementation. Any delegated worker owns only assigned files and must preserve all other agents' edits.

**Goal:** Reduce Claude subscription tokens per verified solved order while retaining verification quality.

**Architecture:** Extend existing worker-profile, context-policy and SDK output boundaries. Reuse W4 spend/replay, script-only loops and warm handoffs. Runtime activation uses only existing supported controls.

**Tech Stack:** Bun, TypeScript, pinned Claude Agent SDK 0.3.316, existing SQLite ledger; no new service or dependency expected.

**Spec:** `docs/superpowers/specs/2026-11-10-claude-token-efficiency-design.md`.

## Global constraints

- Seven logical local commits on `dev`; no push, merge, CI launch/retry, restart or deployment.
- No `.env`, secret or credential-bearing live-config reads; no other-project writes or indexing.
- Preserve all existing authentication/network/console WIP; parent reviews staged hunks before each commit.
- Do not weaken tests, verification, publication permissions, source fences or safe handoff rules.
- Final `bunx tsc --noEmit` and `bun test` must pass. Execute in an isolated local verification snapshot if shared-tree tests would conflict; suppress Bun dotenv autoload.
- Skill sets and MEMORY changes are proposals only.

## Review focus

1. Native 1M models still use 1M after removing a tag: assert effective per-run environment and window handling (step 2).
2. Model-only existing profiles erase newly explicit effort: test merge and override precedence (step 3).
3. Unknown capacity or dirty work at 200k: handoff safely or defer, never discard work (step 4).
4. Failed, interrupted or huge output loses decisive evidence: preserve status and full readable artifact; test actual SDK hook response (step 6).
5. Empty replay cohorts or cumulative audit deltas masquerade as quality/savings proof: reject unavailable verdicts and mark estimates (steps 1 and 7).

## Ownership and sequencing

Parent owns all commits, runtime actions and shared `src/config.ts`, `src/engine/dispatch.ts`, `src/engine/session-runner.ts`, `src/engine/worker-profile.ts` integration. A focused worker can own the new output leaf/tests or preload inventory/tests, but edits to shared files return as a patch for parent integration. Design documents and ADR-0108 are this planner's only edits. Do not commit the existing staged index wholesale.

### Step 1 — Baseline, safe controls and carrier evidence

**Files:** existing `tools/claude-token-audit.ts`, `tests/claude-token-audit.test.ts`, `docs/loops/disk-cleanup-script.example.json`, `tests/disk-cleanup-script.test.ts`, `tools/create-loop.ts`, `tools/replay.ts`; document results in `docs/claude-efficiency.md`. Include this spec/plan/ADR in the first logical commit.

**Interfaces:** existing loop `--update`; replay cohort/report CLI and admin batch surface. No direct ledger SQL. Prefer an existing config writer; if absent, the parent’s authorized opaque atomic targeted patch must preserve every unrelated field and never emit contents.

- [x] Capture `git status --short`, staged/unstaged diff inventories and base SHA. Identify unrelated WIP and record the parent-owned staging strategy.
- [x] Run requested baseline audit from 2026-11-06 with JSON output, dotenv autoload disabled; preserve a timestamped local artifact. Run baseline typecheck and full suite once, saving diagnostics to distinguish existing failures.
- [x] Run audit and cleanup fixtures; add a failing regression only if an uncovered boundary is discovered. Required fixture assertions: skip clean; run Tier A on check exit 1; check fault never runs cleanup; propagate cleanup failure; print Tier B artifact first.
- [x] Resolve supported secret-safe config access and live ledger/build compatibility without opening forbidden files. Set observe only when supported; otherwise record exact pending access.
- [x] Apply an enabled host copy of cleanup input with `tools/create-loop.ts --update`; verify the effective definition and lack of an AI prompt. Do not execute arbitrary cleanup as a test.
- [ ] Prepare representative eligible replay entries and run paired brief/system batches through supported controls. Preserve outcomes and compare per-order verdict/tokens/interventions/time before enabling system. If unavailable, leave carrier unchanged and record evidence; do not block independent build steps.
- [x] Amend evidence/docs with actual completed actions, unresolved runtime prerequisites and rollback values; run focused tests and commit only reviewed step-1 hunks as `chore: establish Claude efficiency baseline and safe controls`.

### Step 2 — Default 200k capability, explicit big/planner exceptions

**Files:** `src/config.ts`, `src/engine/model-resolver.ts`, `src/engine/worker-profile.ts`, `src/engine/session-runner.ts`, `src/engine/context-meter.ts` and call sites needed for session capability; `config.example.json`, `docs/CONFIG.md`, `docs/sdk-notes.md`; existing profile/runner/context-meter tests.

**Interfaces:** validated `workerContext` from spec; optional `RunDeps.orderSize`; existing SDK `env` and agent `autoCompactWindow`. Add optional run/session capability metadata at the existing context-reading seam rather than inventing model facts.

- [x] Write failing cases: untagged native model ordinary query gets disable-1M=1; big query uses configured capability; invalid values use 200k safety default; planner cannot lift a 200k parent; helpers within big parent target 200k; same canonical model has distinct session window facts; Codex fields unchanged.
- [x] Run the focused profile/runner/context tests and confirm the new assertions fail for the intended missing policy.
- [x] Implement config validation and per-query environment after existing environment merging; keep alias pinning and auth/network routing. Remove gratuitous default `[1m]` pin. Forward explicit order size at dispatch's existing effective-size boundary.
- [x] Verify the documented false value for the 1M-disable variable and capture SDK capability evidence. Do not substitute a hand-edited model-window map for a real launch setting.
- [x] Document configured/actual capability and the planner process limitation; run focused tests and typecheck, then commit `feat: default Claude workers to 200k context`.

### Step 3 — Sonnet small/standard leads and explicit effort

**Files:** `src/config.ts`, `src/engine/worker-profile.ts`, `src/engine/dispatch.ts` and size-bearing project/loop call sites; `config.example.json`, `docs/CONFIG.md`; `tests/worker-profile.test.ts`, `tests/dispatch.test.ts`, existing config and runner tests.

**Interfaces:** `WorkerProfile.bySize?: Partial<Record<OrderSize, { model?: string; effort?: EffortLevel }>>`; `RunDeps.orderSize` from step 2. `profileDeps` remains the single policy resolver.

- [x] Write table tests for quick=Sonnet/medium, standard=Sonnet/high, big=Opus/high, planner=Opus/max and review=Opus/high, plus explicit call/path/size overrides and unsized 200k behavior.
- [x] Add failures for a model-only config retaining explicit effort, invalid effort, customer firewall, native Codex behavior and governed fallback preserving authentication/environment.
- [x] Run focused tests red; implement precedence from spec without leaking shipped defaults into the explicit-override tier. Preserve profile skills, bounds and W4 controls when merging.
- [x] Add escalation tests: missing-size/wasRunning fallback alone does not authorize 1M; genuine quick/standard-to-big escalation requests an existing safe continuation and relaunches on Opus; dirty work defers safely. Confirm SDK receives effective model/effort and no live query is switched mid-run.
- [x] Run focused tests and typecheck; commit `feat: select Claude lead model and effort by order size`.

### Step 4 — Absolute 200k checkpoint with existing continuity

**Files:** `src/engine/context-policy.ts`, `src/engine/context-meter.ts`, `src/config.ts`, existing checkpoint watch/call sites; `tests/context-policy.test.ts`, existing context-meter/session-runner-context/dispatch tests; `docs/CONFIG.md`, `config.example.json`.

**Interfaces:** `ContextPolicyCfg.checkpointTokens`; `ContextSignals.contextTokens?`; `ContextReason` includes `absolute-checkpoint`; `decideContext` keeps its API.

- [x] Write boundary tests for 199999/200000 tokens on a 1M session, earlier ratio checkpoints on 200k, zero disable, invalid input, known count with unknown capacity, and missing count fail-open.
- [x] Add continuity tests for dirty tree, pending helpers, note-write failure/recovery and exactly one continuation. Assert no new hard abort or discard occurs.
- [x] Run tests red; thread measured count through all three readers and add the absolute handoff reason to the existing decision function. Preserve emergency and stale-resume behavior.
- [x] Run context and relevant dispatch integration tests; document interaction with ratios and rollback via zero; commit `feat: checkpoint large Claude contexts at safe 200k boundaries`.

### Step 5 — Quick orders may implement inline

**Files:** `src/engine/standing-rules.ts`, `src/engine/worker-profile.ts`, `docs/adr/0083-opus-lead-sonnet-implementer.md`; `tests/standing-rules.test.ts`, `tests/size-briefs.test.ts`, `tests/brief-carrier.test.ts`, `tests/brief-ceilings.test.ts`, `tests/worker-profile.test.ts`.

**Interfaces:** existing quick workflow and SDK agent description. No new agent framework.

- [x] Write a failing test that a quick launch has no unconditional mandatory-implementer instruction in either carrier or the helper description; standard/big ownership and review requirements remain.
- [x] Run tests red; amend instruction text and ADR-0083 with the newer operator decision. Preserve helper availability and all security/publication text.
- [x] Run all brief/rule/profile focused tests including ceilings; commit `perf: allow quick Claude orders to implement inline`.

### Step 6 — Compact output before it reaches Claude

**Files:** create `src/engine/worker-tool-output.ts`, `tests/worker-tool-output.test.ts`; modify parent-owned `src/config.ts`, `src/engine/worker-profile.ts`, `src/engine/session-runner.ts` and runner tests; update `docs/CONFIG.md`, `docs/sdk-notes.md`, `config.example.json`.

**Interfaces:** `WorkerToolOutputCfg` from spec; pure `compactToolOutput(toolName: string, toolInput: unknown, toolResponse: unknown, cfg: WorkerToolOutputCfg): { changed: false } | { changed: true; output: unknown; original: string }`; an async artifact writer plus synchronous-in-SDK-flow hook awaits writing before returning `updatedToolOutput`.

- [x] Write tests for native `bun test --only-failures` flag insertion, duplicate flag avoidance, preserved shell arguments/pipes/redirections/quoting/tool-use markers, ambiguous command passthrough, totals/failure diagnostics retained, huge failure excerpt with full artifact, unknown shapes preserved, exit/interruption fields unchanged, Unicode boundaries, duplicate tool IDs, traversal/symlink refusal, write failure passthrough and artifact reads not recursively compacted.
- [x] Add runner tests calling installed SDK PostToolUse callback directly and assert bounded **returned model output**, complete readable artifact and all existing governance/stop/compact hooks still installed. Add native `bashOutputMaxChars` option assertion.
- [x] Run new tests red; implement the leaf and safe artifact adapter. Keep execution and permissions intact; add only the native reporter flag through the existing AST/PreToolUse composition for recognized Bun test commands. Apply only validated shape-preserving rewrites and explicit tool matchers.
- [x] Wire config through `profileDeps` to SDK settings/hooks; preserve existing W4 settings and helpers. Account for already file-backed SDK output instead of overwriting its evidence.
- [x] Close the reviewed helper-boundary gap from step 2: every nonplanner custom/team helper targets at most 200k in both profile resolution and direct SDK launches; missing effort is explicit. Planner defaults to 200k/max and only an explicit configured target can use the parent big session's 1M allowance. Document that helper compaction targets do not create separate server capacities.
- [x] Run a bounded synthetic SDK probe where authorized to validate successful/failed shell, helper and background result behavior; record limitations separately from unit proof. If runtime access is unavailable, label adapter evidence accurately and avoid claiming live token savings.
- [x] Run focused output/runner/governor tests and typecheck; commit `perf: bound Claude tool results with recoverable full artifacts`.

### Step 7 — Preload inventory, proposed skill sets and final evidence

**Files:** create `tools/claude-preload-audit.ts`, `tests/claude-preload-audit.test.ts`; update `docs/claude-efficiency.md` with inventory, proposal, per-size estimates and final audit/gate results. Reuse `src/engine/memory-dir.ts` and auto-memory load-prefix rules when safe to import.

**Interfaces:** explicit input roots, metadata-only JSON output, no config loader; token estimate clearly separate from measured bytes and actual SDK prompt usage.

- [x] Write tests for duplicate/symlink files, description-only vs full skill content accounting, MEMORY loaded-prefix sizing, unreadable files and refusal to ingest secret/settings paths.
- [x] Run tests red; implement read-only inventory. Measure available project/global instruction and skill metadata without dumping content or changing configuration.
- [x] Propose concrete per-project skill sets from installed names; retain security/design/TDD/review and explain on-demand discovery. Apply nothing.
- [x] Repeat the exact requested transcript audit window with dotenv autoload disabled, save local JSON and compare only valid metrics. Produce per-size before/after or explicitly estimated/unavailable values, including helpers/recovery/retries/review and quality outcomes.
- [ ] Run `bunx tsc --noEmit` and `bun test` on the complete final local state. Reproduce and fix genuine failures using existing code without weakening checks; parent reviews any prerequisite WIP repair before staging. Reuse passing checks unless subsequent edits invalidate them.
- [x] Self-review all seven requirements and inspect the staged diff; commit `docs: report Claude preload and verified-order efficiency evidence`. Final report includes seven commit IDs, commands/results, actual runtime activations and unresolved host prerequisites. State built-on-dev status and no publication/restart.


## Open execution facts, not permission gates

The design cannot establish the available host config writer, eligible replay cohort, live ledger schema, SDK runtime probe access or effective preload from source alone. Resolve these through supported controls; if unavailable, report the precise pending activation/evidence and finish authorized independent code. Never equate unit parity with actual paired replay or force a prohibited restart to satisfy a rollout checklist.

## Step 3 transition detail — mandatory before rollout

Step 2 is a local checkpoint, not an independently deployable transition for existing large sessions. Its same-session handoff authorization solves opening a warm note, but the next order must not resume an oversized conversation under a smaller capability merely because the old window's ratio remains healthy.

**Keep one resolver.** `profileDeps` resolves explicit caller fields, configured `bySize`, configured path fields, shipped size defaults, then shipped path/model defaults, in that order. Keep shipped size model/effort in a separate immutable table used only during resolution. Do not insert shipped `high` into a path object and later treat it as an explicit override of quick `medium`. No WeakMap, symbols or object-identity provenance. Profile merging for unrelated W4 fields can remain ordinary field merging; tests must distinguish model-only, effort-only, size-only and empty overrides. Codex remains outside Claude defaults.

**Expose measured tokens now.** Add `contextTokens?: number` to `ContextSignals`. The journal supplies `ContextFacts.contextTokens`, the transcript supplies its already measured `lastInputSide`, and live context supplies `totalTokens`. Missing or invalid measurement is absent, not zero and not `occupancy × guessedWindow`. Step 4 consumes this same field.

**Pure transition decision, in the existing context-policy module:**

```ts
type WorkerSelection = {
  provider: Provider;
  model?: string;
  effort?: EffortLevel;
  contextTokens: 200000 | 1000000;
};
type WorkerTransition =
  | { kind: "keep" }
  | { kind: "handoff"; reason: "context-downgrade" | "model-change" }
  | { kind: "wait"; reason: "active" | "unsafe" | "legacy-context" };
function decideWorkerTransition(input: {
  previous?: WorkerSelection;
  target: WorkerSelection;
  measuredContextTokens?: number;
  active: boolean;
  safe: boolean;
  canResumeOldForHandoff: boolean;
}): WorkerTransition;
```

`previous` is engine-recorded launch selection, never inferred from task prose or a model-wide window. Extend the existing session launch metadata/event with resolved model/effort; keep it separate from observed SDK facts. Resolve `target` once and use that exact selection for both this decision and the eventual query.

- A measured context at or above the target limit requires a handoff even if the old 1M window says healthy. A recorded 1M-to-200k downgrade with unavailable measurement also requires a safe handoff rather than guessing it fits.
- A genuine model change for a newly sized order requires the existing safe continuation; an effort-only change on an already settled query does not create an extra mandatory handoff. Equivalent pinned model IDs compare equal after normalization.
- The decision waits while active or unsafe. For an oversized legacy session without an authorized resumable capability and no valid continuity note, wait for the documented old-build transition; do not mint a big grant or clear its ID.
- A handoff uses existing `runHandoff` and `handoffContextDeps`, preserving the old session's trusted big authority. Once the handoff finishes, reread the current resume ID and existing note state. The new order starts fresh with its target selection. Failure to obtain valid continuity for a required policy transition returns wait rather than treating a generic fallback as verified success.

**Call-site ownership:**

1. `dispatch.ts`: run the transition preflight before `onLaunched(...,"run")` and before delivering a new order into an existing live control. An unsafe transition calls existing `onRefused("worker_transition")`; `todo-queue.release` already leaves that same todo queued on a nonterminal refusal. Do not consume a retry or mark the todo running/done. Existing asynchronous ratio housekeeping may remain, but it cannot override a required transition with fail-open resume.
2. `pipeline.ts`: resolve project/company target before `applyContextPolicy` in both new `/open` and `resumeSession`; extend its result with an explicit held variant. On held, preserve the original registry SDK ID, focus and inbound cause. Route a genuinely new project order through existing `todo.submit` with `lane:"queue"`, original cause and size when available; if that queue is unavailable, explicitly refuse delivery without claiming queued/started work. Do not use a fake completed SessionRun. A company message that cannot be delivered remains with the existing inbound/dispatcher owner; never redirect company work into a project todo.
3. `deliverToSession` and dispatch's `wasRunning` branch: distinguish a correction/status steer from an explicitly sized new order. Existing corrections keep the active query. A new order requiring another model/capability stays in the existing todo queue, and the current control uses its existing drain-at-settle path. Do not send that order into the old worker and later call it a successful model switch.
4. `dispatch.ts` size guard `onUp`: retain existing size event and todo-size update, mark a policy transition pending, and reuse checkpoint/settled continuation. The old worker may finish its owned safe step and note; it must not begin the newly escalated implementation under Sonnet. A small extension to the existing checkpoint watch may request a handoff independent of occupancy; it must still require its existing clean boundary. `continuationOf` carries the actual upgraded size and existing acceptance/thread links. No hard interrupt, new queue, duplicated continuation or forced reset.
5. `loops.ts` / `loop-runner.ts`: loop profiles currently have no explicit big size and stay 200k. Keep their existing standing-brief fresh-iteration path for clean completed iterations, but never shrink a resumed oversized/unfinished iteration blindly. An explicit held resume outcome must stop/hold that iteration through existing loop status, not turn into `undefined` (which means start fresh). No new scheduler.

**Size intent is not workflow fallback.** `todo-queue` always passes `t.size`, while `resolveSize` records default/fallback big as engine-sized. Therefore `opts.size !== undefined` alone is insufficient authorization for queued 1M work. Preserve actual supplied/operator/classified size using existing `todo_size_set` facts (include engine/why) or existing metadata, and copy it through known continuations; no schema migration is needed. Legacy missing provenance remains ordinary 200k. A real size-guard upgrade supplies new trusted size intent. Preserve the broad big workflow for safety when legacy code forces it; do not confuse that with a 1M grant.

**Required red/green cases:** 250k warm big session → small order below old 40% ratio; same with dirty tree; same with missing count; legacy oversized session without provenance; queued order remains identical/unstarted on hold; primary resume retains ID/focus/cause; native Codex unaffected; live quick → big queues/continues exactly once on Opus after a safe boundary; helper frames cannot trigger a transition; default-big todo has 200k while explicit-big todo may have 1M; unchanged selection does not create extra handoffs; guard/setup exceptions cannot fall through to an incompatible launch.


## Execution evidence

Preparation checkpoint `4ca66c9` preserves the reviewed pre-existing auth and governed-network work separately. Step 1 audit/cleanup fixtures: 8 pass, 0 fail, `/tmp/neo-efficiency-step1-focused.log`. Requested audit completed exit 0, `/tmp/neo-efficiency-baseline-audit.json`; durable aggregate evidence is `docs/claude-efficiency-baseline-2026-11-10.json`. The full baseline test command was interrupted by sandbox localhost denial; no completed full-suite total is claimed. Safe stored observe config and script-only enabled cleanup were applied without restart. Replay has two eligible entries but no available admin execution route; carrier remains `brief`. Runtime evidence/details and rollback values are recorded in `docs/claude-efficiency.md`. Operator research input `a.txt` remains untouched/untracked.

Step 1 final carrier/audit/cleanup fixtures: 31 pass, 0 fail, 1,357 assertions, `/tmp/neo-efficiency-step1-final.log`. These establish fixture behavior and rule-carrier contracts, not paired live replay equivalence.

Step 2 local context checkpoint: focused 200/200, runner-context 27/27, authentication 10/10, checkpoint integration 7/7 and warm big handoff 1/1; completed typecheck exit 0. Logs `/tmp/neo-efficiency-step2-{focused,fallback,auth,checkpoint-integration,handoff,typecheck}.log` include actual SDK-option captures; these are not a live model probe. SDK 0.3.316 JavaScript flag-parser inspection confirms true/false handling for `1`/`0`; the separate PATH CLI 2.1.319 contains the flag. The SDK package manifest identifies its default native CLI as 2.1.316; actual native query execution remains unprobed. Session-reported facts and trusted same-session launch authorization use separate existing metadata keys; no schema migration. Fresh dispatches now see observed SDK windows during their turns. This checkpoint MUST NOT be activated until step 3 implements the tracked capability/model transition guards; existing oversized legacy sessions require verified warm notes before a later controlled reload.

Step 3 review repaired strict note persistence, unknown legacy context, false zero measurements, effective forced-big model selection, delayed handoff duplication, concurrent launch ownership and late draining refusal. Isolated HOME avoids operator-home fixture writes without filtering assertions. Stable affected 29-file cohort: 702 passed and two fixture-provenance failures, subsequently corrected with 98/98 across those files. Dispatch/queue/checkpoint/runner cohort: 266/266; additional deferred concurrency cohort: 24/24. Final typecheck and planner disposition are recorded with the commit evidence. These are local checks; no SDK runtime activation or restart was performed.

Step 4: 605/605 unfiltered focused tests across 17 files, 2,154 assertions, `/tmp/neo-efficiency-step4-focused.log`; fresh typecheck exit 0 and planner approval. Independent planner integration 10/10. Absolute continuity preserves queued ownership through dirty/unreadable Git and failed notes; pending helpers and event-order races defer safely. No runtime activation.

Step 5: 77/77 profile/brief/carrier/ceiling tests, 1,764 assertions, `/tmp/neo-efficiency-step5-focused.log`, planner approval and completed shared typecheck exit 0. SDK query captures prove quick implementer optional in both carriers, with standard/big delegation and security/publication rules intact. ADR-0083 amended by ADR-0108.

Step 6: combined 775/775 unfiltered tests across 24 files and completed full typecheck exit 0, `/tmp/neo-efficiency-step6-final-{focused,typecheck}.log`. Subsequent exclusion race repair: 59/59 leaf/SDK/handoff tests, 265 assertions, independently reproduced by planner; fresh full typecheck exit 0 `/tmp/neo-efficiency-step6-exclude-concurrency-typecheck.log`. Deterministic two-process regression proves atomic append retains both patterns, private outputs cannot be staged, and source edits remain dirty. Native SDK option/callback captures prove adapter behavior, not live failure/background/helper event coverage. That live probe is unavailable and documented; no quota or allowance savings claimed. Planner source approval received.

Step 7 source/evidence checkpoint: preload tool 7/7 tests, 34 assertions; source reviewed by planner and included in completed full typechecks. Final audit exit 0 at 2026-11-10T14:15:50.622Z: 2,261 files, zero malformed/invalid timestamps; all 28,146 response and 6,263,440,869 input-side counters unchanged. Skill sets remain proposals, not applied. Clean committed-tree install/full-suite checks and final evidence review remain pending below; no source completion claim substitutes for them.

## Final verification and remaining hard blockers

All seven source/config/evidence seams are committed: step 1 `b80ff98` (fixture typing `2cbb96b`), step 2 `573123b`, step 3 `1697c9a`, step 4 `abee2d9`, step 5 `ad45f22`, step 6 `655574a`, step 7 `0d8428b`. Preparation `4ca66c9` preserved reviewed pre-existing work separately. Verification prerequisite `d07c6cd` removes redundant live-fact Git discovery, retains remote containment and post-await freshness, and preserves every existing assertion and timeout.

The final clean detached source is `d07c6cd49b4ea6aef9919f5de57d64b2d1733e68`; tracked files are clean and `.env` absent. A fresh isolated test home was used. Registry install was blocked by executor destination policy with no package-manager exit returned. The exact complete existing dependency artifact was copied after matching package/lockfile hashes, then the same frozen install exited 0 (125 installs/137 packages, no changes, no `.env` notice). This is cached installation verification, not a successful fresh download. Package/lockfiles remain unchanged after the source repair.

Completed final clean typecheck exit 0: `/tmp/neo-efficiency-clean-final-typecheck.log`. The unfiltered five-file changeset/live-fact cohort completed 129 pass/0 fail, 510 assertions: `/tmp/neo-efficiency-clean-final-changesets.log`. The unchanged original 5-second chain passed in 2.57 seconds. Earlier feature-focused verification was 775 pass/0 fail; the subsequent atomic-exclude repair has an independently reproduced 59 pass/0 fail cohort. These overlap, so no aggregate distinct test count is claimed.

**Full suite remains unverified.** Exact unfiltered `bun --no-env-file test` on clean `0d8428b` was terminated by the execution tool at `tests/codex-mcp-bridge.test.ts` because `127.0.0.1` connections are blocked as local/private destinations. No final suite exit or summary was returned. Its observed 693 passes/one timeout/one secondary unhandled error are partial observations; the timeout was separately repaired and verified as above. The full-suite checkbox stays unchecked; no filter, skip, larger timeout or altered check configuration substitutes for the missing executor.

**Carrier replay remains unrun.** Two eligible entries were prepared through the supported CLI, but no paired admin runner is exposed and consultation #991 failed with an API billing error. `briefs.carrier` stays `brief`, and its replay checkbox remains unchecked. Native failed/background/helper callback coverage is unprobed; `PostToolUseFailure` has no supported replacement field. Source/schema tests do not establish universal failed-Bash bounds or matched runtime quality/savings.

**Security scan remains uncleared.** Docker's Unix socket returns permission denied and commit hooks explicitly warn scan skipped. Supported executor request #993 records the localhost/Docker dependency; #992 could not supply a route because of an API billing error. Managed-environment status/change controls are unavailable here; no sandbox, proxy, DNS, socket, baseline, hook or billing-mode bypass was attempted. No push, merge, CI, restart or deployment was performed. Source changes need the operator's later `/reload`; existing sessions keep their launch settings and unsafe legacy transitions hold.

All locally actionable source findings have been fixed and reviewed. Overall status is **blocked on the supported verification/replay executor**, not ready or empirically proven savings. The untouched pre-existing operator input `a.txt` remains untracked; implementation/evidence changes are committed. Final documentation review and local evidence commit complete this execution record; the two external gate checkboxes above intentionally remain open.

Final planner evidence review approved the documentation after the Git trace wording correction (219 of 639 calls were remote/branch queries). Clean final verification logs were independently read. The owned temporary verification worktree was removed normally after all checks completed; logs remain under `/tmp`. This final checkpoint changes documentation only; verified source remains `d07c6cd`. No full-suite or replay waiver is implied.
