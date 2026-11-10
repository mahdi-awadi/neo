# Own-Work Public Internet Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans task by task. The lead verifies/reviews/commits; implementers preserve one another's changes and own only assigned files.

**Goal:** Apply the operator-authorized public-internet default to all future own-work coding-agent sessions without weakening independent security controls.

**Architecture:** One shared network-policy module feeds the existing common SDK launch seam. Native Codex filesystem profiles compose with networking; Claude network options preserve its existing sandbox and governor. Restricted lineage survives handoffs.

**Tech Stack:** Existing Bun/TypeScript, pinned Claude/Codex SDKs and Codex managed proxy. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-08-own-work-public-internet.md`; ADR-0106.

## Global constraints

- Default own-work mode is `public`, as newly ordered; malformed supplied configuration fails closed. No secret-file reads/prints or active-sandbox escape.
- Preserve filesystem fences, customer/tainted isolation, credential restrictions, approval/tool policies, frozen checks, scanner gates and project scope `/home/neo`.
- No ad hoc proxy, host DNS change, network-marker trick, force push, competing daemon or interrupted migration.
- This retry authorizes local completion and verification. Historical activation/publication statements below are not fresh operational approval: controlled restart, push/merge/pull, workflow launch/retry, image/artifact publication and deployment require fresh specific operator approval, passing gates and a supported executor. No such action is performed by this local execution.

## Review focus

- Direct judge/summary calls bypass worker profiles but must receive the global policy.
- Read-only native profiles must not be replaced by legacy sandbox flags or gain metadata/socket writes.
- Customer/tainted handoffs construct `neo` orders and must retain restrictive lineage.
- Old hostname lists must not silently defeat public mode; Docker remains independently privileged.
- Claude network overlays must preserve filesystem, credentials and managed denied-domain rules.

## Task 1: Shared policy, configuration and native profile

Owner: core implementer. Files: create `src/engine/worker-network.ts` and `tests/worker-network.test.ts`; modify `src/config.ts`, `src/daemon.ts`, `src/engine/codex-workspace.ts`, `tests/config.test.ts`, `tests/codex-workspace.test.ts`. Coordinate imports/signatures with Task 2; do not edit its files.

Interfaces: export `DEFAULT_WORKER_NETWORK_CFG`, `readWorkerNetworkCfg(raw, warn)`, `configureWorkerNetwork(cfg)` and `effectiveWorkerNetwork(order, deps): "public" | "disabled" | "restricted"`. Configuration shape is `{ ownWork: "public" | "disabled" }`. Extend existing Codex preparation/encoder with optional fourth options `{ sandboxMode: "read-only" | "workspace-write", network: "public" | "disabled" | "restricted" }`; keep three-argument callers valid with omitted options defaulting to writable/public and the legacy third hostname-list argument ignored in every mode. `restrictedWorkerNetwork?: boolean` is an engine-owned marker consumed by classification.

- [x] Write failing policy tests for absent/default public configuration, explicit public/disabled, malformed values, direct callers, source/lane/ingress restrictions and an explicit restrictive marker winning over public mode.
- [x] Implement the small policy module and configuration parsing; install the default unconditionally at daemon boot. Test reset must prevent configuration leaking between fixtures.
- [x] Write failing native-profile tests for public wildcard literal serialization, full HTTP methods, no private/local access, non-repository folders and read-only profiles with no writable metadata/socket grants.
- [x] Implement profile composition using the existing wrapper/encoder. Public mode ignores legacy hostname narrowing; disabled plus writable Docker refuses, public plus explicit valid writable Docker preserves existing privilege, and bad sockets never fall back.
- [ ] Run `bun test tests/worker-network.test.ts tests/config.test.ts tests/codex-workspace.test.ts` and typecheck; lead reviews results/diff and commits the core checkpoint.

## Task 2: Common SDK launch and restrictive lineage

Owner: SDK implementer. Files: `src/engine/session-runner.ts`, `src/engine/context-policy.ts`, `tests/session-runner.test.ts`, relevant `tests/context-policy*.test.ts`; adjust `src/engine/dispatch.ts` only for obsolete explicit side-lane network denial and necessary restrictive lineage. Coordinate with Task 3 before editing dispatch tests.

Interfaces: consume Task 1's effective policy and profile options. Add `restrictedWorkerNetwork?: boolean` to `RunDeps`; the marker is internal, never a user prompt or SDK option. Both common entry paths and per-turn/resume preparation must use the effective policy.

- [x] Write failing SDK-capture tests for direct own-work calls, company/new/resumed turns, read-only side lanes, restricted source/lane/ingress and preserved native helper configuration.
- [x] Make profile-backed writable and read-only Codex launches omit competing legacy sandbox/network options. Retain all other side-lane approvals, tool/MCP restrictions and filesystem behavior; always prepare a profile for explicitly public own-work launches.
- [x] Write failing Claude option tests, then merge only supported network intent for public own-work, preserve restricted sandbox objects, and fail closed for disabled mode when network denial cannot be enforced. No sandbox disabling or governor change.
- [x] Write a failing customer-driven handoff test with a fresh `neo` order; propagate restrictive lineage from the original session after caller overrides. Leave normal customer verification/routing and tainted tools unchanged.
- [x] Run the affected session/lineage suites and typecheck; lead reviews and commits the SDK checkpoint. Existing SDK implementation recovered; accounting regressions and fixture repairs checkpointed by this retry.

## Task 3: All-path regressions, documentation and activation evidence

### Review repair: governed public read-only execution

- [x] Add failing tests for public Codex requests carrying a read-only side lane, explicit read-only sandbox, or standard deny-list; each selects governed Claude before any Codex factory runs. Cover both single and live entry points, direct callers, foreign resume IDs, and restricted/disabled/writable cases that must not switch.
- [x] Share a pure effective-provider decision between profile preparation and the common runner. Apply it before provider-specific profile fields. Preserve lane restrictions, tools, filesystem fences, budgets and lineage. Keep configured Claude fallback model/environment available for a late common-boundary conversion, rather than sending GPT model names or a Codex-filtered configuration to Claude. Existing configuration and model pins own model choice.
- [x] Expose the effective provider in run/session results and bounded diagnostic events. Persist SDK IDs under that provider in dispatch/pipeline; use it for provider-specific API wait accounting and spend. Do not silently fork/resume a foreign provider session or lose the current brief.
- [x] Exercise real Claude governor callbacks in captured SDK options: read-only public runs still deny Git writes and other lane-forbidden actions; judges/consults retain the no-shell/no-write deny-list. Add provider-model/resume/accounting regressions and update stale ADR-0078/SDK documentation claims with a supersession note.
- [x] Fix the Claude ambient configuration gap by always emitting the public network-only overlay, including when no caller sandbox was supplied; retain ambient enablement/filesystem and managed-deny controls. Review fixes before final verification.
- [x] Preserve explicit strict or deny-all sandbox network settings at the shared effective-network seam, including copied customer sandboxes without separate customer markers. Keep CH.1's exact customer-sandbox assertion; update only its superseded ordinary-operator no-sandbox expectation to the network-only overlay. Add strict-empty, strict-narrow, wildcard-deny and both-entry-point coverage without weakening customer isolation.
- [x] Verify global disabled own-work mode wins over a supplied narrow host allowlist, including malformed global configuration. Preserve customer/tainted isolation independently.
- [x] Preserve former Codex read-only side lanes' helper/MCP/ambient configuration exclusions in the governed adapter, using existing SDK settings-source and tool-deny controls while retaining Neo's own governor hooks. Inspect final SDK options, not only dispatch inputs.

Owner: integration implementer. Files: `tests/{pipeline,dispatch,loops,todo-lanes,worker-profile}.test.ts` and other existing direct-launch fixture files only where needed; `docs/CONFIG.md`, `config.example.json`. After the core stabilizes, the lead may delegate `tools/verify-codex-workspace.ts` and related harness tests to that implementer for the existing-harness extension. Planner owns spec/plan/ADR status text; lead owns checklist evidence.

- [x] Add regressions for interactive launch/resume, company/project paths, dispatch/read-only lane, loop/observe, consult/review and direct summary/judge coverage at the common seam. Update superseded own-work network-denial expectations without deleting filesystem, customer or tool assertions.
- [x] Define supported-host smoke evidence and extend the existing `tools/verify-codex-workspace.ts` public/read-only diagnostic with host-preflighted TCP/Unix/signal negatives, actual-profile scope, bounded process-tree cleanup and regression tests. Retain the existing restricted-profile diagnostic; introduce no executor or sandbox workaround.
- [ ] On a supported host, execute the native diagnostics for public writable/read-only and disabled/restricted profiles. Exercise public networking separately from forbidden project writes, local/private sockets and host-process signals; report explicit Docker/direct-network scope separately.
- [x] Document default public mode, invalid/disabled behavior, old hostname-field deprecation, independent Docker privilege, customer exception and fresh-process activation. Update the nonsecret example configuration.
- [x] Run targeted regression suites and typecheck. Lead inspects diffs/results, obtains final planner and manual input/security review, addresses findings and commits.
- [ ] Run complete frozen install/typecheck/tests and actual security gates at the intended final commit; classify failures from evidence, never by assumption. Preserve logs and leave unavailable gates open.
- [ ] After fresh specific operational approval and passing gates, use the supported host route for nonsecret mode and graceful activation. Collect exact boot SHA and fresh primary/governed-read-only capability evidence through their permitted tools; native read-only diagnostics are a separate result. If no executor/control is exposed, record that dependency without bypassing it.
- [ ] Once gates pass, obtain fresh specific operator approval for the concrete normal dev/main merge/push sequence and downstream CI/release effects before executing it. Verify live remote SHAs and same-SHA CI/release state. Historical standing approval and this plan are not permission; cached refs and source-only tests are not publication or activation evidence.


## Resumed execution audit — 2026-11-10

Recovery base: `ed697eb49e29deda1b8855c33ca7995ba3053a71` on dev; only pre-existing untracked `a.txt`. The unrelated detached `/tmp/neo-idx` worktree is preserved. History confirms this plan was already approved for local execution; implementation exists in ancestor `51707b3`, with review repairs in `4ca66c9`. Checked source/test rows therefore record recovered implementation rather than a new build or invented historical failing-first log. New harness work has its own observed red/green evidence.

Task 1 source: `worker-network.ts`, standard config/daemon boot installation, native permission-profile composition and their existing tests are present. Fresh core/harness audit: 102 pass and one Unix-listener fixture failure before profile preparation (`tests/codex-workspace.test.ts:89`), `/tmp/neo-public-plan-audit-tests.log`. This is not a green gate; the original fixture is preserved.

Task 2/source integration: both shared SDK entry points, resumed/direct paths, strict sandbox precedence, restricted handoff lineage, governed public read-only fallback and actual provider identity are present. New accounting regressions exercise dispatch's provider-scoped hold/wake after a configuration flip and actual spend-sink booking by both runners. Sink `claude` and SDK/API-wait `subscription` are distinct existing labels, not renamed providers. Existing todo fixtures were corrected to emit actual launch facts and use the alias map normal config loading supplies; assertions and the original 60 ms wait remain intact. Final affected four-suite result: 320 pass, 0 fail, 1,124 assertions, with typecheck exit 0 (`/tmp/neo-public-accounting-final-four.log`, `/tmp/neo-public-accounting-typecheck.log`).

Ruling: native public-policy diagnostics do not establish a live governed read-only worker. That facade forbids Bash, helpers and ambient/MCP additions. Its activation probe uses only already permitted read tools through the normal governor/approval flow; shell git/curl remain primary-worker probes. A blocked or absent permitted network tool is reported unverified, never bypassed.

Ruling: the explicit privileged Docker profile intentionally differs from managed public-proxy networking. Negative private/socket/signal diagnostics must follow the actual generated capability and state their scope, not fail the documented Docker opt-in or claim its direct network is proxy-isolated. Existing restricted native diagnostics remain unchanged.

Fresh read-only GitHub inspection found no open PRs (therefore no open-PR review comments to resume). Both remote dev and main resolve to `ce8b4e6c572f018e7e320ed71a93f198b057bca7`; these are API results, not cached refs. The only returned recent workflow is completed/success `29445763124` on `cf3696efbef5b262b0eb8fe5a633e8e30a923924`, a dynamic dependency graph update, not verification of local dev. No workflow was launched/retried.

A bounded read-only `engine_boots` query returned latest recorded boot `679efd73ca69023302e2f2e4019068e8860af3eb`, branch dev, at 2026-11-09T19:34:36.038Z, Claude SDK 0.3.316. This record is not independent proof of a currently alive process, effective network configuration or fresh-worker connectivity. No secret/config file, authentication cookie or full ledger record was read. The runtime mode has no existing public status getter; authenticated `/api/state` exposes abbreviated build identity, and graceful activation is the existing authenticated `/reload` lifecycle. No activation or publication is performed during this local execution.

New harness red/green and review: 10 pass, 0 fail, 64 assertions (`/tmp/neo-public-harness-round1-green.log`); typecheck exit 0. Planner review accepted post-denial host rechecks, generated-profile scope, compound timeout budgets, owned descendant cleanup and orchestration coverage. Manual input/security review found no injection or authority-expansion issue; scanner clearance remains separate. The actual file-scan command returned exit 0 with `docker unavailable — security scan skipped` (`/tmp/neo-public-security-file.log`), which is unavailable scanner evidence, not a clean scan.

The wider ten-suite run returned 560 pass / 1 fail / 2,024 assertions (`/tmp/neo-public-final-affected.log`). The existing timed-out dispatch test assumed a 60 ms settling sleep implied watchdog completion; an isolated passing rerun did not clear the failed cohort. A planner-owned temporary diagnostic reproduced the scheduling mechanism (`/tmp/neo-public-dispatch-scheduling-repro.log`): event-loop delay can make that older assertion timer fire before the newly scheduled grace timer. The repair uses existing `hooks.onEnd` completion while retaining stall/grace values, registry assertions and the runner deadline; production lifecycle code is unchanged.

After the completion-signal repair, the same unfiltered ten-suite cohort passed: 561 pass, 0 fail, 2,029 assertions (`/tmp/neo-public-final-affected-repaired.log`), full typecheck exit 0 (`/tmp/neo-public-final-typecheck-repaired.log`). The targeted watchdog test passed with its original three assertions plus three explicit stall outcomes. Final planner code review returned no findings and approved the local checkpoint/frozen verification; it did not approve operational actions or clear unavailable gates.

## Final local checkpoint and remaining gates

Implementation/review checkpoint: `63e35b342ac32446d87af37cd9dd1de95777b1c9` on dev. This checkpoint contains all new source/test changes from the retry; the following evidence update changes documentation only.

A detached, secret-free committed checkout at `/tmp/neo-public-verification-t0ofdlic` used an isolated HOME/cache/tmp and an exact existing `node_modules` artifact. `package.json` and `bun.lock` matched the source checkout byte-for-byte (SHA-256 `136c26157eec500e7df0a41b33eedb99bdb2fec3ab8f9dedec8a6876c58e567e` and `2eb1b5f1410ff16726641de8170fb7d3b003938131d64fc2bebfc461e9502abb`). No `.env` was present; no secret file was read or copied. The tracked checkout remained clean.

- Frozen install: `bun --no-env-file install --frozen-lockfile`, exit 0, 125 installs/137 packages checked with no changes; `/tmp/neo-public-clean-install.log`.
- Full typecheck: `bunx tsc --noEmit`, exit 0; `/tmp/neo-public-clean-typecheck.log`.
- Exact whole suite: `bun --no-env-file test`, attempted once without a wrapper, filters or retries. The executor terminated transport with `Network access to "127.0.0.1" was blocked: local/private network addresses are blocked by the sandbox policy.` The partial log has one failure at `tests/codex-mcp-bridge.test.ts:10`: expected the local MCP server's unauthorized 401, received a policy-generated 403. No completed suite exit code or final counts exist; this is not a passing gate. Logs: `/tmp/neo-public-clean-tests.log`, `/tmp/neo-public-clean-tests-transport.txt`. No owned test runner remained afterward.
- Actual installed security-kit file and committed-range push-mode scans each returned exit 0 with `docker unavailable — security scan skipped`. This invokes the scanner only, not Git push. Both gates remain unavailable, not cleared. Logs: `/tmp/neo-public-clean-security-file.log`, `/tmp/neo-public-clean-security-push.log`; the ordinary commit hook reported the same skip. No baseline/hook or frozen check was changed.

Classification: the dispatch settling-sleep defect and stale todo fixtures were actionable test defects, repaired and verified with the full affected cohort. The Unix listener fixture failure, explicit localhost policy rejection, unavailable Docker scanner and absent host lifecycle/executor route are environment/control blockers; the original tests and assertions remain intact. New native negatives have unit/regression coverage, not actual sandbox or live-worker clearance.

Exact external dependency: a supported Neo test/diagnostic executor allowing owned Unix/TCP fixtures and local MCP requests, authorized native Codex sandbox/proxy operation, and access to the existing digest-pinned Docker scanners. The existing authenticated lifecycle/config route must then collect the intended exact boot SHA, effective public mode, fresh primary and governed read-only evidence with existing permitted tools, and restricted/customer negative evidence. Resource consultation #994 returned an API billing error and exposed no executor; #993 records the earlier related localhost/scanner dependency. No outer proxy/DNS/network restriction was bypassed, no new service was introduced and no active engine was killed.

Activation and any concrete dev/main publication remain separate operational actions requiring fresh specific approval and passing gates. No push, merge/pull, workflow launch/retry, image publication, restart or deployment occurred in this retry. Existing unrelated `a.txt` and `/tmp/neo-idx` were preserved. Source is built/committed locally; full verification, activation and publication are not complete.

Final planner evidence review approved the classifications and unchecked gates with no demonstrated remaining actionable local defect. The owned clean verification worktree was removed normally after all checks stopped; only the unrelated `/tmp/neo-idx` worktree remains. Outcome: blocked on external verification, locally implemented but not fully verified or live.

Historical verification carryforward: the older integrated `tests/run-command.test.ts:170` explicit-zero-timeout output-drain failure (5,001 ms) remains **unresolved** despite its historical isolated/file passes. The `51707b3` pre-abort repair did not change output draining, and the later externally aborted whole-suite attempt did not clear this failure. Carry it separately from the environment/control blockers above; neither the affected-cohort pass nor the prior final-review wording establishes it fixed. The [superseded project-network plan](2026-11-08-codex-network-policy.md#current-reconciliation--2026-11-10) preserves the original evidence; existing supported-executor request **#995** owns the external dependency.
