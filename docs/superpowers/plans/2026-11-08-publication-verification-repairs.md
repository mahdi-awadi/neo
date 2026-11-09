# Publication Verification Repairs Implementation Plan

> **Permission update (2026-11-09):** Publication authorization statements below are historical and superseded. This docs audit permits local edits, tests and commits only. Git push/merge/pull, workflow launches/retries, image or artifact publication, deployment and remote CI configuration changes require fresh explicit operator approval.

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans task by task. The lead reviews, verifies and commits; implementers own only their assigned files.

**Goal:** Repair proven local defects blocking #1289 and complete the already authorized `dev` publication once the existing gates pass.

**Architecture:** Keep the existing UpdateSys probe interface and use one result/cleanup path for transport failures. Keep the verifier unchanged while its test fixture emits bounded facts independent of the host PATH. Executor and security-scan dependencies remain explicit external prerequisites.

**Tech Stack:** Existing Bun, TypeScript, Git and security kit; no added dependencies.

**Spec:** `docs/superpowers/specs/2026-11-08-publication-verification-repairs.md`

## Global constraints

- Preserve check policies, assertions, security baselines, hook execution and generated evidence.
- Stay in `/home/neo`; do not edit installed host tools or another project's files.
- Existing publication authorization remains valid. The operator's later explicit order also authorizes branch consolidation and normal `dev` publication followed by promotion/publication of tested `dev` to `main`, including existing CI/release effects; see [the consolidation plan](2026-11-08-branch-consolidation.md). No force push, branch deletion, unrelated-project change or service restart is authorized by this plan.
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
- [x] Run the targeted tests and typecheck, distinguish executor restrictions from assertion failures, then have the lead inspect and commit this checkpoint.

## Task 2: Make the verification fixture independent of PATH length

Owner: implementer; `tests/verify.test.ts` only.

- [x] Reproduce the current failure with an inherited PATH longer than the 500-character capture cap, without modifying the active worker's HOME or dropping assertions.
- [x] Emit compact facts for the first PATH component and secret absence, or check those facts inside the fixture command. Preserve the cap and all four original invariants in AC4.
- [x] Verify the regression with long and ordinary PATH values and the existing truncation behavior. Have the lead inspect and commit the checkpoint.

## Task 3: Complete executor verification and publication

### Later verification repair: already-aborted command launch

Owner: command-runner implementer; `src/engine/run-command.ts` and `tests/run-command.test.ts` only. The full-suite log `/tmp/neo-all-network-final-tests.log` records `EBADF: epoll_ctl` while accessing `proc.exited` in the already-aborted test. Source order shows that access precedes `stop()`, so a kill-before-subscribe explanation is unproven. The concrete defect is that a cancelled-before-start operation still starts a child and installs pipe/exit watchers.

- [ ] Add a deterministic failing test proving an already-aborted valid request never invokes `Bun.spawn` (scoped spy restored in `finally`, or a guaranteed missing executable with an asserted absence of `spawnError`). Preserve empty-command validation precedence.
- [ ] After empty-command validation and before environment construction/spawn, return the existing cancelled-result shape: null exit, empty output, no timeout/truncation/spawn error, measured duration. Retain the post-spawn abort check for races and existing live process-group cleanup.
- [ ] Run the command-runner suite after other full-suite execution finishes; preserve live-abort, timeout-zero, output-drain, escaped-pipe, environment and capture-cap assertions. Review and commit the targeted repair.
- [ ] Verify the intended final tree with frozen checks. Record any remaining native subprocess failure separately; this repair does not prove a general Bun epoll race fixed or explain the historical zero-timeout hang.

Owner: lead; coordination, evidence and publication only.

- [ ] Resolve request #944 to obtain a supported executor; provide the final SHA, exact frozen commands and required Docker/browser/IPC capabilities. Do not invent a host-shell bypass.
- [ ] Reproduce and resolve the nine high scan findings through the supported security route. If a scanner code correction is needed, design its scope and coverage separately before implementation; do not weaken the current gate.
- [x] Obtain final planner review of Tasks 1/2 and address concrete findings.
- [ ] Run frozen install, `bunx tsc --noEmit`, `bun test --timeout 30000` and the normal publication security gate against the intended final SHA. Preserve full logs and confirm exit statuses.
- [ ] Recheck branch/remote ancestry and same-SHA CI, push only `refs/heads/dev:refs/heads/dev` normally with the installed hook, then verify live remote SHA and report CI state. No new approval is required for this authorized scope.
- [ ] If a real dependency remains, report it exactly and call `report` with the truthful status; never claim a blocked or skipped gate passed.

