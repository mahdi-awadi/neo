# Claude efficiency is measured per verified order

**Status:** accepted 2026-11-10 for the operator's authorized local implementation; built on dev, with activation and measurement limits documented. This is not a claim of deployment or measured savings.

**Spec:** `docs/superpowers/specs/2026-11-10-claude-token-efficiency-design.md`.
**Plan:** `docs/superpowers/plans/2026-11-10-claude-token-efficiency.md`.

## Context and authority

The operator requests seven separately committed changes to reduce Claude subscription tokens per verified order without reducing quality. `docs/claude-efficiency.md` is the first evidence source. Its historical 6.078 billion input tokens include cached input and direct Claude Code use; they are neither a weekly allowance share nor a Neo-only before/after experiment. Caching was already effective. Large repeated context and helper overlap are the leading candidates.

This order supersedes ADR-0083's prohibition on Sonnet leads for quick/standard orders and W4's restriction against changing code-writing model defaults. It does not supersede the provider firewall, verification gates, safe handoff conditions, publication permission, or ADR-0091's replay-before-carrier requirement. Explicit API-credit authentication is separate work and must survive unchanged.

## Decisions

1. Reuse existing Bun/TypeScript modules, SDK hooks, SQLite spend/replay records and script-only loops. No second scheduler, token ledger, model router, queue, billing mechanism or external service is needed.
2. Activate only the authorized safe runtime changes through supported controls: `spend.windowGuard=observe`, script-only Tier A cleanup, and `briefs.carrier=system` only after representative paired replay evidence. Observation is headroom visibility, not a token saving. If an existing field writer is absent, the authorized parent may use a narrow opaque atomic patch of non-secret config fields, preserving all other data without emitting it; missing safe access leaves activation pending while local work continues.
3. Ordinary Claude workers operate at 200k by default. Native 1M models require `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`; removing `[1m]` alone does not achieve this. Big orders may explicitly use 1M through config. Planner context remains configurable within the containing SDK process's capability; a helper cannot override a process-wide 200k restriction merely by selecting an `[1m]` model. Every nonplanner helper, including custom/team definitions at the direct SDK boundary, receives a compaction target at most 200k and explicit effort; lower configured targets and explicit effort survive. Under a big parent's process-wide 1M capability this is a supported helper compaction target, not an independent server-side 200k capacity.
4. Resolve size/model/effort at the existing `profileDeps` seam, after provider routing. Quick and standard leads use Sonnet, big leads use Opus, planner and final review use Opus. Every profile has explicit effort. Preserve configured per-call and per-profile choices with documented precedence and validate them. No model/effort changes in the middle of a running query.
5. Add a configurable absolute checkpoint of 200,000 measured input-side context tokens to the existing ratio policy. Either boundary can request a handoff. Safe boundaries, dirty-work protection, continuity notes and recovery remain authoritative. A token threshold never authorizes discarding edits or aborting a command.
6. A quick order can implement inline. Both the workflow rule and the implementer description must say so. Helpers remain available for genuinely separate bounded work; this is not removal of the planner or independent final verification from big work.
7. Reduce actual model-facing output at the SDK boundary. Use documented `settings.bashOutputMaxChars` for native successful-command overflow and synchronous `PostToolUse.updatedToolOutput` for recognized textual results. Preserve output schema and status, save full output before dropping text, and return a readable artifact path. Use Bun’s supported `--only-failures` flag on positively identified test invocations while retaining diagnostics and summaries; preserve shell structure and execution status. Unknown shapes and artifact failures preserve the original output. Do not use permission/classifier context for tool-result text.
8. Measure instruction, skill-description and MEMORY preload separately from full skill bodies on disk. Propose project skill sets without changing skills, settings sources, plugins or memory.
9. Evaluate total tokens across leads, helpers, handoffs, retries and verification divided by distinct verified outcomes, with size/provider/model/effort and quality outcomes reported. Input-only transcript audits are supporting evidence, not proof of output-token or allowance savings. Per-size estimates state their assumptions; no invented weekly percentage.

## Rejected alternatives

- Universal Opus/1M: preserves needless repeated context on small work.
- Universal Sonnet or lower effort: conflicts with the required strong planning/review and size-based policy.
- Only drop `[1m]` or alter measured window metadata: native models can still use 1M; falsifying the denominator harms context governance.
- A fresh session at exactly 200k regardless of state: loses continuity and unfinished work.
- A mandatory helper for every edit: duplicates orientation on quick work.
- Shorter UI previews: they do not change what Claude receives.
- `updatedMCPToolOutput` for Bash, `additionalContext`, or asynchronous output hooks: these do not replace built-in output before the next model request.
- Generic shell-command rewriting or a replacement shell MCP: unnecessary when installed SDK 0.3.316 exposes the required output surface; adds shell and governor risk.
- Generic regex deletion of lines containing “pass”: can remove real diagnostic content. Restrict to recognized reporter records.
- Global plugin removal, new API billing defaults, higher paid limits, speculative cache-TTL changes: outside scope or unsupported by current evidence.
- SQL writes to `loop_defs`, credential-bearing config inspection, restarting to apply changes: forbidden by this order.

## Evidence and consequences

Source inspection: `src/engine/worker-profile.ts` currently supplies an imperative implementer description even for quick orders; `src/config.ts` replaces a path profile rather than merging fields; `src/engine/context-policy.ts` derives thresholds from ratios; `src/engine/session-runner.ts` only limits display previews. Existing ADR-0091 and W4 replay machinery provide the carrier comparison seam.

Installed SDK `sdk.d.ts` documents `updatedToolOutput` at line 2767 and `bashOutputMaxChars` at line 7633. Current official [hook documentation](https://code.claude.com/docs/en/agent-sdk/hooks) confirms synchronous built-in output replacement. The [settings reference](https://code.claude.com/docs/en/settings-reference#bashoutputmaxchars) documents successful-command overflow files and a 4,000–128,000 character range. The [model configuration reference](https://code.claude.com/docs/en/model-config) documents the 200k environment control. Record actual adapter/runtime behavior in tests and SDK notes; types alone are not a live probe.

Rollback restores individual config fields or disables output compaction, leaving transcripts, artifacts, ledger facts and work intact. Local commits remain “built on dev, not live” until an independently authorized release includes them. No schema migration is expected.

## Amendment 2026-11-11: old-build sessions (operator decision)

A session launched before launch records existed has no recorded selection. Such a session with a
measured context above 200k could only have been launched at 1M, so `legacyAwareWorkerSelection`
records that fact once and the existing safe handoff (clean tree, continuity note required)
resumes it at 1M, one time. Before this, every such session held its project's new orders with no
way out after the reload. A session without a usable measurement is still held. Used by the dispatch,
project-resume and loop transition gates.

## Amendment 2026-11-19: 1M for one order (ADR-0122)

§3 said big orders may use 1M only through config (`workerContext.bigTokens`). With `leads.longContext.enabled`, one
trusted big order may also get 1M by a flag the operator or the company sets at launch, while `bigTokens` stays 200k for
the rest. The window is fixed at launch: a planner that needs 1M asks for a handoff to a new session. A flagged order is
not handed off by the absolute `contextPolicy.checkpointTokens` trigger; the ratio rules still apply. Off by default.
