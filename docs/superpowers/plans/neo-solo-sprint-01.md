---
approval: local-only
---

# Neo solo pilot · Sprint 1 · Ten projects in one inbox

**Approved local build.** Sprint 1 covers N01–N07. The separate unattended work request also covers local follow-up checks. See [progress](neo-solo-progress.json) for status and evidence across the backlog.
Use synthetic data, in-memory ledgers, stubbed providers and disposable Git fixtures. Use the Neo checkout only.
Do not read other projects, call providers, attach accounts, queue live work or change running services.
No merge, pull, push, CI, publication, deployment or live restart is included. Do not enable pilot
settings for existing installations. A later pilot requires separate scope.

**Demo** — Open ten projects, find one blocked decision, answer once, refresh, and prove only the
right project changed. Show usage by source and flag missing data. All of this must
work locally with zero billable calls.

**Effort** — One builder, five proposed days of six focused hours. These are estimates. Keep the
scope intact if a check needs more time. The operator reviews the demo after N07.

| Day | Work in order | Observable result |
| --- | --- | --- |
| 1 | N01 · 2h, N02 · 4h | A reproducible baseline and policy tests that reflect ADR 0126 |
| 2 | N03 · 4h, N04 · 2h | Stable limits and failing tests for paid routes |
| 3 | N04 · 4h, N05 · 2h | Paid paths blocked in the solo profile, metering fixtures written |
| 4 | N05 · 2h, N06 · 4h | Honest usage labels and a seeded console |
| 5 | N06 · 2h, N07 · 4h | A repeatable desktop and phone demo plus full local checks |

## Working agreement

Read AGENTS.md, CLAUDE.md and the relevant ADRs before edits. Baseline at planning time was
`073dcf6e`. Reconfirm on the actual revision. Consult ADRs 0089, 0102, 0107, 0113 and 0126.
Reconcile this work with the existing November v3 plans. Reuse any implemented behavior and add
coverage for gaps. Do not assume an older proposal is live.

Run commands from the repository root. Paths identify places to inspect. Write a failing test
before each behavior change, then make the smallest compatible change and run the focused checks.
Include new tests alongside the commands below. Keep demo data and logs outside tracked files.
Use the existing standard EN and AR catalogues. No test may rely on a real key, network service or
user account. A local loopback browser fixture is permitted.
For this cloud host, point PLAYWRIGHT_BROWSERS_PATH at the installed Chromium cache before
the focused browser run. Ensure the browser scenarios actually execute.

N01 records the existing red baseline. N02 and N03 form one repair batch. Retain evidence from
each step. Never declare the build complete while a full check is failing. If anything regresses,
stop and fix the cause before taking on new behavior.

## Task N01 · Freeze the baseline and reproduce failures

**Day 1 · 2h** · Local sprint approved

**Inspect** `tests/fixed-limits.test.ts`, `tests/governor-instruction-files.test.ts`, `tests/policy-prod-reach.test.ts`, `tests/session-runner-tool-output.test.ts`, `tests/main-workspace-tools.test.ts`

- [x] Run the five listed suites in a clean local test environment. Record the actual revision, Bun version, SQLite version, counts and assertion names.
- [x] Compare with the planning snapshot of six failures across four files. Repeat the search-budget case with different path lengths. Separate environment failures from policy mismatches.
- [x] **Pass criteria** — Every difference has a reproduction or a documented reason for drift. Confirm the pilot uses disposable data and zero live credentials.

```bash
bun --no-env-file test --timeout 30000 ./tests/fixed-limits.test.ts ./tests/governor-instruction-files.test.ts ./tests/policy-prod-reach.test.ts ./tests/session-runner-tool-output.test.ts ./tests/main-workspace-tools.test.ts
```

**Evidence** — Redacted baseline log and revision. A red baseline is expected evidence for this diagnostic step.

**If blocked** — Stop if the checkout differs materially. Reconcile the failing cases before editing.

## Task N02 · Reconcile the worker safety tests

**Day 1 · 4h** · Requires N01

**Inspect** `src/engine/governor.ts`, `src/engine/session-runner.ts`, `tests/governor-worker-rules.test.ts`, `tests/governor-instruction-files.test.ts`, `tests/policy-prod-reach.test.ts`, `tests/session-runner-tool-output.test.ts`

- [x] Split allowed reporter rewriting from a forbidden Bash timeout. Add assertions for unconditional Monitor denial, no escalation and separate instruction-file classification.
- [x] Check ADR 0126. Repair stale expectations where the policy is intentional. Preserve the foreign MCP cases, the pre-hook ask and the final denial. Change enforcement only if a new regression proves a defect.
- [x] **Pass criteria** — Allowed Bun tests receive one reporter flag. A timeout never becomes approved. Monitor stays denied and scoped MCP checks still pass.

