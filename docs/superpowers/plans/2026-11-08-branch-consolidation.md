# Neo branch consolidation and publication

> **Permission update (2026-11-09):** Publication authorization statements below are historical and superseded. This docs audit permits local edits, tests and commits only. Git push/merge/pull, workflow launches/retries, image or artifact publication, deployment and remote CI configuration changes require fresh explicit operator approval.

Execution is explicitly authorized by the operator's 2026-11-08 order: incorporate all project branches into `dev`, publish `dev`, then merge tested `dev` into `main` and publish `main`, including existing downstream CI/release effects. No additional plan or publication approval is required for this sequence. No force push, branch deletion or unrelated-project changes are included.

This is repository integration, not a new product design. Reuse CONTEXT.md's Verification, Evidence, Scan layer and Finding terms and the existing #1289 repair specs and ADR-0104; no new glossary entry or ADR is warranted.

## Starting evidence

- Local `dev`: `26b47eff079d98507e1c79914e891fbdd5bcf37e`.
- Local `main`: `ce8b4e6c572f018e7e320ed71a93f198b057bca7`.
- Only worktree: `/home/neo`, on `dev`. Only pending files: pre-existing generated `.neo/evidence/`; preserve them without committing them.
- Already included in `dev`: `feat/sonnet-implementer` (`6efae1c08ea6df489332fbc8b9bfd95013bd7306`), `fix/actions-cost-controls` (`bd15eea5809e437b6e206d7ea0b11e1d4bdfd11a`), `fix/codex-session-writer-conflict` (`bac0f05e4bbd05c4532819493d18ae7c7eeff631`) and local `main`.
- GitHub plugin `/branches` fresh observation reported by the lead: `dev` and `main` both at `ce8b4e6c572f018e7e320ed71a93f198b057bca7`; `ccr-9d792239-urpnnd` at `5698aea6aae1edacf9b52d83dbf32810a66071b7`. All objects are available locally. Direct Git transport currently fails DNS; API observations must be distinguished from cached refs.
- CCR has nine commits not reachable from `dev`: merge `14f2239` plus eight earlier W0/W1 implementation/doc commits. `git cherry` marks all eight as non-equivalent patches; their behavior must be reviewed against the evolved implementations in `dev`.
- There are **two merge bases**: `fe602ad4b64b49d591d02f2c4f96bbb7d49e03ba` and `629e4a22f6566ab34b5c78d6e257c30d10316ee6`. Use Git's normal merge strategy; do not invent a resolution from a diff against only one base.

## Acceptance criteria

1. Every fresh local/remote branch tip is either an ancestor of final `dev` or explicitly reported as outstanding. No branch is deleted.
2. The integration preserves current behavior, schemas, safety rules, the #1289 repairs and any distinct CCR behavior. Conflict resolution is justified per file/feature, never by a blanket `ours` strategy.
3. Pending source work is committed if found; secrets and generated evidence remain outside commits. Existing worktrees and work are preserved.
4. Verification and the real security gate pass on the exact final candidate. A skipped scanner, a cached result for different code, or an isolated pass after a full-suite failure is not clearance.
5. Normal remote `dev` publication precedes promotion to `main`. Final live remote refs are verified through Git or the GitHub API, and CI/release state is reported for those SHAs.

## Execution sequence

### 1. Inventory and semantic comparison

- [x] Lead records fresh GitHub branch heads and local/worktree status. Fetch through supported Git transport when available, without pruning/deleting branches. The verified API heads plus existing objects permit local integration while transport is unavailable.
- [x] Explorer maps the eight CCR patches and merge `14f2239` to current code/tests. Start with `git diff 14f2239..5698aea` and inspect the merge's own resolutions; a single-base diff misleadingly includes months of shared history.
- [x] Explicitly compare command runner/timeouts, ledger migrations and verification tables, report/verdict schemas, diff lint, metrics authorization, dispatch order/recovery wording, and ADR references. Old ADR-0072/0073 numbers collide with current decisions; keep the current authoritative numbering and reconcile historical documentation.

