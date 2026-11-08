# Neo branch consolidation and publication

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
- [ ] Lead reviews the combined diff, verifies no unresolved paths, conflict markers, baseline modification or accidental generated files, and obtains planner review before committing the integration checkpoint.
- [ ] Recompute ancestry for every inventoried tip. A fresh branch movement requires incorporating its new tip and rechecking the affected result before publication.

### 3. Gates and supported executor

- [x] Reuse existing passing #1289 targeted checks where code is unchanged. Changed integration code needs its own targeted tests and `bunx tsc --noEmit`.
- [ ] Resolve executor request #944 through the established route: disposable writable test home/cache/temp directories, Bun child IPC, local listeners, detached-process and browser support, and Docker for pinned scanners. Do not bypass the sandbox or repurpose the active worker's HOME.
- [ ] Select/apply the reviewed security kit through the supported route and verify that the normal pre-push hook uses `push-snapshots.ts`. The nine old high research-clone findings are not cleared by source changes alone.
- [ ] Run the frozen setup/checks on the integrated candidate: `bun install --frozen-lockfile`, `bunx tsc --noEmit`, `bun test --timeout 30000`, and the real publication security gate. Keep separate logs and read all results. Revalidate the full-suite-only verifier timeout and detached-process case; do not weaken checks.

### 4. Publish dev, then main

- [ ] Inspect same-SHA CI before any launch; reuse passing checks. The current API observation has no active runs and no releases, but the post-merge workflow contents and fresh remote state must be checked again.
- [ ] Push only `refs/heads/dev:refs/heads/dev` normally. Keep hooks enabled and set `push.followTags=false` to limit publication to the named branch. Verify live remote `dev` equals the intended SHA.
- [ ] Refresh the live `main` head. If it is an ancestor of verified `dev`, fast-forward local `main` to that exact tested SHA and normally push `refs/heads/main:refs/heads/main`. If main advanced independently, incorporate it into dev, resolve/test/re-publish dev, then repeat promotion; do not introduce untested main-only merge code.
- [ ] Verify live remote dev/main SHAs and inspect resulting CI/release state. Do not equate a pushed source ref with a healthy deployed service; report any downstream result separately.

## Hard blockers and handoff

The last full suite on `26b47eff` had 7,409 pass, 18 skip and 246 fail. Most reflect demonstrated executor restrictions; the additional verifier timeout remains unresolved despite an isolated pass. Docker and direct sockets are denied in the current executor. These block publication, not the useful local semantic integration above. Do not repeat the same full suite until the candidate or execution capability changes.

If supported execution or Git publication remains unavailable after local work, report exact merged/outstanding branches, local and freshly observed remote SHAs, capability errors, request #944 and the still-unrun gates. Preserve the operator's existing authorization; do not ask to authorize this same merge/push sequence again.


## Reviewed local checkpoint

The normal merge retains the verified CCR source parent `5698aea6aae1edacf9b52d83dbf32810a66071b7` and current dev parent `26b47eff079d98507e1c79914e891fbdd5bcf37e`. All conflicts have been resolved with the per-file audit below. No existing tracked file, frozen check policy, security baseline, branch or generated evidence was deleted or relaxed. The only product-code changes preserve the two distinct behaviors through current interfaces.

Runner regression evidence: four real escaped-pipe cases failed before repair at about three seconds; after repair, 18 runner tests pass and the complete runner/verifier target has **55 pass, 0 fail** (`/tmp/neo-1290-runner-red.log`, `/tmp/neo-1290-runner-green.log`, `/tmp/neo-1290-runner-verify.log`). Recovery evidence: initial real-dispatch failures before the port, then **202 pass, 0 fail** across five affected files and **18 pass, 0 fail** focused edge cases (`/tmp/neo-1290-recovery-red.log`, `/tmp/neo-1290-recovery-targeted.log`, `/tmp/neo-1290-recovery-edges.log`). Both final typechecks exited 0, all check processes ended, and planner/manual security reviews found no remaining source blockers. This is not a real scanner or full publication-gate pass.

Fresh GitHub API inventory confirmed all three remote tips stated above, no running workflow and no GitHub releases. Normal `git fetch origin` failed with `Could not resolve host: github.com` (`/tmp/neo-1290-fetch.log`). Consultation #946 confirmed no supported verifier/Docker executor is available through a callable route; request #944 is updated for this expanded authorized sequence. Docker socket access and OS socket creation remain denied. The final integrated commit still needs complete frozen checks, the reviewed installed-kit identity and actual pinned security scan before normal dev publication and main promotion. No additional authorization for this sequence is needed.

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

## Verification so far

- `git diff --name-only --diff-filter=U`: empty after resolution.
- `git diff 26b47eff -- CONTEXT.md HANDOFF.md docs src tests tools`: empty before recovery port; the lead-owned new consolidation plan is still untracked and preserved.
- The existing #1289 code, policy files, security baseline and generated evidence are unchanged.
- No commit, publication, schema migration, deployment or restart was performed by this implementer.

## Open

- Recovery port is implemented and tested; corrected typecheck exits 0. The lead owns final planner review and the merge commit.
- Separate runner implementer owns final runner code/tests and their evidence; preserve those edits.
- Lead commits the normal merge and checks branch ancestry.
- Supported executor, real Docker gate and publication remain owned by the lead/request #944.

## Recovery port completed

Files: `src/engine/brief-sections.ts`, `src/engine/dispatch.ts`, `src/engine/history/extract.ts`, `tests/brief-sections.test.ts`, `tests/brief-carrier.test.ts`, `tests/history-extract.test.ts`, `tests/dispatch.test.ts` and `tests/dispatch-replay.test.ts`.

- The pure builder accepts typed booleans/verdicts and selects fixed reason text. No old summary, reason, identifier or raw message is interpolated. The notice explicitly preserves the current order's permissions.
- Dispatch selects the newest canonical-folder `dispatch_end` with the existing indexed `eventsInWindow` interface (timestamp and rowid ordering, limit 1), bounded at the snapshot millisecond. Current `orderFacts` verdict supersedes stale event state. The part is read once and survives assembly without duplication.
- Customer, replay and live-session delivery paths are excluded. Missing/malformed facts, healthy latest runs and lookup faults do not fabricate a prior failure.
- Both carriers/providers put the notice in per-order context; stable system rules, no-recovery bytes and configurable verbatim truncation remain unchanged. Exported start/end markers make history extraction remove the real engine-built block.
- TDD red `/tmp/neo-1290-recovery-red.log`: 6 behavior failures and 1 benign-case pass before production changes. Final focused edge coverage: 18 pass, 0 fail (`/tmp/neo-1290-recovery-edges.log`). Complete affected files: 202 pass, 0 fail and 1,964 assertions in 17.51 seconds (`/tmp/neo-1290-recovery-targeted.log`).
- The first green attempt exposed an incomplete test fixture: `setOrderEnd` updates an existing outcome. The fixture now records an outcome before its typed end facts, preserving all assertions. The live-delivery fixture now declares the interactive work class of its manually opened session; its earlier refusal was the existing guard-mismatch protection, not recovery behavior.

No source check/policy file or security baseline was relaxed. Generated evidence remains untouched.

Final recovery typecheck: `bunx tsc --noEmit` exits 0 with empty `/tmp/neo-1290-recovery-typecheck.log`. `git diff --check` and staged diff check exit 0; no unresolved merge paths remain. All eight recovery-owned paths are staged; no commit was made by this implementer.