```bash
bun --no-env-file test --timeout 30000 ./tests/governor-worker-rules.test.ts ./tests/governor-instruction-files.test.ts ./tests/policy-prod-reach.test.ts ./tests/session-runner-tool-output.test.ts ./tests/governor-hook.test.ts
```

**Evidence** — Before and after assertions plus policy test results.

**If blocked** — Keep the stricter policy. Stop if the contract is ambiguous and identify the exact conflicting rule.

## Task N03 · Restore prompt limits and deterministic tests

**Day 2 · 4h** · Requires N01, N02

**Inspect** `src/engine/standing-rules.ts`, `src/engine/brief-sections.ts`, `src/engine/main-workspace-tools.ts`, `tests/main-workspace-tools.test.ts`, `tests/fixed-limits.test.ts`

- [x] Measure all three generated briefs. Force one search fixture above its argument budget even for a one-digit PID and one below the budget.
- [x] Remove redundant wording in the shared brief while retaining the policy assertions. Vary the file count in the fixture and check the argument_byte_budget reason and zero search launches on refusal.
- [x] **Pass criteria** — Quick, standard and big briefs stay within 4,027, 5,706 and 6,056 characters respectively. Both sides of the search limit pass on repeated runs. No increased cap, skipped check or weakened guard.

```bash
bun --no-env-file test --timeout 30000 ./tests/fixed-limits.test.ts ./tests/brief-ceilings.test.ts ./tests/standing-rules.test.ts ./tests/main-workspace-tools.test.ts ./tests/history-firewall.test.ts
```

**Evidence** — Length diff, repeated fixture results and full baseline rerun.

**If blocked** — Revert the wording if any instruction loses coverage. Keep the existing byte limits.

## Task N04 · Block unapproved paid routes

**Days 2–3 · 6h** · Requires N03

**Inspect** `src/config.ts`, `src/engine/provider-router.ts`, `src/engine/claude-auth.ts`, `src/engine/sdk-choice.ts`, `src/engine/worker-env.ts`, `src/engine/session-runner.ts`, `src/engine/tools-catalogue.ts`, `src/engine/budget.ts`

- [x] Simulate a restored API preference, ambient provider keys, helper calls, missing login, exhausted limits, stale readings and customer input. Put a spy before any outbound request.
- [x] Add an opt-in solo profile covering restore, switch, dispatch, helpers, retries and background loops. Allow only a verified subscription path, preserve the interactive reserve and pause uncertain background work. Never silently substitute a provider.
- [x] **Pass criteria** — The strict profile blocks paid, ambiguous and customer routes before launch. Verified own-work fixtures start once. Default-mode tests still pass. A login alone cannot establish that overage billing is off.

```bash
bun --no-env-file test --timeout 30000 ./tests/provider-router.test.ts ./tests/claude-auth.test.ts ./tests/sdk-choice-persistence.test.ts ./tests/worker-env.test.ts ./tests/tools-catalogue.test.ts ./tests/budget-pace.test.ts ./tests/budget.test.ts ./tests/session-runner-spend.test.ts
```

**Evidence** — Routing matrix with zero unauthorized launches, sanitized variable names and a test for the disabled profile.

**If blocked** — Turn the pilot profile off and stop pilot jobs. Never retry via a paid route.

## Task N05 · Separate direct use from Neo usage

**Days 3–4 · 4h** · Requires N04

**Inspect** `src/engine/direct-meter.ts`, `tools/usage/meter.ts`, `src/engine/spend-book.ts`, `src/engine/dashboard.ts`, `src/frontends/web/usage-render.ts`, `src/frontends/web/locales`

- [x] Replay duplicate Claude CLI and SDK lines, an incomplete window, stale readings and a Codex direct session without supported telemetry.
- [x] Extend the existing meter with provider, source, observation window and freshness. Keep Claude direct, Neo, helpers and unknown activity separate. Translate new UI keys in EN and AR.
- [x] **Pass criteria** — An SDK event is counted once. Unavailable Codex direct use stays unknown. No inferred remaining quota, cash saving or extra request on render.

```bash
bun --no-env-file test --timeout 30000 ./tests/direct-meter.test.ts ./tests/usage-meter-cli.test.ts ./tests/spend-view-direct.test.ts ./tests/ledger-spend-direct.test.ts ./tests/console-usage-pace.test.ts ./tests/console-usage-rtl.test.ts
```

**Evidence** — Fixture totals, missing-data screenshot and RTL check.

**If blocked** — Hide unsupported fields while keeping the raw readings and reserve protection intact.

## Task N06 · Show the next decision across ten projects

**Days 4–5 · 6h** · Requires N05

**Inspect** `src/engine/needs-you.ts`, `src/engine/project-view.ts`, `src/engine/card-actions.ts`, `src/frontends/web.ts`, `src/frontends/web/app.ts`, `src/frontends/web/locales`, `tools/console-demo/demo.ts`