### 2. Integrate into dev

- [x] Lead starts a normal merge of the freshly verified CCR tip into `dev`, retaining both histories. All other currently known branch tips already require no merge.
- [x] Implementer resolves only assigned conflict paths, with failing regression tests first for any newly identified behavior defect. Preserve evolved implementations where evidence shows the CCR feature is already superseded; port any uncovered distinct behavior and tests. Do not replace entire files or choose `ours` merely because `dev` is newer.
- [x] Preserve the confirmed CCR recovery notice through [the current brief seam](../specs/2026-11-08-dispatch-recovery-notice.md); retain configurable verbatim behavior and current verdict semantics. Investigate the distinct stopped-run pipe-completion behavior with the bounded regression in that spec before deciding whether a runner port is needed.
- [x] Lead reviews the combined diff, verifies no unresolved paths, conflict markers, baseline modification or accidental generated files, and obtains planner review before committing the integration checkpoint.
- [x] Recompute ancestry for every inventoried tip. A fresh branch movement requires incorporating its new tip and rechecking the affected result before publication.

### 3. Gates and supported executor

- [x] Reuse existing passing #1289 targeted checks where code is unchanged. Changed integration code needs its own targeted tests and `bunx tsc --noEmit`.
- [ ] Resolve executor request #944 through the established route: disposable writable test home/cache/temp directories, Bun child IPC, local listeners, detached-process and browser support, and Docker for pinned scanners. Do not bypass the sandbox or repurpose the active worker's HOME.
- [ ] Select/apply the reviewed security kit through the supported route and verify that the normal pre-push hook uses `push-snapshots.ts`. The nine old high research-clone findings are not cleared by source changes alone.
- [ ] Run the frozen setup/checks on the integrated candidate: `bun install --frozen-lockfile`, `bunx tsc --noEmit`, `bun test --timeout 30000`, and the real publication security gate. Keep separate logs and read all results. Revalidate the full-suite-only verifier timeout and detached-process case; do not weaken checks.

### 4. Publish dev, then main

- [x] Inspect same-SHA CI before any launch; reuse passing checks. Read-only inspection on this resume found zero candidate runs, no active workflows, no releases and no tracked repository workflows. Refresh the observation for any later candidate before publication; no launch occurred.
- [ ] Push only `refs/heads/dev:refs/heads/dev` normally. Keep hooks enabled and set `push.followTags=false` to limit publication to the named branch. Verify live remote `dev` equals the intended SHA.
- [ ] Refresh the live `main` head. If it is an ancestor of verified `dev`, fast-forward local `main` to that exact tested SHA and normally push `refs/heads/main:refs/heads/main`. If main advanced independently, incorporate it into dev, resolve/test/re-publish dev, then repeat promotion; do not introduce untested main-only merge code.
- [ ] Verify live remote dev/main SHAs and inspect resulting CI/release state. Do not equate a pushed source ref with a healthy deployed service; report any downstream result separately.

## Hard blockers and handoff

Local integration and its final reviews are complete in `cfc74114df05f3787529521d2e85150071040c23`. Frozen install and typecheck on that commit exited 0. The integrated full suite exited 1 with **7,436 pass, 18 skip and 245 fail**, with no new failure names (`/tmp/neo-1290-final-tests.log`, `/tmp/neo-1290-final-failure-comparison.json`). The earlier verifier timeout passed in that full run; its historical cause is not inferred from the pass. All remaining failures are traced executor restrictions, including the detached-job user-manager bus denial diagnosed after the comparison file was written (`/tmp/neo-1290-detached-diagnostic.log`).

The immediate Git transport blocker is this execution session denying TCP/UDP socket creation with `EPERM`; Git's resolution error is secondary and does not establish a host DNS outage (`/tmp/neo-git-network-diagnosis.log`). Fresh probes on this resume confirm the same denial. **Docker is not required for Git transport.** It is a separate dependency of the real pinned security scan. Request #944 asks for supported execution routes; none is currently exposed by the catalogue. Do not change sandbox restrictions, suppress findings or bypass hooks. Repeating unchanged full verification here cannot supply the missing capabilities.

