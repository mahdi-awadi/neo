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
- Operator authorization covers this configuration change and controlled activation plus the existing publication sequence. Capability evidence still requires a supported executor.

## Review focus

- Direct judge/summary calls bypass worker profiles but must receive the global policy.
- Read-only native profiles must not be replaced by legacy sandbox flags or gain metadata/socket writes.
- Customer/tainted handoffs construct `neo` orders and must retain restrictive lineage.
- Old hostname lists must not silently defeat public mode; Docker remains independently privileged.
- Claude network overlays must preserve filesystem, credentials and managed denied-domain rules.

## Task 1: Shared policy, configuration and native profile

Owner: core implementer. Files: create `src/engine/worker-network.ts` and `tests/worker-network.test.ts`; modify `src/config.ts`, `src/daemon.ts`, `src/engine/codex-workspace.ts`, `tests/config.test.ts`, `tests/codex-workspace.test.ts`. Coordinate imports/signatures with Task 2; do not edit its files.

Interfaces: export `DEFAULT_WORKER_NETWORK_CFG`, `readWorkerNetworkCfg(raw, warn)`, `configureWorkerNetwork(cfg)` and `effectiveWorkerNetwork(order, deps): "public" | "disabled" | "restricted"`. Configuration shape is `{ ownWork: "public" | "disabled" }`. Extend existing Codex preparation/encoder with optional fourth options `{ sandboxMode: "read-only" | "workspace-write", network: "public" | "disabled" | "restricted" }`; keep three-argument callers valid with omitted options defaulting to writable/public and the legacy third hostname-list argument ignored in every mode. `restrictedWorkerNetwork?: boolean` is an engine-owned marker consumed by classification.

- [ ] Write failing policy tests for absent/default public configuration, explicit public/disabled, malformed values, direct callers, source/lane/ingress restrictions and an explicit restrictive marker winning over public mode.
- [ ] Implement the small policy module and configuration parsing; install the default unconditionally at daemon boot. Test reset must prevent configuration leaking between fixtures.
- [ ] Write failing native-profile tests for public wildcard literal serialization, full HTTP methods, no private/local access, non-repository folders and read-only profiles with no writable metadata/socket grants.
- [ ] Implement profile composition using the existing wrapper/encoder. Public mode ignores legacy hostname narrowing; disabled plus writable Docker refuses, public plus explicit valid writable Docker preserves existing privilege, and bad sockets never fall back.
- [ ] Run `bun test tests/worker-network.test.ts tests/config.test.ts tests/codex-workspace.test.ts` and typecheck; lead reviews results/diff and commits the core checkpoint.

## Task 2: Common SDK launch and restrictive lineage

Owner: SDK implementer. Files: `src/engine/session-runner.ts`, `src/engine/context-policy.ts`, `tests/session-runner.test.ts`, relevant `tests/context-policy*.test.ts`; adjust `src/engine/dispatch.ts` only for obsolete explicit side-lane network denial and necessary restrictive lineage. Coordinate with Task 3 before editing dispatch tests.

Interfaces: consume Task 1's effective policy and profile options. Add `restrictedWorkerNetwork?: boolean` to `RunDeps`; the marker is internal, never a user prompt or SDK option. Both common entry paths and per-turn/resume preparation must use the effective policy.

- [ ] Write failing SDK-capture tests for direct own-work calls, company/new/resumed turns, read-only side lanes, restricted source/lane/ingress and preserved native helper configuration.
- [ ] Make profile-backed writable and read-only Codex launches omit competing legacy sandbox/network options. Retain all other side-lane approvals, tool/MCP restrictions and filesystem behavior; always prepare a profile for explicitly public own-work launches.
- [ ] Write failing Claude option tests, then merge only supported network intent for public own-work, preserve restricted sandbox objects, and fail closed for disabled mode when network denial cannot be enforced. No sandbox disabling or governor change.
- [ ] Write a failing customer-driven handoff test with a fresh `neo` order; propagate restrictive lineage from the original session after caller overrides. Leave normal customer verification/routing and tainted tools unchanged.
- [ ] Run the affected session/lineage suites and typecheck; lead reviews and commits the SDK checkpoint.

