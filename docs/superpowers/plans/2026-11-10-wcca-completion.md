# WCCA completion implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development task by task. The lead verifies, reviews and commits; implementers preserve each other's changes.

**Goal:** Account for every W0–W8 task and the accepted roadmap, repair incomplete local behavior, and report source, verification, switch and running-build status separately.

**Architecture:** Reuse the existing configuration readers, deterministic engine, todo queue, worktree lifecycle and evidence. The completion checklist is an evidence inventory, not a new engine subsystem. W8 needs its own design at the existing queue/worktree seam; its company layer requires the explicit product review retained by the original plan.

**Tech Stack:** Existing Bun/TypeScript and SQLite. No new dependency for the audit or configuration repair.

**Spec:** The approved [master plan](2026-11-02-world-class-coding-agent.md), detailed WCCA specs/plans and [accepted roadmap](2026-11-06-neo-status-and-roadmap.md). W8 implementation is governed by its separately prepared spec/plan, not an invented extension of the old parked sketch.

## Global constraints

- Work on local dev; no push, merge/pull, CI launch/retry, restart, deployment or other publication.
- No secrets, secret-bearing configuration or cookies read/printed. Preserve existing `a.txt`, unrelated worktrees and configured protection/security controls.
- Keep existing standard AR/EN catalogues, dev-safe environments, Docker support, configuration and code reuse. No second queue, board, archive or registry.
- Every source change has an observed failing test, meaningful passing regression/integration checks, typecheck and planner review before its local checkpoint.
- Complete code, recorded boot ancestry, effective enablement, measured acceptance and full verification are separate facts. Unknown effective configuration remains unknown.
- Preserve the whole-suite localhost-policy abort, unavailable Docker scanners and older unexplained integrated runner timeout. Focused passes do not clear those gates; do not repeat unchanged blocked external executions.
- Existing ADRs govern existing behavior. A new ADR is only for a genuine W8 decision, with rejected alternatives. No new glossary term is needed for the configuration repair.

## Review focus

- A checked task can still lack its promised live probe, rollout, screenshot or final verification.
- A superseded finite timeout or explicitly cut task must not become a spurious new feature.
- Nested default-on settings under an off parent do not establish active behavior.
- Parallel main work must retain main-work semantics and cannot masquerade as a code side lane.
- An existing parked task is not dropped, and product approval cannot be inferred from a switch or a stale standing authorization.

## Task 1: Exhaustive evidence and switch inventory

Owner: scoped Explore audits; lead combines the inventory in `docs/superpowers/plans/2026-11-09-wcca-completion-status.md`.

Interface: requirement IDs preserve master task numbers, spec task and acceptance IDs, detailed plan steps and roadmap references. Each row records source, implementation disposition, commit/test evidence, recorded-boot ancestry, switch/prerequisite and remaining work. Duplicate references retain their source and map to canonical tasks.

- [x] Read all assigned phase documents and follow their task/test mappings into code. Record explicit drops and supersessions.
- [x] Obtain bounded nonsecret boot/ledger and stored loop-flag facts; distinguish them from effective process configuration. Attempt the existing redacted-status resource route, without reading secret files.
- [x] Produce the requested full checklist and validate source coverage, commits, proof references and links. Separate contextual rows from actual feature/task totals.
- [ ] After each checkpoint, update its affected evidence rows; never upgrade unknown proof by inference.

## Task 2: W5 configured zero start deadline

Owner: `src/engine/deploy-{cfg,card,runner}.ts`, `tests/deploy-{cfg,machine,card,propose}.test.ts`, `tests/console-i18n.test.ts`, existing EN/AR console catalogues and `docs/CONFIG.md`. The eleven-file checkpoint is `999f8b3b4c40871620df928c9d2fa51567deee2c`.

Interface: `readDeployCfg({startWithinMs: 0}, warn)` returns zero without warning. `nextAction` already treats zero as no approved-row expiry. Default remains 1,800,000; other safety deadlines and deployment enablement remain unchanged. Existing W5 AC 5.5.6 is the accepted decision.

- [x] Add parser and reader-to-machine regressions; observe both fail before the fix. Add invalid-value cases retaining the default and exactly one field warning.
- [x] Change only this reader from the positive-integer helper to the existing nonnegative-integer helper. Clarify the documented default and zero behavior.
- [x] Run the two affected test files unfiltered, then full typecheck. Logs preserve 74 pass/2 expected failures before and 76 pass/703 assertions afterward.
- [x] Fix the reviewed zero-deadline display mismatch through existing translation catalogues. Wording regressions went 168 pass/5 expected failures to 173 pass/0 failures (6,148 assertions); full typecheck passed. Final planner/manual input review found no remaining issue; lead committed the eleven-file repair in `999f8b3`.

## Task 3: Remaining W7 documentation and visual acceptance

Owner: separately assigned small brief after the phase audit; do not overlap configuration or W8 implementation files.

- [x] Reconcile stale correction-check wording with the accepted safer behavior: proposed commands are never executed before the operator's Apply action. Preserve tests proving that restriction. The two existing affected files passed 34 tests/184 assertions; planner review approved checkpoint `4576bfe18ff80d855a0768cfc8f51f8a2d201fca`.
- [x] Determine whether the existing supported browser route can produce the specified catalogue/history/memory RTL captures without secret access, service changes or sandbox bypass. The installed sandboxed Chrome probe exited 1: root execution requires disabling the browser sandbox, which was not done. No pages/captures were created; Chrome exited. `/tmp/neo-wcca-rtl-capability.log` preserves the exact failure.
- [ ] Obtain the specified RTL captures through a supported sandboxed/non-root or managed browser executor; visual acceptance remains partial.
- [x] Review documented safe default-on settings against code and available nonsecret state. No safe-default-on source mismatch was demonstrated; the five pure reader suites passed 55 tests/347 assertions (`/tmp/neo-wcca-switch-default-tests.log`). Existing W7 read/record defaults remain on, while explicit off defaults, parent prerequisites and unknown machine overrides are preserved. The unavailable redacted configuration route (#996) still prevents certifying effective process settings.

## Task 4: W8 dormant queue and batch support; company product proposal

Owner: planner prepares the concrete W8 spec, decision and implementation plan; scoped implementers own its individual build steps.

- [x] Resolve the queue/worktree, durable ownership, recovery, cancellation, resource isolation and exactly-once synthesis design through existing engine interfaces. Revised ADR-0109/spec/plan committed 7447ee3 after fresh scoped planner approval; sealed tools, private clones and explicit-local execution replace the disproved SDK isolation premise. Defaults remain one main slot and batch dispatch off.
- [ ] Build W8.1/W8.2 against that concrete design with failing-first tests and independently reviewed local checkpoints. Do not turn on parallel operation or publish changes.
- [x] Prepare the W8.3 company-layer product proposal using existing board/todos/profiles/loops/evidence and current tokens/window-share semantics. Preserve its explicit operator product-review gate; do not invent approval/budget semantics in code.
- [ ] Record all unfulfilled product/runtime decisions accurately; parked work is not a dropped task.

## Task 5: Final verification, review and local delivery

- [ ] Run changed-source targeted and integration checks and full typecheck at each relevant checkpoint; inspect actual output.
- [ ] Run frozen install/full tests and actual security gates only when the supported executor permits them. Reuse unchanged-source evidence and retain unresolved failures; no false full-green claim.
- [ ] Obtain final planner review of the implementation and complete checklist. Fix actionable local findings before asking the operator anything.
- [ ] Commit all relevant work, preserve unrelated files, remove owned temporary worktrees/scratch, and call `report` with the evidence-supported status.
