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
`src/engine/replay.ts`, relevant config/routing tests, `CONTEXT.md`, `docs/CONFIG.md`.
Run the two implementers together; neither edits the other's files. Coordinate any
additional required file with the lead before editing it.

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

- [ ] Read the spec, existing workspace runner, network/Solo rules and nearby tests.
- [ ] Write failing pure-policy and fake-client regressions: default/disabled/invalid
  policy; ordinary paths and direct caller; no prompts by default versus explicit
  run override; direct networking without Docker; each restricted lineage excluded;
  explicit false never restored; resumed thread and helper config retain scope.
- [ ] Add socket-preparation fixtures for available/canonical alias, absent automatic,
  inaccessible automatic, non-socket and invalid explicit project socket. Reuse or
  narrowly inject filesystem facts where the host cannot create Unix listeners.
- [ ] Run only those tests and record expected failures before implementation.
- [ ] Implement the resolver and extend the existing workspace options/profile.
  Reuse canonicalization/DAC and Docker env setup; optional discovery emits a
  finite diagnostic instead of failing non-Docker work. Do not copy ambient endpoints.
- [ ] At the shared runner apply default native approval `never` only to eligible
  runs, preserve explicit policies, and derive direct networking independently of
  socket success. Ensure sole status-broker handling sets the denial marker before
  stripping its Docker setting. Keep wrapper/profile/helper invariants.
- [ ] Run focused policy/changed runner/workspace tests; report commands and counts.

## Task 2: Configuration, launch lineage and docs

- [ ] Read config/project parser, launch callers and replay before editing.
- [ ] Write failing config tests for absent defaults, disabled, malformed input and
  sanitized warnings; project string/false/malformed and legacy-domain rejection.
  Invalid supplied project values must produce false rather than omission.
- [ ] Add focused routing tests proving direct project, dispatch and loop preserve
  custom socket/false, and replay/private/customer denial survives final launch
  assembly. Preserve all existing unrelated config fields.
- [ ] Run these tests to record expected failures, then implement config loading,
  daemon installation and `string | false` project propagation. Existing truthiness
  spreads must not drop false. Set the denial marker for replay/sealed/private runs
  where final RunDeps would otherwise look ordinary.
- [ ] Update CONTEXT's Docker/workspace grant definitions and CONFIG's old opt-in
  description to the new configured default and actual privilege scope. Document
  absence fallback, explicit override failure, disable, activation and approval rules.
- [ ] Run only changed config/routing tests; report results without rerunning Task 1.

## Completion

- [ ] Lead checks both diffs and reports; owners fix integration issues. Commit locally.
- [ ] Run typecheck once using a background log and foreground polling. No full suite.
- [ ] Review security-sensitive permission/lineage changes; run required post-commit
  scan scope and the prescribed scan. Keep hooks/baseline unchanged.
- [ ] Planner performs final review against spec, including config downgrade,
  ambient isolation, restricted lineage, host-DAC limits and publication separation.
- [ ] If an existing supported-host harness is available, a read-only Docker version
  and disposable localhost check may verify activation; otherwise explicitly report
  runtime validation as unavailable. Never bypass this sandbox or claim it changed.

## Review focus

Explicit false disappearing in a spread; a malformed project value activating the
global default; status-broker/replay re-acquiring a stripped grant; missing Docker
preventing localhost work; default approval changes affecting restricted callers.
Each is covered by its owning task's behavior tests. No golden/performance/evidence
suite, Adminli edits, publication, restart or live alert is part of the plan.
