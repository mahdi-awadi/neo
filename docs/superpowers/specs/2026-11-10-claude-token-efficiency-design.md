# Claude tokens per verified order — design

Date: 2026-11-10. Status: authorized scope, implementation design. ADR: `docs/adr/0108-claude-efficiency-is-measured-per-verified-order.md`.

## Intent and boundaries

Reduce Claude **subscription** tokens per verified solved order without reducing completion quality. Deliver seven logical commits on `dev`; preserve all existing authentication, network-routing and console work in progress. No push, merge, remote workflow, restart, deployment, other-project write, `.env` read, secret read, live-config dump or manual loop SQL. Existing skill/MEMORY selection is measured and proposed only. No new product UI is required.

Reuse the language and invariants in `CONTEXT.md`: order size, worker, session, handoff, checkpoint, verified outcome, spend entry and window guard. Engine decisions remain deterministic. Source/customer fences, publication gates, acceptance criteria, security checks, independent review requirements and full final validation remain intact.

## Evidence before policy

Read `CLAUDE.md`, root project context and `docs/claude-efficiency.md` before changing policy. Relevant prior work: MVP phases 1–3; world-class W4; ADR-0083; ADR-0090/0091; context policy and meter; worker profiles; SDK notes. Do not index or inspect secrets to perform this work.

The November 8 audit reports 97.86% cached input, median main context 256,865, and helpers accounting for 52.0% of input traffic. It includes direct CLI and SDK transcripts and excludes output/reasoning tokens. Its period differs from this order. Run the requested fresh audit before and after:

```sh
bun tools/claude-token-audit.ts --since 2026-11-06T00:00:00Z --json
```

Store local audit JSON and validation logs outside tracked source. Run Bun without automatic `.env` loading; use the supported `--no-env-file` runtime option where needed and document that operational addition to the requested command. Never invoke `loadConfig()` on a credential-bearing folder solely to inspect policy. Record cutoff time, commit, malformed/missing data and workload mix. The before/after audit is cumulative: subtracting its aggregate totals is not a matched experiment.

## 1. Safe runtime activation and carrier experiment

- Set only `spend.windowGuard` to `observe` through an existing supported field writer or host control. Do not enable enforcement. The parent may use its explicitly authorized narrow opaque atomic JSON patch if no writer exists: validate only allowlisted target fields, preserve all other data, retain a private rollback copy, do not print config contents and do not load `.env`. Report a stored-on-disk change separately from effective daemon state; no restart is allowed. If safe access remains unavailable, record the pending action and continue independent source work.
- Derive an enabled host input from `docs/loops/disk-cleanup-script.example.json` and apply with `tools/create-loop.ts --update`, using the actual supported ledger path. Preserve interval 60 minutes, check-before-clean, unlimited gate duration, Tier B listing and deterministic lock behavior. Keep the checked-in example disabled. Verify the installed kit exists without running a destructive probe. Do not invent an update path for built-in loops: verify how the current definition is resolved.
- Run representative **paired** W4 replay cohorts with only the carrier changed. Same starting commit, frozen verification policy, acceptance, models, effort and size; compare per-order verdict, total tokens, interventions and elapsed time. Missing verdicts, unavailable verification, skips or incomplete handoffs are not passing results.
- Existing `tools/replay.ts` authors cohorts/reports; batches run via the admin `/replay run` surface with `replay.enabled`. Do not fabricate a CLI run command or circumvent admin gates. If the running host lacks the required build/schema or supported route, leave `briefs.carrier=brief` and report why.
- Activate `system` only if representative paired results preserve verdicts and quality and support the expected token benefit. Do not toggle live sessions repeatedly. Preserve historical reports and a rollback value. No daemon restart is permitted; report stored, effective and restart-gated settings separately.

## 2. Context capability at launch

Add a small validated policy at the existing worker-profile seam: `workerContext: { defaultTokens: 200000, bigTokens: 1000000, plannerTokens: 200000 }`. Allowed capability choices are 200,000 and 1,000,000. Ordinary/unknown-size work defaults to 200k; only an explicit big order may select `bigTokens=1000000`. Planner defaults to 200k and may be configured for 1M when its containing big query permits it. The implementer stays at a 200k auto-compact target inside a larger parent.

For an ordinary Claude query set `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` after merging ambient and profile environment. For a big 1M query use the documented disabling value (verify false/zero handling) so ambient settings cannot silently retain a smaller window. Keep pinned model IDs without a gratuitous `[1m]` default; explicit long-context aliases continue working on allowed paths. Do not mutate global settings.