- [x] Seed ten fake projects, duplicate attention sources, a paused queue, a stale decision and a retryable failure. Use distinct ledger IDs for two projects with the same external issue number.
- [x] Extend the existing project list and Needs you view. Surface project, blocker, age, current owner and one safe next action. Reuse the existing card stamp and action path. Keep hide separate from resolve.
- [x] **Pass criteria** — Ten projects appear. Each actionable decision appears once. A double tap or stale answer cannot move another project. A fresh answer changes only its own item. Reads need no model.

```bash
bun --no-env-file test --timeout 30000 ./tests/needs-you.test.ts ./tests/needs-you-detail.test.ts ./tests/project-view.test.ts ./tests/console-needs-you.test.ts ./tests/web-card-action.test.ts ./tests/card-actions-fence.test.ts
```

**Evidence** — Before and after ledger snapshots, EN and AR screenshots and a zero-call counter.

**If blocked** — Disable the new presentation and retain the original inbox and action path.

## Task N07 · Demonstrate the workflow offline

**Day 5 · 4h** · Requires N06

**Inspect** `tools/console-demo/demo.ts`, `tests/console-card-actions.e2e.test.ts`, `tests/console-pins-mobile.e2e.test.ts`, `src/frontends/web`

- [x] Use a local fake worker and spies for all external calls. Add a ten-project browser scenario with a duplicate tap, a stale tab and a refreshed page.
- [x] Run the scenario at desktop and phone widths in EN and AR. Run the full local gates in the sprint checklist. Record a short demo and any unresolved failures. Stop at the review checkpoint.
- [x] **Pass criteria** — One valid action produces one transition across refreshes. Nine projects remain untouched. No model, billing, external network or publication call occurs. Typecheck and the complete suite pass. All required browser scenarios execute with zero skips.

```bash
bun --no-env-file test --timeout 30000 ./tests/console-card-actions.e2e.test.ts ./tests/console-pins-mobile.e2e.test.ts ./tests/console-hardening.e2e.test.ts ./tests/history-firewall.test.ts
```

**Evidence** — Screen recording or screenshots, transition count, call count, suite totals and revision. This proves local behavior only.

**If blocked** — If any check fails, leave the feature off, file the reproduction against its owning ticket and repeat the demo.


## Proof required before the demo is accepted

Run all checks including the browser suite with Chromium available. In a standard compatible
checkout, run the following commands. Treat a skipped required browser test as missing evidence.

```bash
bunx tsc --noEmit
bun test --timeout 30000 --only-failures
git diff --check
```

For this particular cloud checkout, the local environment also provides the split test commands
in the execution kit. Run every shard when host-specific fixtures need separate handling.
Do not combine the two full-suite approaches into a single run.

| Demo case | Expected observation |
| --- | --- |
| P01 has one decision from two sources | One actionable item and a stable identity |
| P02 has the same external issue number as P01 and a different ledger ID | Answer P01 once. P02 is unchanged |
| P03 is paused and P04 has a failed check | Both reasons are visible. Neither silently resumes |
| P05–P10 have no urgent items | They remain visible with no spurious alerts |
| Two tabs, a double tap and a refresh | One accepted transition with all nine other projects intact |
| Paid settings restored, unknown direct Codex use | Block the unsafe route. Report unknown usage and no extra call |
| Desktop and phone in English and Arabic | Same state and actions, with a readable right-to-left layout |

Record the revision, focused results, full pass/fail/skip counts, two UI captures, number of
outbound calls, number of accepted transitions and known limitations. Mark local progress only.
The sprint ends at N07. All demonstrations here use synthetic inputs. A live trial requires a separate project and account scope.

## Local result

Bun 1.3.11 and SQLite 3.51.2 reproduced the original six failures. The repaired briefs measured 4,012, 5,704 and 6,047 characters. The five diagnostic files passed 95 tests after repair.

The split run covered 664 test files. It passed 10,029 tests with 23 opt-in cases skipped and zero failures. All 22 browser tests ran. The six local multi-repository tests and six temporary Docker host tests then passed separately. The remaining 11 SDK probes require live accounts. TypeScript and whitespace checks passed. The browser group ran separately after timeouts during concurrent runs.

For each of the four combinations of language and viewport, the first action returned HTTP 200 and the stale one returned HTTP 409. One decision changed. The other nine projects, pauses and alerts stayed intact. No worker started and no outbound call occurred in the demo.

The changed-file Gitleaks check found zero secrets. The repository's JavaScript Semgrep rules returned 73 HTML rendering warnings in the console both before and after the edits. Three assignments changed. The project strings and identifiers use escaping helpers and numeric fields use checked or escaped formatting. Broader dependency and live network scans are outside this result.

See [the demo and pilot instructions](../../solo-pilot.md), [the local queue comparison](../../../tools/bench/portfolio/README.md) and [the offline product and recovery drills](../../../tools/rehearsal/README.md). The linked progress file includes partial work separately from accepted local tickets.
