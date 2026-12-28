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

- [ ] Write failing tests at `runOrder`/`startOrder` using fake Codex clients:
  configured bin exposes exact reads and Neo bridge together; missing bin does not;
  unsupported external servers remain reported; restricted/customer/read-only or
  ineligible worker paths do not acquire the capability.
- [ ] Add a follow-up-turn test using existing fixtures to ensure it persists, and
  test the config-isolation condition for a same-name ambient server.
- [ ] Run those tests and record the expected failure before implementation.
- [ ] Implement native configuration and use the same resolver for unsupported-field
  and unavailable-server reporting. Force the existing ignore-user-config wrapper
  for an enabled capability. Preserve native helper config and bridge cleanup.
- [ ] Verify native `enabled_tools` parsing with the installed CLI in an isolated
  temporary config using a harmless fixture executable; do not run the real indexer
  or a model. Test finite invocation filtering if a local no-model CLI surface permits.
- [ ] Run the focused changed tests and report commands, counts and limitations.

## Task 2: Shared profile wiring and dispatch preparation

**Owner:** implementer-routing. Files: `src/engine/worker-profile.ts`,
`src/engine/dispatch.ts`, `tests/worker-profile.test.ts`, `tests/dispatch.test.ts`,
`docs/tools/codebase-memory.md`, `docs/CONFIG.md`.
This can run beside Task 1; coordinate the agreed `RunDeps.codebaseMemoryBin` field.

**Interface:** extend the profile config's optional pick with `codebaseMemoryBin`;
set the trusted run field for `dispatch`, `project`, `company`, `loop` only.
Clear/omit it where authority is excluded, including sealed replay's existing
codebase-memory exclusion. Reuse existing eligibility facts instead of guessing
from folder names. If a necessary replay adapter change is outside these files,
tell the lead first so ownership stays explicit.

- [ ] Write failing profile tests for all four paths, two different folders/configs,
  blank/unset config and excluded paths/authority. Confirm the failure.
- [ ] Replace the Codex dispatch regression that pins skipping the index with a
  configured-capability case asserting one index call and the exact returned name.
  Retain fallback coverage for absent capability, thrown indexer and empty result.
- [ ] Implement profile wiring and remove only the obsolete Codex-only indexing
  exclusion. Continue respecting prepared/side/replay paths and accepted SDK choice.
  Test eligibility against the launch-selected run dependencies, not config reread
  after an order's accepted provider/configuration has changed.
- [ ] Update the tool card for both SDKs, the seven reads, the supplied index name
  and direct-file fallback. Remove its conflicting `list_projects` suggestion.
  Update the existing CONFIG.md binary-setting description for both SDKs; no new knob.
- [ ] Run only changed profile tests and relevant dispatch tests; report results.

## Completion

- [ ] Lead inspects both diffs and their failing/passing test reports, resolves any
  integration findings through the owning implementer, then commits checkpoints.
- [ ] Run `bunx tsc --noEmit` once, with its own background log and foreground poll.
- [ ] Perform required security review for the new capability/config handling.
  After the commit run the requested scan-scope command and follow its result.
- [ ] Ask the planner for one final review against the spec and wait; fix findings
  through implementers. Report committed checks without claiming live rollout.

## Review focus

Authority must remain excluded even if a trusted field is present on a restricted
run; test in Task 1. User-config isolation must work without a workspace profile;
test in Task 1. The native tool list must exclude future upstream additions; assert
the exact list in Task 1. Profile wiring must reach loops and dispatches without
depending on their MCP maps; test in Task 2. A stale/failed index must never produce
an invented exact name; test in Task 2.
