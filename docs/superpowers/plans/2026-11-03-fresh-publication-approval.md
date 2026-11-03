# Fresh publication approval implementation plan

> For agentic workers: execute natively task by task using TDD, verification and final planner
> review. This operator-authorized task is local-only: no push, CI/CD, remote configuration or restart.

**Goal:** Make fresh, action-specific operator approval the publication/CI-CD rule everywhere.

**Architecture:** Reuse standing-rule consumers and the existing fenced shell governor. Keep
independent delivery safeguards and optional GitHub hardening. No new approval registry or service.

**Tech stack:** Existing Bun/TypeScript and Markdown; no dependency changes.

**Spec:** `docs/superpowers/specs/2026-11-03-fresh-publication-approval.md`.

## Global constraints

All prior standing publication/deploy permissions are superseded. Local edits/tests/commits only.
Preserve local work, configured protection, security hooks and safe migration handling. No other
project writes; owning-project changes go through supported tools. Delivery is not acknowledgement.

## Review focus

Local merge/test/build versus remote publication; quoted text versus executable commands;
trusted-project bypass; stale #1113/main automation authority; Codex/live-session enforcement limits.

### Task 1: Immediate relay and design

- [x] Read current rules/source, obtain planner design, record terms/ADR/spec/plan.
- [x] Send urgent revocations to company and eticket-v3/prod-ops/mirshad/waselni (#788–792).
- [x] Record acknowledgements and read-only workflow state; identify unsupported live control paths.

### Task 2: Shared rule and fenced publication actions

Files: `src/engine/{standing-rules,dispatch,consult,github-actions-policy,governor}.ts`,
`tests/{standing-rules,size-briefs,dispatch,governor,governor-project-fence,tools-for,publication-policy}.test.ts`.

- [x] Write consumer/classifier/governor regressions and observe expected failures.
- [x] Implement the shared revocation rule and reuse the existing fenced governor; run tests green.
- [x] Retain pre-policy brief characterization, updating only measured policy wording/budgets.

### Task 3: Authoritative instructions and local handoff

- [x] Update CLAUDE/CONTEXT/release policy/store-build and local ignored company instructions;
  annotate superseded historical authorizations rather than silently trusting them.
- [x] Run focused/full local tests and typecheck; read results, audit scope and obtain final planner review.
- [x] Commit locally through mandatory hooks, verify no remote publication by this task, and report
  exact commit/files, worker acknowledgements, running-state evidence and remaining boundaries.

## Evidence and remaining authority boundary

Urgent #1142 follow-up: fresh permission covers all Git merges, including local merge and `git pull`.
The small correction was planned/reviewed with the planner; fetch, edits/tests/builds/commits remain
allowed. Six merge/pull variants and the brief regression failed first (96 pass, seven expected fails).
Current instructions no longer list local merges as allowed.
Follow-up verification: 135 pass, 0 fail across five policy/governor/brief files
(`/tmp/neo-1142-final-tests.log`), final planner review approved, diff check clean. Typecheck still
reports only the existing missing `../src/engine/file-kind` import (`/tmp/neo-1142-typecheck.log`).
No new full-suite success claim is made; the earlier failed full run remains recorded below.

Fresh GitHub reads show no in-progress/queued runs in Neo, eticket-v3, Mirshad or waselni. Mirshad
run 41601103213 attempt 2 is now confirmed completed/cancelled, updated 2026-11-03T08:52:33Z;
all nine jobs are complete. This supersedes the earlier queued snapshot below. The old operator
decision #e0072ab9 is obsolete, not permission for a retry; its runtime card cannot be closed here.
There are currently no Neo project-notes/session/command-control tools in this session's registry,
so no new notification or global runtime-stop acknowledgement is claimed. Earlier #788–792 notices
remain the delivery record. No cancellation by Neo was needed for the verified runs.

Docker shows Mirshad's build/release/deploy runner containers absent; DB/BuildKit/egress support
containers remain up and were not stopped. Some other project runner containers are restarting;
the generic gh-runner has a Runner.Listener but no Runner.Worker in its inspected process list.
This is not proof of global CI inactivity. No database or service was interrupted.

- Initial consumer/governor red: 33 pass, 36 fail. Review regressions caught Compose, workflow-config,
  local `act`, wrapper/workspace options and read-only false positives before their fixes.
- Final policy-focused suite: 143 pass, 0 fail (six files); reviewer independently ran 86 publication
  cases green. Broader seven-file run: 252 pass, one dispatch stall-timing failure; that exact test
  passes alone (one pass). No claim that the whole project is green.
- Final targeted run including the corrected tool-catalogue budget: 161 pass, 0 fail (seven files),
  `/tmp/neo-publication-final-targeted.log`. No long checks remain unread at checkpoint.
- Full `bun test` during implementation: 3,167 pass, 191 fail, two errors (3,358 tests), including
  then-red review cases subsequently corrected and green in focused runs, sandbox/history/browser
  failures and load-sensitive timeouts. Complete names/output: `/tmp/neo-publication-revocation-full.log`.
- `bunx tsc --noEmit`: existing missing `../src/engine/file-kind` in `tests/file-kind.test.ts`;
  final log `/tmp/neo-publication-final-typecheck.log`. No unrelated feature was implemented.
- Planner's final source/security review approved: pure classifier, no execution/eval, fenced before
  trust; Codex/opaque-client/live-approval limits are explicit. `git diff --check` passes. The staged
  security kit exits 0 but warns Docker is unavailable; deep scans were skipped, not claimed clean.
- Mirshad acknowledges local commit `ce65f18368341d1de7edb3b0b7ea41549c7a30a6` (#795), no push or
  DB interruption. Fresh API confirms run 41600893539 cancelled; 41601103213 attempt 2 remains
  queued (updated 08:41:59Z), despite the earlier owner all-cancelled receipt. #798 flags the
  discrepancy. Fresh operator permission for that queued attempt is not established.
- Initial read-only snapshots: Neo/eticket-v3 had no in-progress/queued runs; Neo waiting was empty;
  waselni had no in-progress/queued runs. A later all-repo refresh failed connectivity; do not call
  those earlier snapshots current global state. Prod-ops workflow state is unverified.
- Revocations delivered #788–792; main coordination #797. Open requests #714/#717/#718 withdrawn;
  #719/#720 already fixed. No acknowledgement/owning-file update is verified for the other projects.
  Company session/command controls are absent here. Global `/root/.claude/CLAUDE.md` is outside
  writable scope. Local company `agent/CLAUDE.md` updated in place, intentionally ignored by Git.
- No push, remote merge, workflow trigger/retry, image/artifact publication, deployment, remote
  configuration write, process cancellation, live-ledger mutation or daemon restart by this task.
