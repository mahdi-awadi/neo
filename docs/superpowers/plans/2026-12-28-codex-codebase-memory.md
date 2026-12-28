# Codex codebase-memory implementation plan

> **For agentic workers:** Use superpowers:test-driven-development and implementer
> subagents. The lead reviews diffs and reported checks, commits, then obtains one
> final planner review. The operator explicitly authorized building small plans.

**Goal:** Make the configured project-index reads available to Codex in every
operator project through the common worker launch path.

**Architecture:** A trusted binary field and a finite native Codex MCP resolver.
Reuse existing profile routing, user-config isolation, SDK bridges and indexer.

**Tech stack:** Existing Bun/TypeScript and installed Codex SDK/CLI; no dependency.

**Spec:** `docs/superpowers/specs/2026-12-28-codex-codebase-memory.md`.

## Constraints

- Read the spec, CLAUDE.md and relevant existing code first; no manual indexing.
- Code changes belong to implementers, one owner per file. Preserve unrelated edits.
- Local edits/tests/commits only. No live SDK/model invocation or production action.
- Run only focused tests. The lead must not rerun checks already reported passing.
- No secrets, ambient config copying, generic external MCP support or new test layer.
- Preserve replay, customer, consult, read-only, restricted-network and Solo exclusions.

## Task 1: Native capability at the Codex launch seam

**Owner:** implementer-codex. Files: new `src/engine/codex-codebase-memory.ts`,
`src/engine/session-runner.ts`, `tests/codex-mcp-bridge.test.ts` (or an adjacent
focused test file if clearer). Do not modify worker-profile or dispatch.

**Interface:** add `RunDeps.codebaseMemoryBin?: string`. The internal pure resolver
returns the `codebase-memory` native server fragment only for the eligible run;
its seven read names are one shared readonly constant. Callers must never pass
ambient server contents. Use existing `Order`/`RunDeps` types without cycles at
runtime. Decide exact helper signature locally; keep it small.

- [x] Write failing tests at `runOrder`/`startOrder` using fake Codex clients:
  configured bin exposes exact reads and Neo bridge together; missing bin does not;
  unsupported external servers remain reported; restricted/customer/read-only or
  ineligible worker paths do not acquire the capability.
- [x] Add a follow-up-turn test using existing fixtures to ensure it persists, and
  test the config-isolation condition for a same-name ambient server.
- [x] Run those tests and record the expected failure before implementation.
- [x] Implement native configuration and use the same resolver for unsupported-field
  and unavailable-server reporting. Force the existing ignore-user-config wrapper
  for an enabled capability. Preserve native helper config and bridge cleanup.
- [x] Verify native `enabled_tools` parsing with the installed CLI in an isolated
  temporary config using a harmless fixture executable; do not run the real indexer
  or a model. Test finite invocation filtering if a local no-model CLI surface permits.
- [x] Run the focused changed tests and report commands, counts and limitations.

Task 1 verification: four regression failures preceded implementation.
`bun --no-env-file test tests/codex-codebase-memory.test.ts` passed eight tests,
including the installed CLI parser with an isolated home and `/bin/false`.
No model or real indexer was started. The existing bridge test run was limited
by sandbox loopback policy: its first request expected HTTP 401 and received 403.
The blocked run was stopped; no test process remains. No check was weakened.

## Task 2: Shared profile wiring and dispatch preparation

**Owner:** implementer-routing. Files: `src/engine/worker-profile.ts`,
`src/engine/dispatch.ts`, `tests/worker-profile.test.ts`, `tests/dispatch.test.ts`,
`src/engine/pipeline.ts`, `src/engine/replay.ts`, `tests/dispatch-replay.test.ts`,
`docs/tools/codebase-memory.md`, `docs/CONFIG.md`.
This can run beside Task 1; coordinate the agreed `RunDeps.codebaseMemoryBin` field.

