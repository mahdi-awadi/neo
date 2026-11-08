# Push Trivy Committed-Tree Implementation Plan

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
- Existing authorization covers normal dev push after gates pass, not force pushes, merges, production deployment or service restarts.

## Review focus

- Ignore/export attributes and dirty working files cannot hide committed unsafe content.
- Every pushed tip is covered even when another remote already contains it.
- Snapshot materialization cannot follow a path outside its owned temporary root.
- A failed snapshot cannot become an empty passing scan or a working-folder fallback.
- Multi-tip report aggregation preserves relative paths and baseline fingerprints.

## Task 1: Complete snapshots at the existing scan seam

Owner: scanner implementer; `tools/security/push-snapshots.ts` (or a single equivalently named helper), `tests/security-push-snapshots.test.ts` and helper-related additions to `tests/security-scan.test.ts`.

- [ ] Add failing interface tests for positive-tip resolution, duplicate tips, exclusions, invalid input, full committed content, ignored-but-tracked files, export-ignore and dirty-worktree independence (AC1-4).
- [ ] Implement the small Git-object snapshot helper with NUL-safe paths and raw blob bytes. Reuse Git's ref semantics and the existing Bun tooling, with no checkout filters or archive omission.
- [ ] Add failing tests then handle whitespace paths, safe internal links, escaping/cyclic links, unsupported entries and Git/materialization errors (AC5-6). Verify no outside writes and cleanup of partial state.
- [ ] Run targeted tests/typecheck. The lead reviews the diff and commits the independently testable helper checkpoint with these design documents.

## Task 2: Feed push Trivy and preserve coverage

Owner: scanner implementer; `tools/security/scan.sh`, `tests/security-scan.test.ts`, and `docs/security-checks.md` only. Adjust helper tests if required without touching other workers' files.

- [ ] Extend the existing fake-Docker fixture to inspect snapshot content and emit high findings. Demonstrate the old scanner fails the scope/identity regressions.
- [ ] Wire push-only Trivy scans for each snapshot; keep full/baseline working-folder behavior, other scanners, exact historical Gitleaks range and report thresholds unchanged.
- [ ] Prove aggregation, stable relative fingerprints, explicit snapshot-error blocking, cleanup, full/baseline behavior and unchanged scanner-outage policy (AC4, AC6-8).
- [ ] Document committed push scope and working-folder nightly scope, with no exclusions or fingerprint acceptance. Run targeted tests and typecheck; the lead reviews and commits.

## Task 3: Review and real publication gates

Owner: lead.

- [ ] Obtain planner final review and input-handling/security review of revision parsing, paths, symlinks and shell argument handling; address findings.
- [ ] Resolve supported-executor request #944 and apply/select the reviewed source kit through the established route. Verify the installed pre-push hook actually uses the reviewed implementation; do not rely on a skipped Docker scan.
- [ ] Run real security scanning and required install/typecheck/full tests at the final intended SHA. Preserve logs, scan reports and exit statuses; do not infer success from the unit fixtures.
- [ ] When gates pass, perform the already authorized normal dev push and verify live remote SHA and same-SHA CI state. Otherwise report the exact remaining executor or scan dependency with the code checkpoints committed.

## Local implementation and review evidence (2026-11-08)

Tasks 1 and 2 are implemented. Helper contract tests failed before implementation (`/tmp/neo-1289-snapshots-red.log`). The four scanner integration regressions failed against the original scanner (`/tmp/neo-1289-trivy-red.log`), including ignored local findings, dirty-copy concealment, missing multi-tip coverage and invalid revisions passing.

The complete helper and security scanner fixture files now pass: **44 pass, 0 fail**, 145 assertions (`/tmp/neo-1289-security-targeted.log`). `bunx tsc --noEmit`, `bash -n tools/security/scan.sh` and `git diff --check` exit 0. The final planner and manual input/security reviews found no blocking issues. The built-in `/security-review` is unavailable in this executor; no invocation is claimed.

These fixtures validate the corrected scan input and gate behavior; they do not reproduce the actual pinned scanners. Applying/selecting the reviewed kit and running its real Docker gate remain dependencies of executor request #944. The historical report is preserved and is not treated as cleared by these tests.