Removing `[1m]` is insufficient for Opus/Sonnet native 1M models. Do not set `contextPolicy.windowTokensByModel` to 200k as a substitute for actual launch behavior. SDK context facts and effective context governance must agree. Since reported canonical model IDs can omit `[1m]`, do not let one session's window silently redefine a different-capability session's window: retain run/session capability when choosing the context-policy denominator.

`AgentDefinition` has no per-agent environment. Use its documented `autoCompactWindow` for a smaller planner/implementer target within a permitted parent; never claim this can lift a parent-wide 200k restriction. Configured 1M planner on a 200k parent remains limited to 200k and must be reported, or rejected clearly at launch; it must not quietly upgrade a quick/standard parent.

Tests cover ambient override, invalid config, tagged aliases, ordinary/big/unknown size, concurrent sessions with the same canonical model and different windows, and Claude/Codex/provider-fallback isolation. Confirm settings through the actual SDK option seam; distinguish a unit assertion from a runtime probe.

## 3. Size-based model and explicit effort

Extend `WorkerProfile` with `bySize?: Partial<Record<OrderSize, { model?: string; effort?: EffortLevel }>>`; thread an optional `orderSize` through `RunDeps` to `profileDeps`. Dispatch supplies the justified order size after existing size guards, and distinguishes an explicit/classified big order from the legacy missing-size or `wasRunning` fallback to big. A legacy fallback alone must not grant 1M; otherwise most ordinary work remains oversized. Unknown size remains an ordinary 200k profile; do not add AI classification to the engine.

Defaults for size-bearing dispatch/project/loop profiles:

| Role/size | Model | Effort | Context |
|---|---|---|---|
| quick lead | pinned Sonnet | medium | 200k |
| standard lead | pinned Sonnet | high | 200k |
| big lead | pinned Opus | high | configured big capability |
| planner/final planner review | pinned Opus | max | configured planner target, bounded by parent |
| verification review profile | pinned Opus | high | 200k |
| implementer | pinned Sonnet | medium | 200k target |
| company / ingress | existing model policy | low | 200k where Claude is allowed |
| judge / handoff / secretary / consult / unsized worker | existing model policy | high | 200k |

These effort values are design choices, not measured optimal values. Keep explicit caller settings highest, then configured size overrides, then explicit path fields, then shipped size defaults, then shipped path/model defaults. Preserve every existing path's skills, bounds and W4 options when filling absent effort. A model-only profile must not restore ambient `xhigh`. Do not change Codex reasoning defaults or authentication/network fallback behavior while applying Claude policy.

Choose once per query. A real quick/standard-to-big escalation updates workflow requirements and schedules the existing safe handoff/continuation so the next query receives Opus and the configured big capability; do not continue silently with Sonnet as if escalation had applied. Preserve owned edits and pending work until that boundary. Existing sessions are never reset only to make a benchmark attractive.

## 4. Absolute context checkpoint

Add `contextPolicy.checkpointTokens=200000`, validated as a non-negative finite integer; zero disables only this absolute trigger. Add optional measured `contextTokens` to `ContextSignals`, populated by journal, transcript and live readers. Avoid reconstructing an absolute count from an unknown guessed window.

At resume, settled or safe checkpoint, measured `contextTokens >= checkpointTokens` requests `handoff` with reason `absolute-checkpoint`. It never requests `clear` solely due to the absolute count. Existing emergency behavior and earlier ratio boundaries remain: a known 200k model's 60% checkpoint still fires at 120k, while a 1M model can now checkpoint at 200k instead of 600k. A reliably measured absolute count is usable even when model capacity is unknown; absence or invalid measurement fails open.

Reuse the existing warm handoff, dirty-tree deferral, background-work settlement, note sections, stamped facts, continuation and orientation tracking. No new interrupt, session resetter, artificial commit or data loss. Missing handoff artifacts retain existing recovery behavior and are counted as recovery work in measurement. Test exact boundary, disabled/invalid config, unknown capacity, reader parity, dirty state, pending helpers and continuation recovery.

## 5. Quick work and helper instructions

Quick orders already omit `LEAD_RULE`; fix the unconditional implementer description too. A quick lead may implement and verify inline; a helper is optional for a separately bounded task. Standard/big helper guidance retains explicit ownership, paths instead of file dumps, focused checks and short results. Big work retains Opus planning and final independent review. Amend ADR-0083 to reference this newer operator decision; do not silently reinterpret its historical rationale.

Test both carrier modes and descriptions supplied to the SDK, not only preamble snapshots. Preserve security/publication rules and existing ceilings.

## 6. Model-facing tool output

