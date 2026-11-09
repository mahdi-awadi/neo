# Push Trivy Committed-Tree Implementation Plan

> **Permission update (2026-11-09):** Publication authorization statements below are historical and superseded. This docs audit permits local edits, tests and commits only. Git push/merge/pull, workflow launches/retries, image or artifact publication, deployment and remote CI configuration changes require fresh explicit operator approval.

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans task by task. The lead reviews, verifies and commits.

**Goal:** Bind push-layer Trivy findings to every complete committed tree being published and resolve #1289's proven scan-scope defect without weakening any gate.

**Architecture:** One internal Git snapshot helper feeds the existing Trivy invocation and findings aggregation for push only. Existing full/nightly coverage and all other scanners retain their inputs and policies.

**Tech Stack:** Existing Bun/TypeScript, Git plumbing, Bash and pinned Trivy Docker image. No dependencies.

**Spec:** `docs/superpowers/specs/2026-11-08-push-trivy-committed-tree.md`

## Global constraints

- Follow ADR-0104 and every acceptance criterion in the spec.
- Never modify `.security/baseline.json`, frozen check policy, scanner thresholds or installed host files; never disable or bypass a hook.
- Preserve generated evidence and ignored research content.
- Keep helper/tests within `/home/neo`; source installation and real Docker runs await the supported executor route (#944).
- The operator's later explicit authorization covers branch consolidation and normal `dev` publication followed by promotion/publication of tested `dev` to `main`, including existing CI/release effects; see [the consolidation plan](2026-11-08-branch-consolidation.md). It does not authorize force pushes, branch deletion, unrelated-project changes or direct service restarts.

## Review focus

- Ignore/export attributes and dirty working files cannot hide committed unsafe content.
- Every pushed tip is covered even when another remote already contains it.
- Snapshot materialization cannot follow a path outside its owned temporary root.
- A failed snapshot cannot become an empty passing scan or a working-folder fallback.
- Multi-tip report aggregation preserves relative paths and baseline fingerprints.

## Task 1: Complete snapshots at the existing scan seam

Owner: scanner implementer; `tools/security/push-snapshots.ts` (or a single equivalently named helper), `tests/security-push-snapshots.test.ts` and helper-related additions to `tests/security-scan.test.ts`.

- [x] Add failing interface tests for positive-tip resolution, duplicate tips, exclusions, invalid input, full committed content, ignored-but-tracked files, export-ignore and dirty-worktree independence (AC1-4).
- [x] Implement the small Git-object snapshot helper with NUL-safe paths and raw blob bytes. Reuse Git's ref semantics and the existing Bun tooling, with no checkout filters or archive omission.
- [x] Add failing tests then handle whitespace paths, safe internal links, escaping/cyclic links, unsupported entries and Git/materialization errors (AC5-6). Verify no outside writes and cleanup of partial state.
- [x] Run targeted tests/typecheck. The lead reviews the diff and commits the independently testable helper checkpoint with these design documents.

## Task 2: Feed push Trivy and preserve coverage

Owner: scanner implementer; `tools/security/scan.sh`, `tests/security-scan.test.ts`, and `docs/security-checks.md` only. Adjust helper tests if required without touching other workers' files.

- [x] Extend the existing fake-Docker fixture to inspect snapshot content and emit high findings. Demonstrate the old scanner fails the scope/identity regressions.
- [x] Wire push-only Trivy scans for each snapshot; keep full/baseline working-folder behavior, other scanners, exact historical Gitleaks range and report thresholds unchanged.
- [x] Prove aggregation, stable relative fingerprints, explicit snapshot-error blocking, cleanup, full/baseline behavior and unchanged scanner-outage policy (AC4, AC6-8).
- [x] Document committed push scope and working-folder nightly scope, with no exclusions or fingerprint acceptance. Run targeted tests and typecheck; the lead reviews and commits.

## Task 3: Review and real publication gates

Owner: lead.

- [x] Obtain planner final review and input-handling/security review of revision parsing, paths, symlinks and shell argument handling; address findings.
- [ ] Resolve supported-executor request #944 and apply/select the reviewed source kit through the established route. Verify the installed pre-push hook actually uses the reviewed implementation; do not rely on a skipped Docker scan.
- [ ] Run real security scanning and required install/typecheck/full tests at the final intended SHA. Preserve logs, scan reports and exit statuses; do not infer success from the unit fixtures.
- [x] When gates pass, perform the already authorized normal dev push and verify live remote SHA and same-SHA CI state. Otherwise report the exact remaining executor or scan dependency with the code checkpoints committed. **Completed through the blocked-case handoff: dependency reported; no publication.**

## Local implementation and review evidence (2026-11-08)

Tasks 1 and 2 are implemented. Helper contract tests failed before implementation (`/tmp/neo-1289-snapshots-red.log`). The four scanner integration regressions failed against the original scanner (`/tmp/neo-1289-trivy-red.log`), including ignored local findings, dirty-copy concealment, missing multi-tip coverage and invalid revisions passing.

The complete helper and security scanner fixture files now pass: **44 pass, 0 fail**, 145 assertions (`/tmp/neo-1289-security-targeted.log`). `bunx tsc --noEmit`, `bash -n tools/security/scan.sh` and `git diff --check` exit 0. The final planner and manual input/security reviews found no blocking issues. The built-in `/security-review` is unavailable in this executor; no invocation is claimed.

These fixtures validate the corrected scan input and gate behavior; they do not reproduce the actual pinned scanners. Applying/selecting the reviewed kit and running its real Docker gate remain dependencies of executor request #944. The historical report is preserved and is not treated as cleared by these tests.

## Execution checkpoint: reconcile committed work (2026-11-08)

Tasks 1 and 2 were completed and committed together in `26b47eff079d98507e1c79914e891fbdd5bcf37e`, including the independently testable helper, integration, tests, documentation and ADR-0104. The single combined checkpoint differs from the two suggested checkpoints; it does not omit either task's implementation or verification. The scanner source, both test files and `docs/security-checks.md` remain byte-identical to that reviewed commit. The saved red/green logs above establish the completed work, so this resume does not duplicate the implementation or repeat unchanged passing checks.

Final planner and manual input/security reviews covered revision parsing, raw-object identity, safe path/link materialization, report aggregation and shell arguments without blocking findings. The review checkbox records those actual reviews; it does not claim the unavailable built-in `/security-review` command was invoked. This is a progress-only documentation reconciliation; no new glossary term or ADR decision is needed.

The later integrated code commit `cfc74114df05f3787529521d2e85150071040c23` has an actual snapshot smoke check matching all **1,308 committed paths and blob hashes** (`/tmp/neo-1290-candidate-smoke.log`). Its frozen install and typecheck exited 0; full tests exited 1 with **7,436 pass, 18 skip and 245 executor failures** (`/tmp/neo-1290-final-tests.log`, `/tmp/neo-1290-final-failure-comparison.json`). These results are reused as evidence, not represented as passing publication gates.

Task 3 is **not complete**. Its two prerequisite checkboxes remain unchecked: the supported executor/installed-kit verification and the real security/full-verification gates. Request #944 remains open; consultation #948 supplies no callable executor API, schema or target selector. A fresh Docker probe on this resume again fails with permission denied on `/var/run/docker.sock`. The supported executor must provide writable isolated home/cache/temp fixtures, Bun IPC/listeners, browser and scoped detached-job access, actual Docker scanners, and verified use of the reviewed kit/helper by the normal pre-push hook. No baseline, hook, scanner threshold, test assertion or sandbox restriction has been changed to get past these dependencies.

The final conditional checkbox is complete only through its explicit **otherwise report** branch: the code checkpoints are committed and the exact blocker is reported in request #944 and result note #947. It does not mean that a push, remote-SHA verification after publication or same-SHA CI passed. No push or main promotion has occurred. Once the missing executor is available, resume the two unchecked gates on the intended final commit, then perform the existing authorized publication sequence without another approval request.