**Interface:** extend the profile config's optional pick with `codebaseMemoryBin`;
set the trusted run field for `dispatch`, `project`, `company`, `loop` only.
Carry the configured binary through `dispatchDepsFrom` and classify/strip the new
grant in the replay adapter; its exhaustive dependency classification must stay complete.
Clear/omit it where authority is excluded, including sealed replay's existing
codebase-memory exclusion. Reuse existing eligibility facts instead of guessing
from folder names. If a necessary replay adapter change is outside these files,
tell the lead first so ownership stays explicit.

- [x] Write failing profile tests for all four paths, two different folders/configs,
  blank/unset config and excluded paths/authority. Confirm the failure.
- [x] Assert the real pipeline-to-dispatch mapping and replay grant stripping through
  their existing interfaces; record the failing tests before implementation.
- [x] Replace the Codex dispatch regression that pins skipping the index with a
  configured-capability case asserting one index call and the exact returned name.
  Retain fallback coverage for absent capability, thrown indexer and empty result.
- [x] Implement profile wiring and remove only the obsolete Codex-only indexing
  exclusion. Continue respecting prepared/side/replay paths and accepted SDK choice.
  Test eligibility against the launch-selected run dependencies, not config reread
  after an order's accepted provider/configuration has changed.
- [x] Update the tool card for both SDKs, the seven reads, the supplied index name
  and direct-file fallback. Remove its conflicting `list_projects` suggestion.
  Update the existing CONFIG.md binary-setting description for both SDKs; no new knob.
- [x] Run only changed profile tests and relevant dispatch tests; report results.

Task 2 verification: the focused codebase-memory profile/dispatch red run showed
five expected failures; replay grant stripping showed one expected failure.
`bun --no-env-file test tests/worker-profile.test.ts tests/dispatch-replay.test.ts`
passed 83 tests. `bun --no-env-file test tests/dispatch.test.ts --test-name-pattern
'codebase-memory|indexes|indexed|indexing'` passed eight tests. No full-suite run.

## Completion

- [x] Lead inspects both diffs and their failing/passing test reports, resolves any
  integration findings through the owning implementer, then commits checkpoints.
- [x] Run `bunx tsc --noEmit`, with its own background log and foreground poll.
- [x] Perform required security review for the new capability/config handling.
  After the commit run the requested scan-scope command and follow its result.
- [x] Ask the planner for one final review against the spec and wait; fix findings
  through implementers. Report committed checks without claiming live rollout.

Final planner review approved the implementation with no blocking correctness or
security findings. It independently read the three passing logs (99 focused tests).
Typecheck initially found a test-fixture literal widened to `boolean`; changing
only its type annotation to `true as const` resolved it. The justified typecheck
rerun exited 0 with no diagnostics. No behavioral test rerun was needed.
Live native tool invocation and helper inheritance were not exercised.
The built-in `/security-review` command is unavailable in this Codex tool registry;
the planner performed the independent trust/authority review, and scanner checks
are recorded below. No publication or restart is authorized by this result.

Implementation checkpoint: `1945a84f`. Its pre-commit report
`.security/reports/commit-20261228-125717.json` records zero findings at every
severity and an empty `incomplete` list. After that commit, the exact requested
scope command and the forced-deep push scan of `32362350..1945a84f` both exited 0
with `docker unavailable — security scan skipped`. They produced no report;
post-commit deep scanner coverage remains unverified. Logs:
`/tmp/neo-codex-memory-scope.log` and `/tmp/neo-codex-memory-security.log`.
No hook, baseline, check or scanner configuration was changed to obtain this result.
The implementation is built locally on dev and is not live until an authorized
running-build update. Existing unrelated untracked files were preserved.

## Review focus

Authority must remain excluded even if a trusted field is present on a restricted
run; test in Task 1. User-config isolation must work without a workspace profile;
test in Task 1. The native tool list must exclude future upstream additions; assert
the exact list in Task 1. Profile wiring must reach loops and dispatches without
depending on their MCP maps; test in Task 2. A stale/failed index must never produce
an invented exact name; test in Task 2.
