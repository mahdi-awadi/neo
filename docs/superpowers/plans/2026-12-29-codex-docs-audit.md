# Codex documentation audit after the December 28 changes

## Goal and scope

Review the last 24 hours of changes (`8d71cc19^..e2dca07c`) and align current
documentation with the implemented Codex permission and Codebase Memory policies.
This is documentation maintenance, with no new architecture decision or code change.
ADR-0168 and ADR-0172 already record the decisions and rejected alternatives.
Commit locally; do not push, merge, launch CI, publish, activate or restart anything.

## Findings and evidence

- ADR-0074 has no status line; ADR-0169's status line does not identify its
  supersession. The docs audit checks the status on one line
  (`src/engine/docs-audit.ts`).
- ADR-0172 supersedes the scoped Codex launch policies in ADRs 0074, 0078, 0106
  and 0170. Historical bodies should remain identifiable as historical without
  implying that unrelated decisions were revoked.
- `CONTEXT.md` defines an external MCP capability as the sole route for a non-Neo
  MCP server. ADR-0168 now supplies a separate engine-owned native Codebase Memory
  manifest (`src/engine/codex-codebase-memory.ts`), without implementing general
  external capability grants or loading ambient configuration. The MCP row in
  `docs/CONFIG.md` should acknowledge the same exception.
- N32 in `docs/solo-implementation.md` claims both adapters accept the status
  tool. `governedRunDeps` in `src/engine/session-runner.ts` marks status-broker
  runs ineligible for full-access Codex execution under ADR-0172. The corresponding
  historical decision in ADR-0136 also needs a partial-supersession annotation.
- The updated README and SDK policy descriptions already cover full-access-only
  Codex and native turn refresh. Dated SDK examples and past implementation plans
  remain historical evidence.

## Acceptance criteria

1. Both reported `adr_supersede_unmarked` findings are absent from a fresh audit.
2. ADRs 0074, 0078, 0106, 0136, 0169 and 0170 have one-line status annotations
   naming superseding decisions and explaining which policy remains applicable.
3. Current terminology and configuration references acknowledge the engine-owned
   Codebase Memory exception without implying general external MCP availability.
4. N32 describes the current Claude status-broker path and Codex refusal, keeping
   historical test evidence and live-verification limits distinct.
5. Only this plan and the ten identified documentation files are committed;
   existing dirty/untracked work is preserved and excluded.
6. Local documentation audit, `bunx tsc --noEmit`, `bun test` and diff whitespace
   checks are recorded, followed by planner review and a local-only commit.

## Implementation steps

- [x] Implementer A owns only six ADR files: `docs/adr/0074-codex-worker-workspace-grants.md`,
  `docs/adr/0078-codex-readonly-side-lanes.md`,
  `docs/adr/0106-own-work-workers-have-public-internet-with-independent-filesystem-policy.md`,
  `docs/adr/0136-scoped-mcp-status.md`,
  `docs/adr/0169-codex-own-work-development-permissions.md` and
  `docs/adr/0170-codex-own-work-full-execution.md`. Add or amend status lines using
  `**Status:**` or `Status:` and the literal word `superseded` on that same line.
  Link successors; preserve historical decisions. ADR-0078's previous status
  update must no longer assert that restricted Codex lanes remain available.
  ADR-0106 retains the public-network default and governed Claude fallback;
  ADR-0169 retains local Docker routing and publication requirements. ADR-0136
  retains its Claude broker design; Codex status-broker execution is refused.
  State the latest launch rule by reference to ADR-0172, including refusal of
  incompatible restrictions. Run a whitespace check on owned files and report.
- [x] Implementer B runs concurrently and owns only `CONTEXT.md`, `docs/CONFIG.md`
  and `docs/solo-implementation.md`. Correct the findings above using the existing
  terminology and table structure. Do not rewrite historical SDK examples or
  unrelated roadmap evidence. Run a whitespace check on owned files and report.
  No new tests are needed for prose changes.
- [x] Implementer B then owns the corrective documentation update in
  `docs/superpowers/plans/neo-solo-progress.json`: change only
  `states.N32.note` to match the N32 evidence guide exactly. The initial full
  test run exposed this existing synchronization requirement at
  `tests/solo-acceptance.test.ts:94`. Keep all other tracker fields and test code
  unchanged. Rerun only the failed test file after the correction, and report it
  alongside the original full-suite outcome.
- [x] After both edits, one implementer runs `bunx tsc --noEmit`, `bun test`, and
  the existing `auditDocsReport(fsDocsReader(...), DOCS_AUDIT_DEFAULTS)` against
  this checkout with `bun --no-env-file`. Report findings and unreadable files;
  confirm the two supplied findings are gone. The lead reviews reported results
  without rerunning them. Preserve any pre-existing failure evidence.
  Validation was attempted; the full-suite runtime failure below remains a limit.
- [x] Lead checks every diff; planner performs the final review against these
  acceptance criteria. Fix concrete findings through the owning implementer.
- [x] Lead stages only the eleven owned documentation paths, checks the staged
  diff and commits locally. Report the commit, validation and any limitations.

## Review and validation evidence

- The lead reviewed all nine implementation diffs. The planner reviewed the final
  changes against the plan, ADR-0168/0172 and the corresponding source policies;
  no findings remained.
- Lead and planner also reviewed the corrective tracker diff: only
  `states.N32.note` changed, and it matches the guide exactly.
- After that correction, `bun test tests/solo-acceptance.test.ts` passed:
  10 tests, 0 failures, 289 assertions, exit 0.
- The implementer's fresh existing documentation audit returned `findings: []`
  and `unreadable: []`; both supplied gate findings are resolved.
- The implementer's `bunx tsc --noEmit` exited successfully with no diagnostics.
- The initial `bun test` run ended after about 6 minutes 52 seconds with exit 132:
  Bun 1.3.11 reported a segmentation fault/illegal instruction. It produced no
  final test summary; the captured partial output had 2,129 passing and 2 failing
  cases across 180 reached files. The full suite is therefore not verified green;
  the runtime failure's cause is unestablished.
  No full-suite rerun or runtime change is included in this documentation task.
- Before the crash, the suite reported the corrected N32 guide/tracker mismatch
  and a 5,652 ms timeout against a 5,000 ms limit in
  `tests/settle-decisions-tool.test.ts` (the dry-run copy test).
  `bun test tests/settle-decisions-tool.test.ts -t 'dry run: works on a copy'`
  then passed: 1 test, 0 failures, 6 filtered cases, with the case completing in
  807 ms. This result does not establish the original timeout's cause.
- Validator logs remain untracked under `.codex-attachments/docs-audit-2026-12-29/`
  (`typecheck.log`, `tests.log`, `solo-acceptance-rerun.log`,
  `settle-decisions-rerun.log`). They are excluded from the documentation commit.
- Final planner review approves the documentation content with the full-suite
  verification limitation recorded above. No implementation findings remain.
- The local documentation commit completed. Its pre-commit security hook reported
  zero new findings at every severity. Nothing was pushed.

## Preserved work

Do not edit or stage the pre-existing modification to
`docs/superpowers/plans/2026-12-28-codex-existing-session-permissions.md`, the
untracked `.codex-attachments/`, or the untracked
`docs/superpowers/plans/2026-12-23-agent-sdk-0-3-356-and-5-6-model-pins.md`.
No live activation claim follows from these local documentation checks.
