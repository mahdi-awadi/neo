# Codex own-work permissions implementation plan

> **For agentic workers:** Use superpowers:test-driven-development and implementer
> subagents. The lead reviews diffs/check reports, commits and obtains one final
> planner review. The operator authorized building small plans without another gate.

**Goal:** Remove routine Codex Docker/local-development permission blockers across
operator projects while retaining restricted lineage and publication rules.

**Architecture:** One shared policy resolver and the existing native workspace
preparation/launcher. Docker discovery, local networking and prompt policy are
independent. No new transport, dependency or Docker service is introduced.

**Spec:** `docs/superpowers/specs/2026-12-28-codex-own-work-permissions.md`.

## Shared interface and ownership

Task 1 owns new `src/engine/codex-own-work.ts`, `src/engine/codex-workspace.ts`,
`src/engine/session-runner.ts`, focused policy/runner/workspace tests.
Task 2 owns `src/config.ts`, `src/daemon.ts`, `src/engine/producers/git.ts`,
`src/engine/pipeline.ts`, `src/engine/dispatch.ts`, `src/engine/loops.ts`,
`src/engine/replay.ts`, relevant config/routing tests, `CONTEXT.md`, `docs/CONFIG.md`,
`config.example.json`.
Run disjoint owners together. Task 2 was split between a config/parser/daemon owner
and a routing/docs owner. Coordinate additional required files with the lead.
Pipeline/replay were audited; pipeline's company lookup needed correction, while
replay needed tests only.

Task 1 supplies:

- `CodexOwnWorkCfg = { enabled: boolean; dockerSocket: string }` and
  `DEFAULT_CODEX_OWN_WORK_CFG`, `readCodexOwnWorkCfg(raw,warn)`,
  `configureCodexOwnWork(cfg)` from the new module. The installer copies config.
- `RunDeps.codexDockerSocket?: string | false` and an internal monotone
  `RunDeps.codexOwnWorkDenied?: boolean` marker; true prevents global fallback.
- A pure policy resolver accepting source and existing run authority facts, returning
  native prompt/network/socket intent. It uses no filesystem or subprocess.
- Optional workspace preparation options `directNetwork?: boolean` and
  `optionalDockerSocket?: boolean`. Existing omitted options preserve the low-level
  helper's behavior; the runner supplies policy explicitly.

Task 2 consumes those exports, adds `NeoConfig.codexOwnWork?: CodexOwnWorkCfg`, loads
the default/parser, installs it at daemon boot, and retains false through project
selection. Replay explicitly sets the denial marker on its dispatched run.

## Task 1: Common Codex policy and native permissions

- [x] Read the spec, existing workspace runner, network/Solo rules and nearby tests.
- [x] Write failing pure-policy and fake-client regressions: default/disabled/invalid
  policy; ordinary paths and direct caller; no prompts by default versus explicit
  run override; direct networking without Docker; each restricted lineage excluded;
  explicit false retains managed proxy/no Unix grants/local-binding=false; resumed
  thread and helper config retain scope.
- [x] Add socket-preparation fixtures for available/canonical alias, absent automatic,
  inaccessible automatic, non-socket and invalid explicit project socket. Reuse or
  narrowly inject filesystem facts where the host cannot create Unix listeners.
- [x] Run only those tests and record expected failures before implementation.
- [x] Implement the resolver and extend the existing workspace options/profile.
  Reuse canonicalization/DAC and Docker env setup; optional discovery emits a
  finite diagnostic instead of failing non-Docker work. Pin local Docker env even
  when absent/false; test inherited remote host/current context cannot survive.
- [x] At the shared runner apply default native approval `never` only to eligible
  runs, preserve explicit policies, and derive direct networking independently of
  socket success. Ensure sole status-broker handling sets the denial marker before
  stripping its Docker setting. Keep wrapper/profile/helper invariants.
- [x] Run focused policy/changed runner/workspace tests; report commands and counts.

## Task 2: Configuration, launch lineage and docs

- [x] Read config/project parser, launch callers and replay before editing.
- [x] Write failing config tests for absent defaults, disabled, malformed input and
  sanitized warnings; project string/false/malformed and legacy-domain rejection.
  Invalid supplied project values must produce false rather than omission.
- [x] Add focused routing tests proving direct project, dispatch and loop preserve
  custom socket/false, and replay/private/customer denial survives final launch
  assembly. Preserve all existing unrelated config fields.
- [x] Run these tests to record expected failures, then implement config loading,
  daemon installation and `string | false` project propagation. Existing truthiness
  spreads must not drop false. Set the denial marker for replay/sealed/private runs
  where final RunDeps would otherwise look ordinary.
