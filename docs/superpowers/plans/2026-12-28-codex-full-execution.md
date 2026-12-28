# Codex full-execution implementation plan

> **For agentic workers:** Use superpowers:test-driven-development and implementer
> subagents. The lead reviews diffs/check reports, commits and obtains one final
> planner review. The operator's clarification authorizes this small build.

**Goal:** Native full execution without native prompts for ordinary Codex own-work.
**Architecture:** Existing shared policy and native workspace builder; directly
select the built-in profile through the private launcher. No new config key or dependency.
**Spec:** docs/superpowers/specs/2026-12-28-codex-full-execution.md.

## Task 1: Shared native execution policy

Owner implementer-native: src/engine/codex-own-work.ts, codex-workspace.ts,
session-runner.ts; tests/codex-own-work.test.ts, affected session-runner/workspace
tests; only if necessary, the existing codex-codebase-memory.ts eligibility check
and its focused tests. No memory feature work.

Interface: fullAccess boolean on the shared policy; add danger-full-access to
CodexWorkspaceOptions.sandboxMode. Resolve eligibility before selecting effective
mode. Raw full input is not authority. Full preparation emits no scoped tables.

- [ ] Read spec, ADR-0170 and existing policy/profile/runner tests.
- [ ] Write failing tests: all ordinary paths/direct callers select full; stale
  on-request cannot restore prompts; explicit workspace-write stays scoped;
  false/disabled/restricted lineage never selects full; unauthorized explicit full
  is refused. Record expected failures before implementation.
- [ ] Cover initial/resumed turns, absence of legacy sandbox/network options and
  scoped tables, and preservation of helper config and seven codebase-memory reads.
  Reuse previous Docker/environment tests.
- [ ] Implement policy/profile changes; skip Git metadata discovery for full mode,
  retain Docker diagnostics/local routing and post-scrub environment. Select the
  full built-in directly, proxy false, without altering the current executor.
- [ ] Keep preparation, thread options and optional MCP eligibility consistent.
  Full forces never; scoped mode retains explicit approval behavior.
- [ ] Verify installed CLI parsing through an existing no-model configuration-read
  command if available; do not execute a full-access shell.
- [ ] Run only focused changed tests and report exact results/limitations.

## Task 2: Correct documented semantics

Owner implementer-docs: CONTEXT.md, docs/CONFIG.md, config.example.json only if its
descriptions need correction, and a short supersession note in ADR-0169. Run in
parallel with Task 1; ownership does not overlap.

- [ ] Replace workspace-only ordinary-work claims with the full native default;
  describe explicit scoped opt-outs and unchanged config shape.
- [ ] State that full workers have no Codex OS project boundary; assigned-project
  scope/publication approvals remain workflow/engine rules, with host/admin limits.
- [ ] Preserve Docker endpoint safeguards, exclusions, finite MCP scope and
  activation requirements. Add no new permission question or deployment claim.
- [ ] Review the prose diff and report it; no tests for prose.

## Completion

- [ ] Lead checks both diffs and reports, requests owner fixes and commits.
- [ ] Run typecheck once after integration, then required commit-scope/security checks.
- [ ] Obtain one final planner review and resolve findings.
- [ ] Report source/check completion separately from activation. No push, restart,
  nested full-access executor or real Docker bypass.

Review focus: raw full intent on restricted lineage; competing SDK/profile flags;
on-request leaking into full mode; existing memory reads lost; Docker absence
changing filesystem authority. Task 1 covers these. No full-suite/golden/performance work.