If supported execution or Git publication remains unavailable after local work, report exact merged/outstanding branches, local and freshly observed remote SHAs, capability errors, request #944 and the still-unrun gates. Preserve the operator's existing authorization; do not ask to authorize this same merge/push sequence again.


## Reviewed local checkpoint

The normal merge retains the verified CCR source parent `5698aea6aae1edacf9b52d83dbf32810a66071b7` and current dev parent `26b47eff079d98507e1c79914e891fbdd5bcf37e`. All conflicts have been resolved with the per-file audit below. No existing tracked file, frozen check policy, security baseline, branch or generated evidence was deleted or relaxed. The only product-code changes preserve the two distinct behaviors through current interfaces.

Runner regression evidence: four real escaped-pipe cases failed before repair at about three seconds; after repair, 18 runner tests pass and the complete runner/verifier target has **55 pass, 0 fail** (`/tmp/neo-1290-runner-red.log`, `/tmp/neo-1290-runner-green.log`, `/tmp/neo-1290-runner-verify.log`). Recovery evidence: initial real-dispatch failures before the port, then **202 pass, 0 fail** across five affected files and **18 pass, 0 fail** focused edge cases (`/tmp/neo-1290-recovery-red.log`, `/tmp/neo-1290-recovery-targeted.log`, `/tmp/neo-1290-recovery-edges.log`). Both final typechecks exited 0, all check processes ended, and planner/manual security reviews found no remaining source blockers. This is not a real scanner or full publication-gate pass.

Fresh GitHub API inventory confirmed all three remote tips stated above, no running workflow and no GitHub releases. Normal `git fetch origin` failed with `Could not resolve host: github.com` (`/tmp/neo-1290-fetch.log`). Later normal dev push attempts also failed before reaching the hook (`/tmp/neo-push-now-dev.log`, `/tmp/neo-push-now-dev-retry.log`, `/tmp/neo-push-now-dev-final.log`). Subsequent socket diagnostics identify the execution-session network restriction, rather than Docker or a proven host DNS problem, as the immediate transport blocker. Consultations #946/#948/#949 supplied no callable supported executor; request #944 remains open. Complete passing verification, reviewed installed-kit identity and the actual pinned security scan remain unfulfilled gates. No additional authorization for the specified publication sequence is needed.

## Semantic resolution audit

# CCR semantic merge resolution for #1290

Target: `26b47eff079d98507e1c79914e891fbdd5bcf37e`. Source: `5698aea6aae1edacf9b52d83dbf32810a66071b7`.

The lead started a normal two-parent merge. Explorer `ccr_semantic_map` compared the eight feature commits after merge `14f2239` and found that merge has no special remerge diff. The following resolutions are feature-specific, not a blanket ours merge. The source history remains reachable through the merge parent.

Before the recovery port, all 33 audited paths resolve exactly to the target tree. Four additions absent from the target are omitted because they are duplicate obsolete implementations/ADR identifiers. No current tracked file is deleted. Two distinct behaviors were identified: the abnormal-end recovery notice and bounded return when a timed-out/aborted command leaves an escaped descendant holding its output pipe. The recovery notice is implemented here under its approved spec; the runner repair is owned and tested by a separate implementer.

