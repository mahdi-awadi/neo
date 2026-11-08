# Publication Verification Repairs Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans task by task. The lead reviews, verifies and commits; implementers own only their assigned files.

**Goal:** Repair proven local defects blocking #1289 and complete the already authorized `dev` publication once the existing gates pass.

**Architecture:** Keep the existing UpdateSys probe interface and use one result/cleanup path for transport failures. Keep the verifier unchanged while its test fixture emits bounded facts independent of the host PATH. Executor and security-scan dependencies remain explicit external prerequisites.

**Tech Stack:** Existing Bun, TypeScript, Git and security kit; no added dependencies.

**Spec:** `docs/superpowers/specs/2026-11-08-publication-verification-repairs.md`

## Global constraints

- Preserve check policies, assertions, security baselines, hook execution and generated evidence.
- Stay in `/home/neo`; do not edit installed host tools or another project's files.
- Existing dev push authorization remains valid. No force push, merges, production deployment or restart.
- Long checks run through a subagent or in the background with separate logs; read every result before ending.
- Executor request #944 to `main` remains open until the supported route is supplied and verified.

## Review focus

- Initial write and flush failure must not leak a child or a rejected promise.
- Later protocol sends and stdout errors must use the same failure path.
- Timeout and success must release resources without cleanup errors replacing the outcome.
- A PATH larger than the capture cap must not hide the fixture's secret-removal assertion.
- A scan skipped for inaccessible Docker must not clear known high findings.

## Task 1: Contain MCP probe transport failures

Owner: implementer; `src/engine/update-sys.ts` and `tests/update-sys.test.ts` only.

- [x] Add deterministic fault tests for AC1/AC2 using a small controlled transport test seam or a safely restored scoped spy; establish the failure before changing production code. Avoid global mocks surviving the test.
- [x] Keep the public probe contract; put initialization, later sends and terminal cleanup under one failure-safe lifecycle. Handle promise-returning flush failures as required by Bun's existing type.
- [x] Verify failed writes/flushes, stdout read failure, early exit, timeout and cleanup failure; keep the existing successful real-process exchange tests.
- [ ] Run the targeted tests and typecheck, distinguish executor restrictions from assertion failures, then have the lead inspect and commit this checkpoint.

## Task 2: Make the verification fixture independent of PATH length

Owner: implementer; `tests/verify.test.ts` only.

- [x] Reproduce the current failure with an inherited PATH longer than the 500-character capture cap, without modifying the active worker's HOME or dropping assertions.
- [x] Emit compact facts for the first PATH component and secret absence, or check those facts inside the fixture command. Preserve the cap and all four original invariants in AC4.
- [ ] Verify the regression with long and ordinary PATH values and the existing truncation behavior. Have the lead inspect and commit the checkpoint.

## Task 3: Complete executor verification and publication

Owner: lead; coordination, evidence and publication only.

- [ ] Resolve request #944 to obtain a supported executor; provide the final SHA, exact frozen commands and required Docker/browser/IPC capabilities. Do not invent a host-shell bypass.
- [ ] Reproduce and resolve the nine high scan findings through the supported security route. If a scanner code correction is needed, design its scope and coverage separately before implementation; do not weaken the current gate.
- [ ] Obtain final planner review of Tasks 1/2 and address concrete findings.
- [ ] Run frozen install, `bunx tsc --noEmit`, `bun test --timeout 30000` and the normal publication security gate against the intended final SHA. Preserve full logs and confirm exit statuses.
- [ ] Recheck branch/remote ancestry and same-SHA CI, push only `refs/heads/dev:refs/heads/dev` normally with the installed hook, then verify live remote SHA and report CI state. No new approval is required for this authorized scope.
- [ ] If a real dependency remains, report it exactly and call `report` with the truthful status; never claim a blocked or skipped gate passed.

## Local repair evidence (2026-11-08)

The transport, cleanup and PATH failures were reproduced before their repairs (`/tmp/neo-1289-probe-red.log`, `/tmp/neo-1289-cleanup-red.log`, `/tmp/neo-1289-path-red.log`). After repair: 18 deterministic lifecycle tests pass; both PATH variants pass; the complete verifier test file has 37 pass, 0 fail; typecheck exits 0. Logs: `/tmp/neo-1289-probe-green.log`, `/tmp/neo-1289-path-green.log`, `/tmp/neo-1289-verify.log`, `/tmp/neo-1289-typecheck.log`.

The complete updater system test file has 20 pass, 2 fail: its real MCP success and timeout exchanges remain prevented by executor `EPERM` on child stdio (`/tmp/neo-1289-update-sys.log`). Their assertions were preserved. This is partial local verification, not a green full suite or publication gate.