## Local repair evidence (2026-11-08)

The transport, cleanup and PATH failures were reproduced before their repairs (`/tmp/neo-1289-probe-red.log`, `/tmp/neo-1289-cleanup-red.log`, `/tmp/neo-1289-path-red.log`). After repair: 18 deterministic lifecycle tests pass; both PATH variants pass; the complete verifier test file has 37 pass, 0 fail; typecheck exits 0. Logs: `/tmp/neo-1289-probe-green.log`, `/tmp/neo-1289-path-green.log`, `/tmp/neo-1289-verify.log`, `/tmp/neo-1289-typecheck.log`.

The complete updater system test file has 20 pass, 2 fail: its real MCP success and timeout exchanges remain prevented by executor `EPERM` on child stdio (`/tmp/neo-1289-update-sys.log`). Their assertions were preserved. This is partial local verification, not a green full suite or publication gate.

## Execution checkpoint: resume after branch consolidation (2026-11-08)

Tasks 1 and 2, including their final verification/review/commit steps, are complete locally in `21e671adb5807c6b9d624927798cdc04916f46e9`. Final planner reviews addressed cleanup failures and confirmed the PATH fixture retained its assertions and output cap. The three stale checkboxes above are reconciled against those commits, reviews and saved logs; no implementation or test was repeated merely to update this record. This is a progress-only documentation correction, with no new domain term or ADR decision.

The separately designed scanner correction is committed in `26b47eff079d98507e1c79914e891fbdd5bcf37e` under ADR-0104 and [its own plan](2026-11-08-push-trivy-committed-tree.md). Its 44 targeted tests pass. The corrected publication snapshot excludes the nine old finding paths because they are untracked, while retaining every committed entry. This proves the input correction; it does not clear the actual pinned-scanner gate or install the reviewed kit on the host.

The later normal consolidation merge is `cfc74114df05f3787529521d2e85150071040c23`. Every inventoried local and remote branch tip is an ancestor of that local `dev`. It also preserves the distinct CCR recovery notice and repairs stopped-run output completion through current interfaces. Install and typecheck exited 0 on that commit. The frozen full suite exited 1: **7,436 pass, 18 skip, 245 fail**, with no new failure names (`/tmp/neo-1290-final-tests.log`, `/tmp/neo-1290-final-failure-comparison.json`). All 245 remaining failures are traced executor restrictions: 228 listener fixtures, 8 home/cache writes, 3 child-IPC cases, 5 browser launches and 1 denied user-manager bus connection. The prior verifier timeout passed in this run; its historical cause is not inferred from that pass.

Task 3 remains blocked, in its original order:

1. **Supported execution:** request #944 is still open. Fresh probes on this resume again deny `/var/run/docker.sock` and OS socket creation. Consultation #948 confirms no supported executor API, invocation schema or target selector is exposed. A shared browser alone cannot supply the missing fixture/IPC/job/Docker capabilities. The executor must provide isolated writable home/cache/temp directories, Bun IPC/listeners, browser access and permitted scoped detached-job execution.
2. **Real security scan:** run the reviewed kit/helper and verify normal hook identity with actual Docker access; preserve the existing baseline and findings. A skipped scanner is not a pass. Do not bypass the scoped job launcher: its detected user-service bus is inaccessible here (`/tmp/neo-1290-detached-diagnostic.log`).
3. **Complete verification and publication:** rerun the complete frozen gates on the intended publication commit through that supported executor, then perform the already authorized normal publication sequence. No push or main promotion has occurred. Repeating the unchanged implementation's full suite in this same restricted executor would not resolve the dependency.
4. **Run status:** the active tool set does not expose `report`. The blocked disposition and exact dependencies have been communicated through project notes; the combined report-and-tool-call checkbox remains unchecked until its required tool call can be made truthfully.

No gate, check policy, assertion, security baseline or hook has been weakened. Generated evidence remains untouched. Publication authorization is not the blocker and requires no repeat confirmation.