| Path | Resolution and evidence |
| --- | --- |
| `CONTEXT.md` | Keep current glossary. Current Verification/Claim/Verdict/Policy terms describe the immutable Git policy and current ledger model; the branch appends older duplicate definitions. |
| `HANDOFF.md` | Keep current handoff and permission history; old W0/W1 rollout status is superseded. Integration provenance belongs in the new consolidation plan. |
| `docs/CONFIG.md` | Keep current runCommand/verify configuration. Branch commands defaults and inline old verify schema are replaced by run-command.ts, verify-cfg.ts and later limits/efficiency configuration. |
| `docs/HISTORY.md` | Keep current chronology, which records evolved W0/W1 and later phases. Do not append stale branch completion claims as current state. |
| `docs/adr/0072-every-engine-run-command-is-bounded-and-credential-free.md` | Omit obsolete new addition. Current ADR-0084 records engine command execution; 0072 is already the current order-size decision. Source remains in the merge parent history. |
| `docs/adr/0073-done-is-assigned-by-the-engine-for-one-revision-under-a-frozen-policy.md` | Omit obsolete new addition. Current ADR-0085 records verified done; 0073 is already the sent-files decision. Source remains in merge parent history. |
| `docs/superpowers/plans/2026-11-02-world-class-coding-agent.md` | Keep current roadmap status and task provenance; old branch step ticks must not overwrite the later completed implementation/review record. |
| `src/config.ts` | Keep current runCommand, verify-cfg and hub wiring. Reject duplicate CommandsCfg import/commands property and old readVerifyCfg import from verify.ts. |
| `src/engine/checks.ts` | Omit obsolete new addition: unversioned working-folder policy hashing is superseded by verify-policy.ts immutable commit reads, versioned schema, aliases, groups and frozen policy restoration. |
| `src/engine/diff-lint.ts` | Keep current diff-lint interface and implementation, including later finding contracts and policy-aware classification; old duplicate module would erase downstream integrations. |
| `src/engine/dispatch-report.ts` | Keep current result renderer. Branch verdict argument duplicates current verify-tail result/report path, which already reports engine verdict beside worker claim. |
| `src/engine/dispatch.ts` | Keep current dispatch/hub lifecycle and brief assembly; the distinct abnormal-end recovery notice is ported into the current assembly seam under the approved recovery spec. Do not resurrect old report events, cwd policy freeze or inline runGate. |
| `src/engine/goal.ts` | Keep current shared runner and explicit-zero/no-limit semantics, configured guards and token/spend accounting. Branch truthiness timeout selection would lose timeoutMs:0 semantics. |
| `src/engine/pipeline.ts` | Keep current verify hub and runCommand wiring. Branch verify/commands dependency fields target obsolete dispatch interfaces. |
| `src/engine/report-tool.ts` | Keep current claim schema/normalizer with present statuses, validation and evidence fields. Old report tool is an incompatible earlier event-only implementation. |
| `src/engine/run-command.ts` | Keep current shared command runner, configurable limits and scrub controls. Old fixed default timeouts and CommandsCfg API are superseded. A separate implementer ports the proven reader-cancellation/settlement behavior into this current interface, preserving group signals and output capture contracts. |
| `src/engine/session-runner.ts` | Keep current per-run/provider configuration and scrub boundary. Branch defaultEnvScrubOptions getter is consumed only by obsolete runGate and is unnecessary in the current shared runner/verification path. |
| `src/engine/standing-rules.ts` | Keep current size/carrier-aware standing rules, permission and no-fixed-run-limit policy. Do not append older duplicate report/stay-alive instructions. |
| `src/engine/update-sys.ts` | Keep current updater execution/auth behavior and new 21e671a probe transport lifecycle. Branch older runCommand conversion would change updater credential semantics and discard the reviewed probe cleanup fix if copied wholesale. |
| `src/engine/verdict.ts` | Keep current Claim/Verdict domain and result types; old ready/failed event model is superseded by current verification/hub persistence and metrics. |
| `src/engine/verify.ts` | Keep current clean-checkout verification with frozen commit policy, evidence, cache/slots, restoration, verdict metrics and later bug/contract integration; reject old cwd gate duplicate. |
| `tests/checks.test.ts` | Omit obsolete new addition with checks.ts. Current verify-policy.test.ts and verification wiring tests exercise the versioned immutable policy contract. |
| `tests/diff-lint.test.ts` | Keep current expanded diff-lint contract tests; old assertions target older finding shapes and must not replace current coverage. |
| `tests/dispatch.test.ts` | Keep current dispatch tests/hub fixtures and safety coverage. Add focused recovery regression tests only for the distinct port; old report-claim event and unversioned-policy fixtures are obsolete. |
| `tests/governor-project-fence.test.ts` | Keep current ceiling/standing-rule assertions; old increased preamble ceiling is not an integration requirement and would weaken current tests. |
| `tests/metrics-snapshot.test.ts` | Keep current metrics fixtures/schema and expanded verified/spend/PR/history/deploy/change-set coverage; old event-only metrics fixtures no longer represent the ledger. |
| `tests/report-tool.test.ts` | Keep current claim normalization contract and stronger invalid/evidence cases; old permissive event payload tests are superseded. |
| `tests/run-command.test.ts` | Keep current runner config/zero-limit/scrub/process-group assertions; branch fixed timeout policy is obsolete. A separate implementer adds real short-lived escaped-descendant regressions for the proven bounded-return behavior. |
| `tests/standing-rules.test.ts` | Keep current rule/carrier and ceiling assertions; do not carry obsolete duplicate report paragraphs or loosen ceilings. |
| `tests/tools-for.test.ts` | Keep current catalogue output assertions; branch expected wording predates current tool hints and is unrelated to missing behavior. |
| `tests/verdict.test.ts` | Keep current verdict model tests; old event-based verdict signatures do not match current evidence/verifier contract. |
| `tests/verify.test.ts` | Keep current frozen-policy/clean-checkout/hub tests plus reviewed ordinary/long-PATH regression. Do not introduce old mutable-folder policy fixtures. |
| `tools/metrics-snapshot.ts` | Keep current read-only ledger metrics and present migration-compatible verified/spend/PR/history/deploy/change-set fields. Old report-event aggregation is superseded by verify-metrics and ledger verification rows. |