## Task 3: All-path regressions, documentation and activation evidence

### Review repair: governed public read-only execution

- [ ] Add failing tests for public Codex requests carrying a read-only side lane, explicit read-only sandbox, or standard deny-list; each selects governed Claude before any Codex factory runs. Cover both single and live entry points, direct callers, foreign resume IDs, and restricted/disabled/writable cases that must not switch.
- [ ] Share a pure effective-provider decision between profile preparation and the common runner. Apply it before provider-specific profile fields. Preserve lane restrictions, tools, filesystem fences, budgets and lineage. Keep configured Claude fallback model/environment available for a late common-boundary conversion, rather than sending GPT model names or a Codex-filtered configuration to Claude. Existing configuration and model pins own model choice.
- [ ] Expose the effective provider in run/session results and bounded diagnostic events. Persist SDK IDs under that provider in dispatch/pipeline; use it for provider-specific API wait accounting and spend. Do not silently fork/resume a foreign provider session or lose the current brief.
- [ ] Exercise real Claude governor callbacks in captured SDK options: read-only public runs still deny Git writes and other lane-forbidden actions; judges/consults retain the no-shell/no-write deny-list. Add provider-model/resume/accounting regressions and update stale ADR-0078/SDK documentation claims with a supersession note.
- [ ] Fix the Claude ambient configuration gap by always emitting the public network-only overlay, including when no caller sandbox was supplied; retain ambient enablement/filesystem and managed-deny controls. Review fixes before final verification.
- [ ] Preserve explicit strict or deny-all sandbox network settings at the shared effective-network seam, including copied customer sandboxes without separate customer markers. Keep CH.1's exact customer-sandbox assertion; update only its superseded ordinary-operator no-sandbox expectation to the network-only overlay. Add strict-empty, strict-narrow, wildcard-deny and both-entry-point coverage without weakening customer isolation.
- [ ] Verify global disabled own-work mode wins over a supplied narrow host allowlist, including malformed global configuration. Preserve customer/tainted isolation independently.
- [ ] Preserve former Codex read-only side lanes' helper/MCP/ambient configuration exclusions in the governed adapter, using existing SDK settings-source and tool-deny controls while retaining Neo's own governor hooks. Inspect final SDK options, not only dispatch inputs.

Owner: integration implementer. Files: `tests/{pipeline,dispatch,loops,todo-lanes,worker-profile}.test.ts` and other existing direct-launch fixture files only where needed; `docs/CONFIG.md`, `config.example.json`. After the core stabilizes, the lead may delegate `tools/verify-codex-workspace.ts` and related harness tests to that implementer for the existing-harness extension. Planner owns spec/plan/ADR status text; lead owns checklist evidence.

- [ ] Add regressions for interactive launch/resume, company/project paths, dispatch/read-only lane, loop/observe, consult/review and direct summary/judge coverage at the common seam. Update superseded own-work network-denial expectations without deleting filesystem, customer or tool assertions.
- [ ] Define supported-host smoke evidence using the existing native harnesses; if needed, extend `tools/verify-codex-workspace.ts` with explicit read-only and public/disabled modes after core integration. Exercise public networking separately from forbidden project writes, local/private sockets and host-process signals; retain explicit restricted-profile coverage. No new execution service or sandbox workaround.
- [ ] Document default public mode, invalid/disabled behavior, old hostname-field deprecation, independent Docker privilege, customer exception and fresh-process activation. Update the nonsecret example configuration.
- [ ] Run targeted regression suites and typecheck. Lead inspects diffs/results, obtains final planner and manual input/security review, addresses findings and commits.
- [ ] Run complete frozen install/typecheck/tests and actual security gates at the intended final commit; classify failures from evidence, never by assumption. Preserve logs and leave unavailable gates open.
- [ ] Use the supported host route to apply the nonsecret mode and controlled graceful activation, then collect boot SHA and primary/read-only worker internet/negative-security smoke evidence from the spec. If no executor/control is exposed, record that exact dependency without bypassing it.
- [ ] Once gates pass, finish the authorized normal dev/main publication sequence and verify live remote SHAs plus same-SHA CI/release state. Do not infer publication or activation from cached refs or source-only tests.
