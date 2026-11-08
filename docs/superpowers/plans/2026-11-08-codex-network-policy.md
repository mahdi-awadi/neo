# Codex Project Network Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans task by task. The lead reviews, verifies and commits; each implementer owns only its assigned files and preserves others' work.

**Goal:** Give an explicitly configured project's writable Codex turns managed access to exact network hosts, independently of Docker, and unblock the supported route toward #1290 publication.

**Architecture:** Extend the existing project configuration → RunDeps → workspace preparation → native Codex profile path. Keep the private launcher as the only serializer for literal dotted hostname keys and retain all existing filesystem and read-only restrictions.

**Tech Stack:** Existing Bun/TypeScript, pinned Codex SDK/CLI and native managed network proxy; no new dependency.

**Spec:** `docs/superpowers/specs/2026-11-08-codex-network-policy.md`

## Global constraints

- Follow all six acceptance criteria and ADR-0105. No global networking default, direct-network fallback, Docker grant or active-sandbox escape.
- Preserve frozen checks, security baseline/hooks, generated evidence and unrelated pending work. Do not edit secrets or live machine configuration.
- Existing specific authorization covers normal dev/main publication and its existing effects after passing gates; it does not grant force pushes, branch deletion, unrelated-project changes or direct service restart.
- Source completion, supported-host activation, passing verification and publication are separate facts. Tick only completed steps with evidence.

## Review focus

- One invalid hostname among valid names must not leave a partial grant or direct Docker fallback.
- Literal dots must survive wrapper/SDK serialization without turning a hostname into nested configuration.
- Non-repository folders need the network profile; read-only turns must never receive it.
- Project lookup on resume/dispatch/loops must not inherit another project's opt-in; missing company identity must deny the new capability without crashing existing partial-config execution.
- Combining direct Docker networking with a domain allowlist must fail rather than promise unenforced restrictions.

## Task 1: Validated policy and native profile

Owner: implementer; `src/engine/producers/git.ts`, `src/engine/codex-workspace.ts`, `tests/config.test.ts`, `tests/codex-workspace.test.ts`. The lead owns this plan's checkbox updates and commits.

Interface: `ProjectCfg.codexNetworkDomains?: string[]`; extend `prepareCodexWorkspace(folder, dockerSocket?, networkDomains?)` and `codexPermissionProfile(gitDirs, socket?, networkDomains?)` with an optional readonly hostname list. Existing callers remain valid.

- [x] Write failing tests for absent/empty lists, case normalization/deduplication, invalid and mixed lists, hostname bounds and unsafe forms from AC1. Demonstrate the current parser loses a valid requested policy.
- [x] Write failing tests for managed-network profile creation with and without Git metadata, HTTP-method mode `full` with exact domain restrictions retained, no Docker environment/socket grants, unchanged defaults/Docker-only behavior and conflicting Docker/domain policies failing preparation. Malformed domains plus Docker must remove both capabilities rather than fall back to direct networking.
- [x] Implement validation and profile preparation/encoding through the existing interfaces. Never broaden malformed input or silently choose between conflicting policies.
- [x] Extend wrapper regression tests to require one literal domain inline table for `github.com` and `api.github.com`, then add domain-map serialization alongside existing filesystem/socket tables.
- [x] Run `bun test tests/config.test.ts tests/codex-workspace.test.ts` and `bunx tsc --noEmit`; review the diff and record actual outcomes. Lead commits the independently tested policy checkpoint.

## Task 2: Project-to-turn propagation

Owner: implementer; `src/engine/session-runner.ts`, `src/engine/pipeline.ts`, `src/engine/dispatch.ts`, `src/engine/loops.ts`, corresponding `tests/session-runner.test.ts`, `tests/pipeline.test.ts`, `tests/dispatch.test.ts`, `tests/loops.test.ts`, `tests/todo-lanes.test.ts`, and `tests/worker-profile.test.ts` only where existing fixtures need it. `docs/CONFIG.md` belongs to this step.

Interface: `RunDeps.codexNetworkDomains?: string[]` and its `codexWorkspaceFactory` receive the policy prepared in Task 1. Pass it at the existing named-project Docker selection sites; restrict the capability to writable project turns.