## Audit-time verification before the merge checkpoint

- `git diff --name-only --diff-filter=U`: empty after resolution.
- `git diff 26b47eff -- CONTEXT.md HANDOFF.md docs src tests tools`: empty before the recovery port. At that audit point, the lead-owned new consolidation plan was still untracked; it was subsequently committed with the merge.
- The existing #1289 code, policy files, security baseline and generated evidence are unchanged.
- No commit, publication, schema migration, deployment or restart was performed by this implementer.

## Completed implementation handoff and remaining dependency

- Recovery port is implemented and tested: 202 affected tests pass and corrected typecheck exits 0. Final planner/manual input-security review found no remaining source issue.
- The runner port is implemented and reviewed: 55 runner/verifier tests pass, including the real escaped-output regressions and current scrub/group-cleanup contracts.
- The lead committed the normal merge as `cfc74114df05f3787529521d2e85150071040c23`, retaining parents `26b47eff079d98507e1c79914e891fbdd5bcf37e` and `5698aea6aae1edacf9b52d83dbf32810a66071b7`. Fresh ancestry checks on this resume confirm every inventoried local and remote tip is included in local `dev`.
- Supported execution, actual security clearance, passing complete gates and normal dev/main publication remain unfinished under request #944.

## Recovery port completed

Files: `src/engine/brief-sections.ts`, `src/engine/dispatch.ts`, `src/engine/history/extract.ts`, `tests/brief-sections.test.ts`, `tests/brief-carrier.test.ts`, `tests/history-extract.test.ts`, `tests/dispatch.test.ts` and `tests/dispatch-replay.test.ts`.

- The pure builder accepts typed booleans/verdicts and selects fixed reason text. No old summary, reason, identifier or raw message is interpolated. The notice explicitly preserves the current order's permissions.
- Dispatch selects the newest canonical-folder `dispatch_end` with the existing indexed `eventsInWindow` interface (timestamp and rowid ordering, limit 1), bounded at the snapshot millisecond. Current `orderFacts` verdict supersedes stale event state. The part is read once and survives assembly without duplication.
- Customer, replay and live-session delivery paths are excluded. Missing/malformed facts, healthy latest runs and lookup faults do not fabricate a prior failure.
- Both carriers/providers put the notice in per-order context; stable system rules, no-recovery bytes and configurable verbatim truncation remain unchanged. Exported start/end markers make history extraction remove the real engine-built block.
- TDD red `/tmp/neo-1290-recovery-red.log`: 6 behavior failures and 1 benign-case pass before production changes. Final focused edge coverage: 18 pass, 0 fail (`/tmp/neo-1290-recovery-edges.log`). Complete affected files: 202 pass, 0 fail and 1,964 assertions in 17.51 seconds (`/tmp/neo-1290-recovery-targeted.log`).
- The first green attempt exposed an incomplete test fixture: `setOrderEnd` updates an existing outcome. The fixture now records an outcome before its typed end facts, preserving all assertions. The live-delivery fixture now declares the interactive work class of its manually opened session; its earlier refusal was the existing guard-mismatch protection, not recovery behavior.