- [x] Update CONTEXT's Docker/workspace grant definitions and CONFIG's old opt-in
  description and config.example.json to the new default and actual privilege scope. Document
  absence fallback, explicit override failure, disable, activation and approval rules.
  Explicit false/malformed keeps earlier local/private network restrictions because
  direct networking cannot enforce a Unix-socket opt-out.
- [x] Run only changed config/routing tests; report results without rerunning Task 1.

## Completion

- [x] Lead checks both diffs and reports; owners fix integration issues. Commit locally.
- [x] Run typecheck using a background log and foreground polling. No full suite.
- [x] Review security-sensitive permission/lineage changes; run required post-commit
  scan scope and the prescribed scan. Keep hooks/baseline unchanged.
- [x] Planner performs final review against spec, including config downgrade,
  ambient isolation, restricted lineage, host-DAC limits and publication separation.
- [x] If an existing supported-host harness is available, a read-only Docker version
  and disposable localhost check may verify activation; otherwise explicitly report
  runtime validation as unavailable. Never bypass this sandbox or claim it changed.

## Verification result

Expected failing tests preceded native/config/routing implementation and the
post-scrub Docker-routing fix. Final review caught the company socket/false being
dropped; two new tests failed before correcting the company-folder lookup. Seven
company/pipeline cases then passed, including idle resume and label collisions.
The planner resolved that finding and gave final approval with no remaining blocker.

- Own-work policy/socket cases: 13 passed (`/tmp/neo-permissions-native-ownwork-green.log`).
- Selected Codex runner cases: 47 passed with the supported temporary launcher
  directory (`/tmp/neo-permissions-native-runner-final.log`); generated fixtures cleaned.
- Config cases: 11 passed (`/tmp/neo-codex-permissions-config-near.log`).
- Focused routing: 7 passed (`/tmp/neo-routing-green.log`).
- Nearby routing files: 377 passed, two existing loop fixtures failed with EROFS
  writing `/root/.claude/projects` (`/tmp/neo-routing-near.log`). The failures are
  `startScheduledLoop wires loopRunExtras' runDeps + context-policy resume gate into
  runProjectLoop's iterate() calls` and `a loop resume dropped by the context gate
  is recorded as a fresh start with its reason`.
- Initial combined workspace/own-work run: 25 passed, one existing Unix-listener
  fixture failed (`/tmp/neo-permissions-native-green.log`, test `an opted-in real
  Unix socket is canonicalized and only it is granted`).
- Company correction: 7 passed after two expected failures
  (`/tmp/neo-company-docker-{red,green}.log`).
- Fresh `bunx tsc --noEmit` after the company correction exited 0 with no diagnostics
  (`/tmp/neo-permissions-typecheck-verified.log`). Earlier fixture diagnostic typing
  was corrected with `as const`; subsequent production edits justified the final check.

Counts from overlapping runs are not unique-test totals. No full suite, live model,
real Docker action, nested sandbox or Iraq Test notification ran. The three existing
environment-limited failures were neither skipped nor weakened. Actual native
Docker/localhost activation is unverified in this managed sandbox. The independent
planner supplied security-review reasoning because the built-in `/security-review`
is unavailable in this tool registry. Commit/scanner results follow separately.

Implementation checkpoint: `1f619397`. The pre-commit scan reported no new findings;
its report `.security/reports/commit-20261228-141730.json` has zero findings at every
severity and an empty `incomplete` list. One existing fingerprint was baselined;
the baseline and hooks were not changed.

After the commit, the exact requested scope command and the forced-deep push scan
of `406ce79e..1f619397` completed with exit 0 but both printed `docker unavailable —
security scan skipped`. Post-commit deep scanner coverage is unverified. Complete
logs are `/tmp/neo-permissions-scope.log` and `/tmp/neo-permissions-security.log`.
No additional security test command was configured and no check remains running.

Built locally on dev; no push, CI, restart, deployment or other-project edit.
Activation needs the authorized updated engine build and fresh Codex sessions;
this process did not relax its own managed sandbox. Adminli was informed through
note #1511. Its alerts/Iraq Test verification and request #1506 remain pending;
this source commit alone is not evidence that tenant notifications work.

## Review focus

Explicit false disappearing in a spread; a malformed project value activating the
global default; status-broker/replay re-acquiring a stripped grant; missing Docker
preventing localhost work; default approval changes affecting restricted callers.
Each is covered by its owning task's behavior tests. No golden/performance/evidence
suite, Adminli edits, publication, restart or live alert is part of the plan.