One new leaf, `src/engine/worker-tool-output.ts`, owns pure result compaction and its artifact writer. SDK wiring stays in `session-runner.ts`; all shell execution and governor behavior stay where they are. A narrow existing PreToolUse shell-AST seam may add the supported Bun reporter flag; preserve the governor decision and tool-use process marker when composing updated input. Configuration: `workerToolOutput: { enabled: true, maxChars: 8000, testSuccessLines: false, artifactDir: ".neo/scratch/tool-results" }`; validate bounds, permit explicit disable, and resolve the artifact root once. This project-local private scratch location reuses commit-finish exclusions and verifies a narrow local Git exclusion before writing; an artifact root outside the worker folder declines replacement rather than weakening its file fence. The existing handoff exclusion seam is shared through a small module with atomic append and worktree metadata checks. This is a subscription-context control, not a work timeout. Native `bashOutputMaxChars` receives a valid 4,000–128,000 value.

Use native `settings.bashOutputMaxChars` for successful Bash/PowerShell overflow and synchronous `PostToolUse.updatedToolOutput` for actual replacement. Preserve every non-text field (`interrupted`, exit/failure metadata, attachments and SDK result schema). Handle supported Bash textual fields and MCP text blocks; leave unsupported shapes unchanged. Use explicit tool matchers, not blind rewriting of every tool. In particular, reads of saved artifacts must remain readable and must not create a recursive chain of truncated artifacts.

Bun already provides `bun test --only-failures` (verified by the parent using local help). Prefer that native reporter control to parsing success lines. Extend the existing shell AST handling to add the flag only to positively identified `bun test` invocations, preserving arguments, exit status, environment, pipes, redirections and quoting; ambiguous syntax is unchanged. Do not duplicate an existing flag, rewrite strings passed as data, or modify an unrelated test command. Retain reporter totals, failures, errors and relevant diagnostics. Unknown reporters retain their content up to the general bound; do not call that “failures-only.” If retained diagnostics exceed the cap, return a marked head/tail excerpt and the full artifact. Never report success from text when execution status reports failure. Background-start receipts and task identities are preserved.

Before any lossy transformation, retain the full original result in a unique local artifact with restrictive permissions and a digest; use engine-generated safe IDs, prevent traversal/symlink overwrite, and await a successful write. On failure, return the original output. Reuse a proven SDK-provided original artifact when present. Never print full artifact contents in audit records. A path must be accessible to that worker under its existing file rules; do not weaken the project fence to make artifacts accessible. Preserve artifacts throughout the active run and replay comparison; no deletion policy is introduced by this order.

Do not use `additionalContext`, `classifierContext`, UI previews or deprecated MCP-only replacement to claim built-in trimming. Preserve the governor hook, stop/compact hooks, settings sources and skill configuration. Tests cover native reporter flag composition (including existing governor tool-use markers), invoke the installed SDK hook shape and prove that its returned `updatedToolOutput` is short, status-identical and accompanied by a readable complete artifact. A bounded synthetic runtime probe should confirm which callback fires for failed Bash, background completion and helpers; record any unsupported case instead of pretending coverage.

## 7. Preload inventory and honest outcome reporting

Add a read-only metadata inventory with explicit instruction/MEMORY/skill roots; never read settings files that may contain secrets. Record bytes, characters, lines and clearly labelled token estimates for root instructions, rules, MEMORY's loaded prefix and skill name/description metadata. Count full skill bodies separately as available-on-demand content, not as guaranteed preload. Report discovery limits, symlink/duplicate handling and unreadable files. A metadata inventory cannot establish actual SDK prompt tokens without a runtime context reading.

Propose project-specific sets for Neo engine work, frontend work and ops work using the installed skill names and required security/design/TDD/review workflows. Explain expected metadata savings and retain on-demand access. Do not apply the proposal or trim MEMORY.

Per-size estimates include lead, planner, implementer, handoff, retries and review. Report expected directional savings and an explicit scenario calculation if useful; label unmeasured cells unavailable. The primary metric is cohort total tokens divided by distinct verified-ready orders. Keep failures/reopens, interventions, elapsed time and corrective work beside it. Provider must be filtered; API-credit and Codex runs are not subscription evidence. Repeat the requested transcript audit but do not claim an actual weekly allowance reduction or causal savings from cumulative traffic alone.

## Acceptance and delivery

All seven commits contain their own focused tests/evidence and documentation. Final `bunx tsc --noEmit` and `bun test` are green; meaningful existing failures are repaired with narrowly reviewed changes, never disabled or reclassified as success. Preserve pre-existing staged and unstaged work; stage only this order's reviewed hunks. Final report lists each commit, baseline/after artifacts, per-size findings, exact runtime changes, pending supported access and “built on dev, not live” where applicable. No publication is authorized.
