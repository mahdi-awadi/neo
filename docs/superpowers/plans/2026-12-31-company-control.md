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

Neo classifies this plan as large. Build requires **Approve & build** on this
revision and its matching spec. The v1 card cannot authorize this build. Focused
reproduction showed that the company selects Codex and that a company-folder
alias can be queued as engineering work. The separate `neo` project queued
successfully. These results establish the starting behavior for Step 1.

For reference after approval, inspect local stash commit
`0ce4e0b2f64b666ed46fc155e36355e5084ea91f` with
`git stash show -p --include-untracked <sha>`. The old role tests assumed a
Claude-only company and are superseded. The three passing SQLite store tests
are an unintegrated sketch. Review individual pieces against this revision
before reusing them.

## Global constraints

- Preserve task #2379 and its revision `cd7b99e9`. Before any #2380 edits
  that overlap #2379, require independent review and a passing full serial
  verification from a clean checkout of the #2379 baseline, including any
  follow-up fix. Keep the frozen checks unchanged. The run on `cd7b99e9`
  passed install and typecheck, with 11,158 tests passed, 55 skipped and
  15 failed. Independent review found a legacy plan approval without an
  exact-version receipt. Overlapping edits remain held until #2379 is
  resolved and independently verified.
- Work in the Neo development checkout. Publication, CI launches, daemon restarts
  and deployment require separate operator approval.
- Reuse existing roles, queue admission, session ownership, localization and
  tool policy. Use focused tests and separate logs for long checks.

## Review focus

- A company launch, resume or wake preserves provider, account and billing.
- A claimed restricted Codex launch cannot write through a built-in edit tool
  or use helpers even when ambient configuration normally enables them.
- A differently spelled path to the company cannot become an engineering target.
- A duplicate delivery ID and two identical messages with different IDs diverge.
- A correction during active concurrent tools waits until all relevant items finish.
- A process exit around SDK acceptance preserves the input and stops blind replay.

## Step 1 — Prove and enforce company authority for both selectable SDKs

Own the company-policy changes in `src/engine/codex-own-work.ts`,
`src/engine/worker-network.ts`, `src/engine/worker-profile.ts`,
`src/engine/session-runner.ts`, `src/engine/pipeline.ts`,
`src/engine/dispatch.ts` and directly related tests. Release shared source
files before Step 3 or Step 4 changes them.

- [ ] Add failing company permission tests to `tests/session-runner.test.ts`.
  Exercise both Claude governor callbacks, including trusted project rules,
  and assert denial of shell, writes, helpers and foreign tools while company
  dispatch remains available.
- [ ] Add a launch-adapter seam that runs the actual installed 0.180.0 SDK and
  CLI in an isolated disposable context. Verify the effective native policy
  with shell execution, built-in edit and helper denial checks, foreign and
  ambient tool denial, and successful allowlisted Neo dispatch. Verify that
  ignoring user configuration preserves selected account auth. Exercise
  helper denial with multi-agent features enabled; `--no-subagents` alone
  is insufficient. Verify refusal even if an edit tool remains exposed.
  Until this executable proof passes, keep the company Codex path held.
- [ ] In `tests/pipeline.test.ts` and the nearest dispatch test, cover plain
  company selection and both selected providers across launch, resume and
  automatic wake. For each provider, exercise the real named `neo` dispatch
  and assert that the company itself cannot execute code. Cover denial of
  canonical company-directory aliases.
  Check provider/account/thread compatibility, unchanged billing and Solo
  restrictions. With a usable Codex manager selected and Claude rate-limited,
  assert successful Codex admission, zero Claude launches, and no Claude
  rate-limit warning or hold. Assert a specific cause and safe remediation when
  restrictions are unavailable or provider policy rejects the selection.
- [ ] Wire company restrictions through provider selection, run configuration
  and the tool governor. Use the role-specific Codex exception only after the
  capability proof, preserving ADR 0172 for engineering work.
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
  and writer-conflict behavior, and Claude urgent next-step and ordinary
  after-turn timing.
- [ ] Persist before preemption, then use the existing Codex per-turn abort
  mechanism at a safe checkpoint. Close the prior resources before continuing
  on the known thread. Preserve pending follow-ups and input attribution.
- [ ] Run the focused runner tests and record results.

## Step 4 — Wire operator input and safe recovery

Own `src/engine/pipeline.ts`, `src/engine/dispatch.ts`, `src/engine/registry.ts`,
`src/engine/reload.ts` and `src/daemon.ts`, with the related tests. Include
`src/frontends/web/composer.ts`, the composer paths in `src/frontends/web/app.ts`,
`src/frontends/web.ts` (`POST /msg`), `src/engine/web-channel.ts`,
`src/frontends/telegram.ts` and existing localization catalogues. Wait for
earlier owners of these files and use the ledger's ownership rules.

- [ ] Add red tests for ordinary Send to both busy SDKs, omitted `POST /msg`
  timing, one-message urgent intent across the web composers and API, and explicit Telegram
  opt-in where available. Cover actor and target refusal, attachment ownership
  and stable input deduplication. Engine notes, dispatcher wakes,
  `project_message` and ordinary traffic cannot trigger preemption.
- [ ] Add a receipt test at HTTP and channel admission. Today `POST /msg`
  responds before the asynchronous channel send settles. Urgent success must
  wait for a committed acceptance and stable input ID, and failed admission
  must preserve composer text and attachments. A receipt indicates acceptance.
- [ ] Set ordinary Send and omitted API timing to after-turn for both SDKs.
  Use native Claude next-step or a safe Codex checkpoint only for validated
  urgent input. Consume cause by delivered identity, including
  when priority changes order. Emit accurate checkpoint, protected hold,
  native next-step and after-turn notices in English and Arabic.
- [ ] Exercise recovery twice and cover failed preparation, already delivered
  input and indeterminate provider acceptance.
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
