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

- [x] Read spec, ADR-0170 and existing policy/profile/runner tests.
- [x] Write failing tests: all ordinary paths/direct callers select full; stale
  on-request cannot restore prompts; explicit workspace-write stays scoped;
  false/disabled/restricted lineage never selects full; unauthorized explicit full
  is refused. Record expected failures before implementation.
- [x] Cover initial/resumed turns, absence of legacy sandbox/network options and
  scoped tables, and preservation of helper config and seven codebase-memory reads.
  Reuse previous Docker/environment tests.
- [x] Implement policy/profile changes; skip Git metadata discovery for full mode,
  retain Docker diagnostics/local routing and post-scrub environment. Select the
  full built-in directly, proxy false, without altering the current executor.
- [x] Keep preparation, thread options and optional MCP eligibility consistent.
  Full forces never; scoped mode retains explicit approval behavior.
- [x] Verify installed CLI parsing through an existing no-model configuration-read
  command if available; do not execute a full-access shell.
- [x] Run only focused changed tests and report exact results/limitations.

## Task 2: Correct documented semantics

Owner implementer-docs: CONTEXT.md, docs/CONFIG.md, config.example.json only if its
descriptions need correction, and a short supersession note in ADR-0169. Run in
parallel with Task 1; ownership does not overlap.

- [x] Replace workspace-only ordinary-work claims with the full native default;
  describe explicit scoped opt-outs and unchanged config shape.
- [x] State that full workers have no Codex OS project boundary; assigned-project
  scope/publication approvals remain workflow/engine rules, with host/admin limits.
- [x] Preserve Docker endpoint safeguards, exclusions, finite MCP scope and
  activation requirements. Add no new permission question or deployment claim.
- [x] Review the prose diff and report it; no tests for prose.

## Completion

- [x] Lead checks both diffs and reports, requests owner fixes and commits.
- [x] Run typecheck once after integration, then required commit-scope/security checks.
- [x] Obtain one final planner review and resolve findings.
- [x] Report source/check completion separately from activation. No push, restart,
  nested full-access executor or real Docker bypass.

Review focus: raw full intent on restricted lineage; competing SDK/profile flags;
on-request leaking into full mode; existing memory reads lost; Docker absence
changing filesystem authority. Task 1 covers these. No full-suite/golden/performance work.

## Verification record

Initial focused execution tests showed nine passes and seven expected failures
before implementation (`/tmp/neo-full-native-red.log`). A separate authorized-full
compatibility regression failed before its narrow existing-tool eligibility fix.
No memory entries or memory feature was reviewed or changed.

- Focused execution and existing-tool compatibility: 26 passed, no failures
  (`/tmp/neo-full-native-green.log`).
- Installed CLI configuration-only parser check: one passed, no shell execution
  (`/tmp/neo-full-native-parser.log`).
- Selected existing Codex runner cases: 47 passed
  (`/tmp/neo-full-native-runner-final.log`), using the existing supported temporary
  launcher-directory setting; generated role fixtures were cleaned.
- `bunx tsc --noEmit`: exit 0, no diagnostics (`/tmp/neo-full-typecheck.log`).
- Final planner review approved with no blocking correctness/security findings.
  The built-in `/security-review` is unavailable in this tool registry; the planner
  supplied the independent manual permission/lineage review.

The runner's old read-only/full-input fixture now asserts that unauthorized full
intent is rejected before a client starts, then checks every original restriction
using explicit read-only input. No checks, timeouts, baseline or hooks were weakened.
Only focused tests ran. No model, nested full-access executor, real Docker probe,
restart, publication or live activation was performed. The current managed sandbox
was not changed. Commit and scan results follow separately.

Implementation checkpoint: `4bd7225d`. Pre-commit security reported zero new
findings; `.security/reports/commit-20261228-143610.json` has zero counts and an
empty incomplete list. No hooks, baseline or check configuration changed.

The requested post-commit scope command and forced-deep scan of
`c50d5e1e..4bd7225d` both completed with exit 0 but skipped with `docker unavailable —
security scan skipped`. Deep scanner coverage is unverified. Complete logs:
`/tmp/neo-full-scope.log` and `/tmp/neo-full-security.log`. No extra security test
command was configured, and no check remains running or unread.

The source now selects `:danger-full-access` with approval `never`, rather than the
workspace-only interpretation. No engine reload or live activation was performed
or verified. Adminli note #1511 was updated with the clarified source and this
activation limit; actual Docker/tenant-alert verification remains pending.