- [x] Add failing propagation tests for interactive launch/resume, dispatch and loops, another project's settings, company and read-only paths. A native-profile SDK client must contain exact domains but no competing legacy network option.
- [x] Wire the project field through all relevant launch paths and workspace preparation; strip per-domain dotted override keys from the SDK configuration when the real wrapper owns serialization.
- [x] Prove read-only turns ignore the grant, failed preparation does not launch a client, and each writable turn prepares its own policy. Preserve existing native profile, Docker and planner behavior.
- [x] Document the field, exact-host validation, default denial, Docker conflict, named-project scope, separate publication approval and new-launch requirement in `docs/CONFIG.md`.
- [x] Run the changed targeted suites and `bunx tsc --noEmit`, review the diff and record actual results. Lead commits the propagation/documentation checkpoint.
- [x] Repair the full-suite company-identity regression with failing-first coverage for missing, nonstring and blank `companyFolder` alongside configured domains: no network grant and no loop crash. Retain the existing P.6 partial-config test unchanged; rerun `tests/loops-w4.test.ts`, loop/wiring regressions and typecheck, then obtain final source review.

## Task 3: Review, supported activation and publication

Owner: lead; no new diagnostic CLI or runtime-permission workaround.

- [x] Obtain final planner review and input/security review covering validation, privilege scope, wrapper serialization and all launch paths; address findings and record review evidence.
- [ ] Run required verification and repository security gates for the intended final commit on a supported executor. Preserve exit codes and logs; the prior 245 environment failures and scanner unavailability are not passes.
- [ ] Arrange supported host activation of the repaired code and Neo-only `github.com` policy through the established owner route. Verify the new worker's build/policy identity; perform the exact allowed/denied network and existing filesystem smoke checks in the spec. If unavailable, leave this step open and record the precise dependency.
- [ ] Resume the existing consolidation plan's normal dev publication, tested dev-to-main promotion and main publication after all gates pass. Verify live remote dev/main SHAs, same-SHA checks and release state; report any remaining work without claiming cached refs or source-only code is live.

## Initial evidence

Read-only investigation traced the restriction to `codex-workspace.ts` emitting networking only for Docker, `session-runner.ts` intentionally suppressing the legacy SDK network setting under native profiles, and project configuration lacking an independent opt-in. The installed SDK serializes `networkAccessEnabled` as legacy `sandbox_workspace_write.network_access`, so using that option would reintroduce competing policy. Official native configuration supports managed proxy domain allowlists; hostname maps require the existing wrapper's literal-key technique. No implementation or activation step is completed by writing this plan.

## Local repair evidence (2026-11-08)

Core TDD logs `/tmp/neo-network-core-{red,ip-red,local-red,fallback-red,rpc-red,green}.log` demonstrate the initial missing capability and subsequent unsafe-form, Docker fallback and HTTP-method regressions failing before their fixes. Final core suite: 80 pass, 0 fail. Wiring final targeted suite: 13 pass, 0 fail, `/tmp/neo-network-wiring-final-full-methods.log`. Final typecheck exited 0, `/tmp/neo-network-final-typecheck.log`; frozen install exited 0, `/tmp/neo-network-final-install.log`. Lead inspected both diffs and test output. Planner final source and manual input/security review found no remaining must-fix issue; this is not a claim that the unavailable native `/security-review` tool ran.

Initial implementation checkpoint: `b0541c99528c5b623706ed28f6f2bf8a8635628c`. The first exact full `bun test` exited 1: 7,453 pass, 18 skip, 247 fail, 1 error, 7,718 tests. Of the failures, 245 match the prior executor failures; two additional cases were the company-identity code defect below and a changeset integration test exceeding Bun’s 5-second deadline (5,142 ms), followed by a late assertion after cancellation. The unchanged isolated changeset case passed in 3,976 ms, so no state-machine defect has been established. The corrected-source full run is pending in `/tmp/neo-network-identity-full-tests.log`. No publication or active-sandbox change follows from these local checkboxes.

The first integrated run exposed a new code regression at `src/engine/loops.ts:826`: company exclusion passed an absent `companyFolder` to `resolve`. The existing P.6 fixture at `tests/loops-w4.test.ts:122` intentionally supplies only worker/brief settings; `/tmp/neo-network-final-tests.log` records `ERR_INVALID_ARG_TYPE` before the loop worker starts. This is a source defect, separate from the previously known executor failures. The repair must fail closed for the new network capability while preserving the existing loop behavior; the targeted repair and renewed final planner/manual input-security review are complete. The new missing/empty/blank/nonstring identity regression went red then green; the original P.6 passes without fixture changes. Loop suites: 64 pass, 2 existing read-only-home executor failures, `/tmp/neo-network-identity-loops.log`; typecheck exited 0, `/tmp/neo-network-identity-typecheck.log`. Complete integrated verification remains open.
