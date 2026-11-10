# Neo Claude usage findings and improvement plan

Research date: 2026-11-08. **The first priority is reducing repeated context and unnecessary model calls. Caching is already working well.** Keep the strong models, acceptance criteria, tests, security checks and final verification while changing how much old material each request carries.

The operator subsequently requested an explicit choice between subscription and API-credit authentication.
That separate implementation is described in [CONFIG.md](CONFIG.md#claude-subscription-and-api-credits)
and [ADR-0107](adr/0107-claude-subscription-and-api-credits-are-explicit-authentication-modes.md).
Changing the billing source does not itself reduce tokens per completed task.

## What the local evidence shows

The read-only audit covers 2026-11-01 21:16:51 UTC through 2026-11-08 21:19:17 UTC. It inspected 2,233 Claude transcript files and counted **27,148 unique model responses**, deduplicating streamed blocks and copies of the same response across transcripts. No malformed lines or invalid assistant timestamps were found.

These are all available local Claude Code transcripts, including direct CLI use as well as Neo SDK use. They are **input traffic**, not weekly allowance percentages, and exclude output/reasoning tokens. Local deletion or compaction can remove evidence. They establish where repeated input occurs, not the exact share of the subscription each feature consumed.

| Measure | Main conversations | Helper agents | Combined |
|---|---:|---:|---:|
| Unique responses | 8,773 | 18,375 | 27,148 |
| Input traffic including cache | 2.917 billion | 3.160 billion | 6.078 billion |
| Input served from cache | 98.98% | 96.82% | 97.86% |
| Median context per response | 256,865 | 132,249 | 154,456 |
| 90th percentile context | 716,341 | 355,249 | 489,255 |
| Input traffic at context ≥200k | 85.48% | 55.08% | 69.67% |
| Cache writes | 29.76 million | 100.40 million | 130.16 million |

All observed main-conversation cache writes used the one-hour lifetime; all helper writes used five minutes. Helpers represent **52.0% of input traffic**, which is a reason to examine their briefs and duplication, not evidence that every helper is wasteful. Opus represents 75.8% of input traffic, Sonnet 24.1%. Models have different costs; these are not allowance shares.

The Neo project directory accounts for 40.3% of this input traffic, eticket-v3 32.1%, and waselni 10.7%. Start comparisons on Neo, where the implementation and tests are under our control.

**Do not use today's journal as a Claude weekly baseline.** The `spend` journal starts on November 8 at 16:09 UTC. At inspection, every nonzero row was Codex; the runtime provider override was `codex`, despite Claude being the configured default provider. The provider field must be included in future comparisons. Old `dispatch_end` figures also have known resumed-total problems documented in [metrics.md](metrics.md).

## Why Neo carries so much context

The source and configuration explain several contributors:

1. The configured worker is `claude-opus-5-5[1m]`. The policy's sweet spot is 40%, checkpoint 60% and emergency 90%. On a 1M window those are **400k, 600k and 900k tokens**. A large available window does not make repeated reads cheap. See [context-policy.ts](../src/engine/context-policy.ts) and [config.ts](../src/config.ts).
2. Handoffs normally wait for a clean worktree. The last seven days contain **36 deferred handoff events**, including seven stale resumes; these events are deduplicated and do not count every blocked attempt. This protects unfinished work, but also lets oversized contexts persist. Preserve that safety property while introducing better checkpoints.
3. The lead delegates each implementation step to Sonnet, and then verifies it. This is an intentional quality/cost policy in ADR-0083. It also means both workers can repeatedly read overlapping files. The audit shows the traffic, but does not prove which delegations were unnecessary. See [standing-rules.ts](../src/engine/standing-rules.ts).
4. `briefs.carrier` is still its default, `brief`. Stable rules can therefore be appended again on resumed dispatches and loop iterations. The existing `system` carrier already addresses this behind an opt-in switch; reuse it. See [ADR-0091](adr/0091-the-standing-rules-ride-in-the-cached-system-prompt-and-the-brief-carries-the-order.md).
5. Global Claude settings select Opus with `xhigh` effort; ordinary worker profiles leave effort unset. The explicit planner default is Opus/max. Unset effort can inherit expensive ambient settings; confirm the effective setting at launch before comparing workloads. Company routing already has an explicit low-effort profile.
6. The SDK loads user/project settings and all discovered skills. That preserves required workflows and hooks. It deserves a startup-context audit, but disabling plugins blindly would discard useful behavior. Neo's CLAUDE.md is 217 lines; trimming its 17 lines above the suggested 200 is a smaller opportunity than the hundreds of thousands of context tokens above.
7. The 600-character tool-result preview in `session-runner.ts` limits what the operator sees. The SDK still sends the full tool result to the model. Short console messages therefore do not prove that the model context is short.

## Checking the advice in a.txt

**The cache advice largely matches the current Claude Code documentation.** Included subscription usage normally gives main Agent SDK conversations a one-hour cache lifetime, while subagents normally get five minutes. Model or effort changes can invalidate the prefix. Compaction after the cache expires must process the old history; a fresh session with an existing handoff avoids that summarization request. An hour is a cache lifetime, not a mandatory deadline for discarding every session. [Claude Code caching documentation](https://code.claude.com/docs/en/prompt-caching).

**The supplied API page describes a different control surface.** Messages API callers opt into cache breakpoints; the Agent SDK already handles caching. Stable content must precede changing content. API five-minute writes cost 1.25× base input, one-hour writes 2×, and reads use a discounted rate that varies by model. Those prices do not specify a conversion to Max weekly allowance. Do not add API-style `cache_control` to SDK query options. Prompt caching alone is no reason to change billing; the operator's explicit billing choice is independent. [Prompt caching reference](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

**MCP overhead has improved, but has not disappeared.** Tool search defers schemas; returned logs, search results and files still enter context. Filter and paginate data at the tool boundary, with a way to retrieve omitted detail. [Agent SDK MCP documentation](https://code.claude.com/docs/en/agent-sdk/mcp), [Anthropic on processing tool data in code](https://www.anthropic.com/research/code-execution-with-mcp).

**Short handoffs are useful only if they retain the facts needed to continue correctly.** Keep the goal, acceptance criteria, progress, changed paths, verification evidence, decisions, failed approaches, blockers and next action. Anthropic's long-running-agent harness uses durable progress artifacts to bridge sessions. [Long-running agent harnesses](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents).

## Changes in priority order

### 1. Remove AI from mechanical maintenance

`disk-cleanup` is scheduled hourly and asks a model only to execute the installed deterministic cleanup tool and copy its report. The cleanup tool itself owns Tier A decisions, locking and Tier B candidate IDs. Run that tool directly through Neo's existing script-only loop path, preserving its initial `check`, hourly schedule and error reporting. Keep Tier B deletion outside this loop.

A disabled replacement is prepared at [disk-cleanup-script.example.json](loops/disk-cleanup-script.example.json). Tests use an isolated fake tool to prove: already met → quiet skip; needs work → run and report; check fault → propagate without cleanup. The report starts with the full Tier B candidate-file path in case the loop output cap truncates a long report. `gateTimeoutMs: 0` preserves an uninterrupted cleanup run. Review host-specific paths and activate through the supported loop-update path when ready; it has not been applied to the live loop.

This conversion removes **all model calls from this maintenance wrapper**. It does not establish a percentage saving for the whole subscription. Waiting-sweep contains actual evidence judgments and should retain AI only when its deterministic candidate check finds changed evidence. Security scanning can run as code; triage of new findings can still use a model. `error-sweep` and `docs-audit` already have script-only implementations: reuse them.

### 2. Reduce context at safe task boundaries

Keep the 1M capability for tasks that need it. Add configurable **absolute token thresholds**, combined with the existing ratios, so a future larger model window cannot silently make the operating context larger. Pilot a 150k advisory boundary and a 200k checkpoint on Neo; these are experiment settings, not established optimal values or hard mid-edit aborts.

At a completed step, produce a compact handoff while the session is warm, finish or safely preserve its owned edits, then start the next task with the handoff, relevant project memory and file paths. A target of roughly 2–4k handoff tokens is an experiment; correctness and recovery take precedence. Preserve the existing fallback and continuity checks.

For a cold resume, prefer an already valid handoff. The current handoff implementation resumes the large session to ask it for a note, so simply renaming cold compaction as a handoff does not avoid rereading it. If no valid note exists, recover from recorded facts or pay for the recovery explicitly; never discard unfinished decisions silently. Do not issue keep-alive model calls solely to preserve a cache.

### 3. Reduce duplicated helper work

Keep Opus planning/review and Sonnet implementation as the initial baseline. Give each helper one complete, bounded change with explicit file ownership, acceptance criteria and focused checks. Supply paths and decisions rather than copies of files or parent history. Return findings and validation evidence rather than full logs.

The lead should inspect the diff and material risks, then perform final integration verification. Avoid rerunning an unchanged full suite after every helper return; repeat it when changes or failures justify it. Preserve every required test and security gate. Route verbose operations into a helper only when the isolation is useful. Current quick orders already skip the planner; preserve that size distinction. Any relaxation of mandatory implementer delegation is a policy change to evaluate separately, not an automatic token-saving assumption.

Keep the scope tied to the operator's requested outcome. `PLAN_RULE` currently calls for ambitious plans covering every feature the domain needs; that can invite extra work. A useful next policy amendment would require complete acceptance criteria for the requested change while placing unrelated features and speculative redesigns outside the task. For large changes, check whether the final planner review and `requesting-code-review` duplicate the same review; preserve meaningful independent verification rather than mechanically repeating it.

### 4. Compare the existing cached rules carrier

Replay the same representative tasks with `briefs.carrier: "brief"` and `"system"`, using the existing W4 replay machinery. The system mode removes repeated rule copies and isolates dynamic prompt sections. Require the same governing rules and verified outcomes. Expect a fresh-prefix cost when changing modes; do not toggle it back and forth in ongoing sessions.

The switch remains off in this task, as ADR-0091 requires a replay comparison before activation. It is probably useful, but the measured 257k median main context makes it a smaller lever than session lifecycle.

### 5. Tune effort and helper cache lifetime after measurement

Choose model and effort at task launch and keep them stable within the session. Retain maximum-depth planning/review where the risk justifies it. Compare a lower explicit effort on mechanical coordination or reporting only after the unnecessary model wrappers have been removed. Do not lower all code-writing model profiles.

Test `workers.<path>.subagentCacheTtl: "1h"` only for helpers with demonstrated reuse after five minutes and within one hour. Our helpers already have a 96.8% cache-read share; longer-lived writes could increase costs without solving their large-context problem. Concurrency controls limit bursts; they do not, by themselves, reduce total work.

### 6. Protect interactive headroom

The existing `spend.windowGuard` defaults to `off`. Evaluate `observe`, then `enforce` with the existing `subscriptionInteractiveReservePct`; preserve interactive access and the provider firewall. This spreads scheduled work and protects headroom; it does not make the same completed work consume fewer tokens. It also cannot reserve the same percentage of the *week* without an explicit weekly pacing policy.

## How to prove the savings preserve quality

Use matched tasks grouped by size and risk. Change one policy at a time. For every task, include the lead, helpers, judges, handoffs, retries and verification in the accounting. Preserve the same model baseline initially.

Record provider, actual model and effort, fresh versus resumed start, context at each request, cache reads/writes by lifetime, model calls, verified outcome, corrective work, operator interventions and elapsed time. Separate five-hour and seven-day reported utilization from token traffic.

The SDK result's `modelUsage` includes helper usage; `usage` excludes helpers. Resumed totals require differencing, and repeated assistant blocks require deduplication. Streamed assistant output counts can be placeholders, so the new transcript audit intentionally reports only input traffic. [Agent SDK usage accounting](https://code.claude.com/docs/en/agent-sdk/cost-tracking).

Aim for a materially lower **total token count per verified solved task**, with unchanged acceptance tests and no increase in failures, reopenings, interventions or handoff recovery work. A 30% reduction can be a pilot target, not a prediction. Reject or revise any change that reduces tokens by abandoning work or weakens correctness. Anthropic likewise recommends selecting relevant context rather than retaining every available token. [Context engineering guidance](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents).

## Artifacts and validation

The repeatable read-only command is:

```sh
bun tools/claude-token-audit.ts --since 2026-11-01T21:16:51.453Z --json
```

It retains counters and model/project metadata, streams the known transcript locations, and emits no conversation or tool-result contents. It makes no SDK calls and does not change transcripts. A missing or unreadable file is an error, while malformed records are counted explicitly. Its full-host result reproduced the independent Python audit exactly for the measured window.

At the research-only baseline, six focused tests passed for the audit and disabled cleanup replacement. The repository typecheck reported pre-existing errors in `src/engine/session-runner.ts` and `tests/session-runner.test.ts`; its diagnostic output was byte-identical to the baseline captured before these additions. That full suite ran 7,796 tests: 7,772 passed, 18 skipped, six failed, with one additional error. Failures were in the existing dispatch spin monitor, read-only Codex MCP lane, and console browser tests. This is the historical baseline, not the later billing-mode implementation's validation result. Existing staged implementation changes were preserved.

No running configuration, loop definition in the ledger, global Claude settings, publication or deployment was changed. The efficiency policy changes above remain a staged implementation plan; this task delivers measured findings, a reusable audit and a tested mechanical-loop replacement for review.

## November 10 implementation baseline (step 1)

The authorized fresh window is **2026-11-06 00:00:00 UTC through 2026-11-10 12:21:38.485 UTC**. The read-only audit completed successfully across 2,259 locally present transcript files, with zero malformed lines and zero invalid assistant timestamps. Durable aggregate counters and coverage limits are retained in [claude-efficiency-baseline-2026-11-10.json](claude-efficiency-baseline-2026-11-10.json); conversation text, tool contents, response IDs and transcript paths are excluded. The raw local audit and summary are `/tmp/neo-efficiency-baseline-audit.json` and `/tmp/neo-efficiency-baseline-summary.json`.

The requested audit command was run with Bun's dotenv autoload disabled:

```sh
bun --no-env-file tools/claude-token-audit.ts --since 2026-11-06T00:00:00Z --json
```

| Measure | Main conversations | Helper agents | Combined |
|---|---:|---:|---:|
| Unique responses | 8,944 | 19,202 | 28,146 |
| Input traffic including cache | 3,011,961,782 | 3,251,479,087 | 6,263,440,869 |
| Input served from cache | 98.41% | 96.82% | 97.59% |
| Median context per response | 256,738 | 129,881 | 150,393 |
| 90th percentile context | 734,492 | 350,764 | 498,915 |
| Input traffic at context ≥200k | 85.55% | 54.39% | 69.37% |
| Cache writes | 47,826,752 | 103,338,763 | 151,165,515 |

This includes local direct CLI and SDK work; the transcript counters do not distinguish subscription from API-credit authentication. The audit excludes output/reasoning, deleted or remote transcripts and unrecognized layouts. Main/helper attribution uses the first observed origin for a deduplicated response; fork copies do not add traffic. It cannot establish per-order completion quality or subscription allowance savings. The November 8 and November 10 windows differ; their totals are not a before/after comparison. A later cumulative scan also cannot establish causal savings by subtracting totals.

The checkout at baseline was `679efd73ca69023302e2f2e4019068e8860af3eb` with pre-existing staged and unstaged authentication, routing and console work. The source/evidence worker changes only its assigned evidence and fixture files; parent-owned staging must review individual hunks and preserve unrelated WIP. This is not a clean-commit workload experiment.

The existing cleanup gate already handles failures correctly. Added fixture assertions verify that a check exit of 1 runs the fake Tier A tool, its Tier B artifact path is the first output line, and a cleanup failure preserves its nonzero exit status and stderr. Clean checks stay quiet; check faults never invoke cleanup. No implementation correction was needed and no failing implementation test is claimed. The source template remains disabled, hourly, script-only and without a gate timeout. Tests execute only an isolated fake kit, never host cleanup.

An isolated store fixture also exercises the supported `createLoop`/`updateLoop` path: replacing an enabled AI cleanup definition clears its old prompt, persists the exact script gate with unlimited timeout, preserves the hourly trigger and stored observe state, and resolves to an enabled script-only definition. The CLI host copy must omit the template's `observe:false` field: CRUD rejects that explicit value under the operator go-live policy, while omission preserves the stored setting. This is a replacement, not a merge retaining the old AI prompt.

Focused verification: `bun --no-env-file test tests/claude-token-audit.test.ts tests/disk-cleanup-script.test.ts` passed **8 tests, 51 assertions**, with zero failures; output is `/tmp/neo-efficiency-step1-focused.log`. This focused result does not supersede the parent-owned full-suite/typecheck baseline or final integration gates.

At the historical step-1 source review, host activation evidence was still pending. The later safe-control execution section records the supported loop update and stored `spend.windowGuard=observe` patch; effective spend observation still needs `/reload`. Representative paired carrier replay remains unavailable. `tools/replay.ts` supplies cohort/report operations; it does not run batches. Until supported paired replay demonstrates verified outcome parity, ADR-0091 leaves `briefs.carrier=brief`. Source fixtures are not runtime activation evidence.

The initial preload metadata artifact was inspected only as aggregate file metadata and is summarized in the durable baseline. It counts full manifest bodies, including potentially repeated cached plugin versions; it does not measure skill-description preload or actual SDK prompt tokens. Skill sets and MEMORY changes remain proposals. Matched per-size token savings, verified outcomes, interventions and elapsed-time comparisons are **unavailable**, pending the later implementation and eligible matched runs. No after-saving percentage is claimed.


## #1298 safe-control execution (2026-11-10)

The existing auth/network work was reviewed and checkpointed separately in `4ca66c9`; it is not an efficiency saving. Baseline typecheck passed. Exact full tests were interrupted by the executor blocking a localhost fixture; the partial 2,077 observed passes and nine failures are not completed-suite totals. Seven failures have read-only-home/cache evidence; one Codex follow-up timeout remains unclassified. Full green verification still requires a capable test executor.

Stored this host's `spend.windowGuard=observe` through an opaque atomic targeted configuration update, preserving unrelated values and file ownership/mode. Only the safe enum was printed; no `.env` or credential content was inspected. The code's shipped default remains `off`; the example now shows the requested rollout. The existing process loads config once, so effective observation requires the operator's later `/reload`; no restart was performed.

Converted the existing enabled `disk-cleanup` definition through `bun --no-env-file tools/create-loop.ts /tmp/neo-efficiency-disk-cleanup-active.json --update --ledger /home/neo/data/ledger.db`. The host copy enables the definition and omits the example's `observe:false`, which CRUD correctly reserves for the operator live control. Verified schema 27 before/after, exact reviewed `["sh","-c",gateCommand]`, hourly interval, empty AI prompt, unlimited gate timeout and no disabled-state override. Installed cleanup source hash matches the reviewed repository tool. The scheduler reads definitions on each tick; no model wrapper remains in this definition. No cleanup was forced as a test, and Tier B deletion was not enabled.

Prepared replay cohort `efficiency-carrier-2026-11-10` through the existing replay CLI. Of 30 completed Neo candidates, two met recorded verdict/policy requirements; 23 lacked a recorded verdict and five lacked policy. No paired batch was run: replay is disabled and the supported admin runner is not exposed here. Resource consultation #991 could not answer because its configured API credit balance was too low; no billing mode was changed. Carrier stays `brief`, and `system` must remain off until representative paired verdicts match. This preserves ADR-0091 instead of treating missing evidence as a pass.

A later executor probe successfully bound `127.0.0.1` on an ephemeral port. Focused verification can now use an isolated writable `HOME=/tmp/neo-efficiency-test-home` without filtering the protected-home fixtures. This supersedes the initial localhost limitation for subsequent checks, not the recorded interrupted baseline. Docker is installed, but `docker info --format '{{.ServerVersion}}'` reports permission denied connecting to `unix:///var/run/docker.sock`. Security commit hooks warn that scanning was skipped; a successful commit is not scanner clearance. Supported-executor consultation #992 also returned `api: billing_error — Credit balance is too low`; no callable host executor was supplied. No socket permissions, sandbox restrictions, hooks or security baselines were changed.

## Preload inventory and proposed project sets

The read-only `tools/claude-preload-audit.ts` inventory distinguishes metadata from bodies. At the November 10 inventory, discovered user and cached plugin skill manifests contained **62,323 bytes of name/description metadata**, approximately **15,635 tokens** using a character/4 heuristic. Their full bodies contained **1,622,997 bytes**, approximately 402,516 heuristic tokens, available on demand. Cached plugin versions can repeat a skill: these totals are neither an enabled-plugin list nor proof of SDK preload. Symlinks, settings, credentials and linked memory notes were not read. The local artifact is `/tmp/neo-efficiency-preload-final.json`.

| Explicitly inspected material | Bytes | Lines | Heuristic tokens |
|---|---:|---:|---:|
| Global and Neo instructions | 16,180 | 229 | 4,021 |
| Neo MEMORY loaded prefix | 19,839 | 148 | 4,907 |
| Discovered skill name/description metadata | 62,323 | 349 | 15,635 |

MEMORY fits the engine defaults of 200 lines and 25,000 bytes; this inventory does not prove the running SDK's effective settings. Instructions and MEMORY total roughly 8,928 heuristic tokens. The larger 1.62 MB of on-demand skill bodies must not be added to that startup estimate. Effective SDK prompt measurement remains unavailable.

Proposals only; **no skills, plugins, settings sources or MEMORY were changed**:

- **Neo engine:** brainstorming, domain-modeling, codebase-design, systematic-debugging, writing-plans, test-driven-development, verification-before-completion, requesting-code-review, receiving-code-review and secrets-management. The selected descriptions total 1,858 bytes, approximately 468 heuristic tokens.
- **Frontend projects such as eticket-v3:** the engine set plus frontend-design, responsive-design, accessibility-compliance and web-component-design: 2,882 bytes, approximately 725 heuristic tokens.
- **Operations work:** the engine set plus deployment-pipeline-design, github-actions-templates, incident-runbook-templates and connectivity-triage: 3,344 bytes, approximately 840 heuristic tokens.

These use the largest discovered representative description for each name. Compare them only as inventory scenarios, not measured savings from disabling plugins. Keep mandatory security review and existing hooks; discover specialized payment, auth, upload, database or release skills on demand when the work needs them. A future separately authorized skill-set implementation must preserve those requirements and confirm actual supported SDK discovery behavior.

## Per-size input-cost scenarios

The requested audit rerun completed with exit 0 at **2026-11-10 14:15:50.622 UTC**, inspecting 2,261 files with zero malformed lines or invalid timestamps. Its 28,146 unique responses and 6,263,440,869 input-side tokens are identical to the baseline; two additional files added no counted response. Main/helper totals, medians, model shares and cache counters also match. See [the durable after-audit aggregate](claude-efficiency-after-2026-11-10.json). These local changes have not been activated for audited Claude work, so this establishes **no measured before/after saving**. It also supplies no matched quality verdicts.

Matched verified-order costs are unavailable. The following is an **illustrative input-traffic budget**, including cached input, not a forecast, measured saving, dollar quote or conversion to subscription allowance. It assumes the same accepted outcome and verification requirements. Context means the average input-side tokens per model response; fewer calls are not assumed except removing the mandatory quick implementer. Output/reasoning cost and model-specific cache prices remain unmeasured.

| Size | Assumed calls, before → after | Before input | After input |
|---|---|---:|---:|
| Quick | Lead 4 at 250k → 60k; implementer 4 at 130k → none; final review 2 at 150k → 100k | 1.82M | 0.44M |
| Standard | Lead 8 at 250k → 90k; implementer 8 at 130k → 80k; review 2 at 150k unchanged; handoff 1 at 250k → 200k; retry/recovery 2 at 130k → 80k | 3.85M | 2.02M |
| Big | Lead 16 at 400k → 140k; implementer 16 at 130k → 80k; planner/review 8 at 200k → 180k; handoffs 2 at 400k → 3 at 200k; retry/recovery 4 at 130k → 80k | 11.40M | 5.88M |

Quick/standard leads use Sonnet under the new defaults; big leads, planner and final review use Opus. The table counts all those inputs equally and deliberately does not infer their allowance weights. The big scenario includes an extra handoff, since earlier checkpoints can add calls. Actual calls, context, retries and recovery may differ substantially. A rejected outcome has no verified-task denominator and cannot count as a saving. Future matched cohorts must report verified-ready outcomes, failures/reopens, operator interventions and elapsed time alongside total lead/helper/handoff/retry/verification tokens. No measured per-size savings are claimed here.

## Local implementation and activation

The seven logical steps are separate local checkpoints on `dev`:

| Step | Checkpoint | Result |
|---|---|---|
| 1 | `b80ff98` (fixture typing follow-up `2cbb96b`) | Baseline evidence, stored observe guard and script-only cleanup; carrier remains `brief` pending paired replay. |
| 2 | `573123b` | Ordinary query capability 200k; trusted big capability and planner target configurable. |
| 3 | `1697c9a` | Sonnet quick/standard, Opus big/review/planner; explicit effort and safe transitions. |
| 4 | `abee2d9` | Absolute measured 200k checkpoint with warm durable continuity, dirty-work and helper protection. |
| 5 | `ad45f22` | Quick implementer optional in both carriers; ADR-0083 amended. |
| 6 | `655574a` | Actual SDK output limits, failures-only native Bun reporting and private recoverable artifacts; shared atomic local exclusion. |
| 7 | `0d8428b` | Preload audit, proposed skill sets and explicitly estimated per-size costs. |

Preparation checkpoint `4ca66c9` preserved reviewed pre-existing authentication/network work separately. All profile choices remain configurable; explicit configured model/effort overrides retain documented precedence. Every nonplanner helper has a compaction target at most 200k, including team/custom definitions and direct SDK callers; this is not an independent server capacity under a big parent's process-wide 1M allowance.

The operator's later **`/reload`** is needed for code, query defaults, output hooks and stored spend observation to run. New queries receive the settings; active queries retain their original launch choice. Existing large/unknown legacy sessions must finish a safe handoff with a valid durable note before a smaller or different worker resumes them; an unverifiable transition holds its existing session and queued order. The script-only cleanup definition is already stored through supported CRUD and is reread by the scheduler; no cleanup was forced as verification. No skills/MEMORY changes, publication, merge, restart or deployment were performed for this order.

Focused source checks are not a substitute for full verification. Paired live carrier verdicts and complete failed/background/helper callback coverage remain unavailable; no runtime savings are claimed. Docker scanner clearance remains unavailable because of the executor socket restriction described above.

## Final verification: implementation built, full gate blocked

Verification used a clean detached worktree at `0d8428b`, with `.env` absent and a fresh isolated test home. The initial registry installation was stopped by the executor's local/private destination policy; it returned no package-manager exit code. Package and lockfile hashes matched the main checkout, so its complete existing dependency artifact was copied into the worktree. The **same frozen install then exited 0**, checking 125 installs across 137 packages without changes or an `.env` notice. This was cached installation verification, not a successful fresh registry download. Logs: `/tmp/neo-efficiency-clean-install.log` and `/tmp/neo-efficiency-clean-install-offline.log`.

The clean full typecheck passed. Exact unfiltered `bun --no-env-file test` was terminated by the executor at `tests/codex-mcp-bridge.test.ts`: connections to `127.0.0.1` were rejected as local/private destinations. It produced **no completed suite exit or summary**. The observed 693 passes, one changeset timeout and one secondary unhandled error are partial observations, never a full-suite total. Log: `/tmp/neo-efficiency-clean-tests.log`. A successful bind probe did not establish permission to make fixture connections.

The changeset timeout was independently reproducible. Tracing found 639 Git subprocesses, including repeated unnecessary remote/branch discovery; only three were new common-directory reads. Local repair `d07c6cd` skips discovery only when the existing pure selector proves it irrelevant and re-reads facts after awaited discovery. Remote-source containment remains checked, without persistent caching. The original chain and its five-second deadline are unchanged. On clean committed source `d07c6cd49b4ea6aef9919f5de57d64b2d1733e68`, the repaired five-file cohort passed **129 tests, 510 assertions**; the original chain took 2.57 seconds, full typecheck passed, and planner source review approved it. Logs: `/tmp/neo-efficiency-clean-final-{typecheck,changesets}.log`. No assertion, timeout, check configuration or security baseline was weakened. The known-blocked whole suite was not presented as passing or repeatedly retried without an executor-policy change.

The seven feature checkpoints also have a 775-test focused cohort and an independent 59-test artifact/SDK/handoff review, including concurrent exclusion writers. These overlap and must not be summed as a distinct test count. They establish source contracts, not a passing full suite or live quality parity. SDK 0.3.316 launches native CLI 2.1.316; the separately installed PATH CLI is 2.1.319. The native binary's ordinary failed-Bash hook routing could not be established from shipped readable code. A result delivered solely via `PostToolUseFailure` cannot be replaced by the currently supported hook output; universal failed-command bounds remain unverified.

**Remaining external dependencies:** a supported executor permitting localhost fixtures and the pinned Docker scanner, plus a supported paired-replay admin route. Capability request **#993** records the exact dependency; prior resource consultations #991/#992 returned an API billing error. The managed-environment status/change tools are not exposed in this session and command escalation is unavailable. No proxy, DNS, socket permission, sandbox, security hook or billing mode was changed to evade these restrictions. Carrier remains `brief`; matched runtime savings and quality outcomes remain unmeasured. No push, merge, restart or deployment was performed. Pre-existing operator research input `a.txt` remains untouched and untracked.