No source check/policy file or security baseline was relaxed. Generated evidence remains untouched.

Final recovery typecheck: `bunx tsc --noEmit` exited 0 with empty `/tmp/neo-1290-recovery-typecheck.log`. Diff checks passed and no unresolved paths remained at implementer handoff. The lead subsequently included all eight recovery-owned paths in the reviewed normal merge checkpoint.

## Execution resume: checklist reconciliation (2026-11-08)

The review/merge, ancestry and CI-inspection checkboxes above are reconciled against committed work and fresh read-only observations. This is a progress-only documentation correction, with no new domain term or ADR decision. No implementation, frozen check, test assertion, baseline, hook or generated evidence is changed.

At resume, local `dev` was `8c46875708a8de94b4936ca8695ad3ad2743fc4a`; runtime code, tests and check policy are byte-identical to the code used by the recorded full-suite run at merge `cfc74114`. Fresh GitHub API inspection confirms remote `dev` and `main` at `ce8b4e6c572f018e7e320ed71a93f198b057bca7` and CCR at `5698aea6aae1edacf9b52d83dbf32810a66071b7`. Every local tip and each of these live remote tips is an ancestor of local `dev`. No branch was deleted or left unincorporated in `dev`.

The inspected resume SHA has zero workflow runs. The repository has no tracked workflow files; the all-runs API contains only the historical completed Dependabot graph update and no active run, and the releases API is empty. The connector does not expose the workflow-list endpoint, so no successful read of that endpoint is claimed. Refresh same-SHA observations after a candidate change and before publication.

The six unchecked steps remain genuinely incomplete: supported executor, reviewed installed-kit verification, passing real gates, verified dev publication, main promotion/publication, and post-publication verification. No push or main promotion has succeeded. The existing specific operator authorization remains valid; network access and verification capability, not another permission question, are the outstanding dependencies.


## #1290 Codex network repair checkpoint (2026-11-08)

Launcher diagnosis and scoped network configuration are committed in `b0541c99528c5b623706ed28f6f2bf8a8635628c`; integrated testing exposed and repaired a partial-company-configuration loop regression in `20e74550d7ecf29976b0d2f2a3e1b3d2250eff66`. See the [network-policy execution evidence](2026-11-08-codex-network-policy.md). No branch merge is newly required: fresh GitHub API inventory remains dev/main `ce8b4e6c572f018e7e320ed71a93f198b057bca7`, CCR `5698aea6aae1edacf9b52d83dbf32810a66071b7`, all ancestor tips of local dev; only `/home/neo` worktree exists. Local main remains at the same ce8 commit. No active workflow or published release was returned; the sole historical Actions run is completed/success and is not a check for this candidate.

Frozen install/typecheck pass. Exact full `bun test` on the repaired source fails: 7,455 pass, 18 skip, 246 fail. This comprises the prior 245 executor-restriction failures and one unresolved intermittent zero-timeout subprocess case (subsequent isolated and full-file checks pass; not classified as environment). Real security scanning remains unavailable, not cleared. The current sandbox still denies network sockets/DNS; source changes cannot upgrade it. Supported fresh launch/configuration and capable verification/security execution are requested through #944. Existing normal dev/main publication authorization persists; no repeat approval is needed, but no publication/promotion checkpoint is ticked without passing gates and live remote verification.
