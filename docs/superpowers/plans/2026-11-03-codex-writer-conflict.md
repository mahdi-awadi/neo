# Codex writer-conflict implementation plan

> For agentic workers: execute natively, test-first, with verification and final planner review.
> Operator authorizes this local engine repair, not publication, runtime mutation or restart.

**Goal:** Preserve the active writer and prevent repeated initialization failures from draining
the same project's todo queue; provide same-todo recovery when ownership is clear.

**Architecture:** One pure conflict matcher; existing SDK result → dispatch failure → durable
project pause. Reuse targeted retry instead of a second queue/lock/approval system.

**Tech stack:** Existing Bun/TypeScript, SQLite queue interfaces, fake SDK tests. No dependencies.

**Spec:** `docs/superpowers/specs/2026-11-03-codex-writer-conflict.md`.

## Global constraints

Local-only #1142 hold. No push/merge/CI/deploy/restart, locks/process kills, eTicket writes or direct
live-ledger mutation. Preserve every existing failed/running todo and local working file.

## Review focus

Thrown startup errors versus streamed failures; -32600 near-misses; existing manual/foreign pauses;
same-ID retry ordering; main/side queue release and project isolation; source-built versus live.

### Task 1: Evidence and design

- [x] Inspect sanitized runtime/source evidence and obtain planner design; record ADR/spec/terms.
- [x] Ask supported-control routes (#803–805); distinguish no action receipt from a recovery.

### Task 2: SDK and dispatch classification

Files: `src/engine/{codex-session-conflict,session-runner,dispatch}.ts`,
`tests/{codex-session-conflict,session-runner,dispatch}.test.ts`.

- [x] Add failing consumer regressions for streamed/thrown ownership errors and near-misses.
- [x] Add the shared matcher and result flag; cover one-shot/live startup and stream failures.
- [x] Map the flag/start exception to non-API `session_conflict`; prove no backoff/new thread.

### Task 3: Durable queue hold and targeted retry

Files: `src/engine/{todo-queue,todo-retry}.ts`, `tests/todo-retry.test.ts`.

- [x] Reproduce default-continue drain; assert same failed row, project pause and no successor.
- [x] Pause before main/side release; preserve unrelated/manual pauses and dirty work.
- [x] Retry the exact conflict row at head, clear only its own pause; block generic bypass/resume.
- [x] Verify repeated conflict, other-project progress and ordinary retry semantics.

### Task 4: Verify and local checkpoint

- [x] Update runbook/docs and targeted recovery instructions; do not claim live application.
- [x] Run focused/full tests, typecheck, security/diff checks and final planner review; read results.
- [x] Commit locally through hooks; re-read live metadata and report exact state or required
  supported-control/restart approval. Never apply/restart on the strength of this local build.

## Verification / handoff

- Red-first logs reproduced SDK classification, queue drain, dispatch startup, settled handoff,
  manual-pause masking, late reply and historical-page masking failures before their fixes.
- Final focused queue/ledger/matcher tests: 55 pass, zero fail. SDK/dispatch ownership tests:
  10 pass, zero fail. Final planner and parser/security review approved; diff check clean.
- Post-review `bun test`: 3234 pass, 152 fail, one error (3386 tests, 255 files). Broad failures
  include inaccessible `/root/.codex`, denied server binding/browser infrastructure and missing
  `src/engine/file-kind` WIP. These are not a green suite; all new conflict tests passed.
- `bunx tsc --noEmit`: fails on the existing `tests/file-kind.test.ts` missing module import.
- Security staged scan invoked normally: Docker unavailable, scan skipped (not a clean scan).
  Mandatory commit hook remains enabled. No baseline/hook/security policy modified.
- Final read-only ledger: #1125/#1146/#1147 failed; #1149 done; no active/waiting eTicket todos
  and no project pause. Ownership still unverified, no runtime recovery performed. Request #803
  updated; supported owner/session controls and fresh safe-apply/restart permission remain needed.
- Local checkpoint on `fix/codex-session-writer-conflict`; no push, merge, restart or deployment.
