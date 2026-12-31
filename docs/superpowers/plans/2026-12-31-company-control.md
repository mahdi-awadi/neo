# Company authority and operator corrections implementation plan

> **For agentic workers:** Use the Superpowers subagent-driven-development or
> executing-plans workflow. Record each step's failing test before implementing
> its production behavior.

**Goal** — Implement the two development fixes in Neo engineering todo #2380.

**Architecture** — The existing session launch and dispatch paths enforce company
and project-worker authority. Session control hands typed inputs to the existing
SDK adapters, with Codex claims and delivery state persisted in the ledger.

**Tech stack** — Bun, TypeScript, SQLite, Claude Agent SDK and Codex SDK 0.180.0.

**Spec** — [Company authority and operator corrections](../specs/2026-12-31-company-control.md).

## Design checkpoint

Neo classifies this plan as large. Build awaits **Approve & build**. Focused
reproduction showed that the company selects Codex and that a company-folder
alias can be queued as engineering work. The separate `neo` project queued
successfully. These results establish the starting behavior for Step 1.

After approval, inspect the local stash commit `0ce4e0b2f64b666ed46fc155e36355e5084ea91f` with `git stash show -p --include-untracked <sha>` and restore with `git stash apply <sha>` only if the base still matches. It contains failing company regression tests and three passing SQLite store tests. Integration is pending.

## Global constraints

- Start from local `cd7b99e9` and preserve task #2379. Keep verification policy unchanged.
- Work in the Neo development checkout. Publication, CI launches, daemon restarts
  and deployment require separate operator approval.
- Reuse existing roles, queue admission, session ownership, localization and
  tool policy. Use focused tests and separate logs for long checks.

## Review focus

- A manager resumed while the operator selects Codex still has company authority.
- A differently spelled path to the company cannot become an engineering target.
- A duplicate delivery ID and two identical messages with different IDs diverge.
- A correction during active concurrent tools waits until all relevant items finish.
- A process exit around SDK acceptance preserves the input and stops blind replay.

## Step 1 — Enforce company authority

Own the company-policy changes in `src/engine/codex-own-work.ts`,
`src/engine/worker-network.ts`, `src/engine/worker-profile.ts`,
`src/engine/session-runner.ts`, `src/engine/pipeline.ts`,
`src/engine/dispatch.ts` and directly related tests. Release shared source
files before Step 3 or Step 4 changes them.

- [ ] In `tests/session-runner.test.ts`, cover a Codex-selected company and both
  permission callbacks. Assert ordinary write, shell, helper and foreign-tool
  denial with management dispatch preserved.
- [ ] In `tests/pipeline.test.ts` and the nearest dispatch test, cover plain
  company selection, the real named `neo` dispatch, the company-directory alias
  denial and resume with the effective provider. Cover a Solo Codex pin and
  assert a truthful company hold with no Claude or Codex launch.
- [ ] Restrict the company at provider selection, run configuration and the
  tool governor. Preserve existing project and Solo admission.
- [ ] Run the directly affected runner, pipeline and dispatch tests and record
  exact failing and passing commands.

## Step 2 — Persist accepted Codex inputs

Own `src/engine/ledger.ts`, `src/engine/ledger-migrations.ts`, the dedicated
durable input module and its focused tests. This work can run with Step 1.

- [ ] Write a failing reopen test with a temporary ledger. Cover pending,
  claimed, delivered and indeterminate inputs, identical text under different
  IDs, and wrong-owner recovery.
- [ ] Add transactional acceptance, ordered claims and acknowledgements keyed
  by input identity. Keep order, todo, cause and known SDK thread available
  to the runner and recovery adapters.
- [ ] Run the focused persistence and migration tests. Share the resulting
  interface with the runner and integration owners.

## Step 3 — Apply priority at the SDK boundary

Own `src/types.ts`, `src/engine/session-runner.ts` and
`tests/session-runner.test.ts` after Step 1 releases them. Consume the ledger
interface from Step 2. Carry stable delivery identity through runner callbacks.

- [ ] Add red tests using gated SDK streams. Cover normal order, priority before
  queued ordinary work, concurrent tool holds, production holds, existing stop
  and writer-conflict behavior, and Claude next-step and after-turn timing.
- [ ] Persist before preemption, then use the existing Codex per-turn abort
  mechanism at a safe checkpoint. Close the prior resources before continuing
  on the known thread. Preserve pending follow-ups and input attribution.
- [ ] Run the focused runner tests and record results.

## Step 4 — Wire operator input and safe recovery

Own `src/engine/pipeline.ts`, `src/engine/dispatch.ts`,
`src/engine/registry.ts`, `src/engine/reload.ts`, `src/daemon.ts` and the
corresponding tests and localized notices. Wait for any earlier edits to these
files. Use the runner's chosen input identity and the ledger's ownership rules.

- [ ] Add red tests for operator-only priority, cause handling when priority
  changes order, truthful operator notices and recovery after ledger reopen.
  Through normal `handleMessage`, address a busy Codex session with an ordinary
  operator message and assert explicit origin and priority. Assert that project
  notes, dispatcher wake, `project_message` and after-turn traffic never
  acquire operator origin or preempt the turn.
  Exercise recovery twice and cover failed preparation, already delivered
  input and indeterminate provider acceptance.
- [ ] Keep project notes and engine follow-ups on their existing paths. Pass
  operator origin and input identity at message admission and consume cause
  by delivered identity.
  Emit accurate checkpoint, hold and after-turn notices in English and Arabic.
- [ ] Restore inputs through the owning session or todo and its ordinary
  admission path. Use durable SDK evidence to reconcile ambiguous acceptance.
  Keep an unresolved claim visible and recoverable without replay.
- [ ] Run only the affected integration and recovery tests and record results.

## Lead completion

- [ ] Inspect each diff and read its focused test results. Run typecheck once
  on the integrated revision.
- [ ] Obtain final planner review, fix concrete findings and commit local
  checkpoints. Run security scope and any required reviews for the change.
- [ ] Report task ID, revision, focused evidence and next action using Neo's
  terminal report. Neo runs its frozen clean-checkout verification separately.
