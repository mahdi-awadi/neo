# Plan provenance and safe dismissal correction implementation plan

> Use the operator's subagent-driven workflow with one owner per file.

**Goal** — Close the exact-version gap and restore #2379's approval holds and
card actions in corrective job #2381.

**Architecture** — Share ordinary plan admission across card actions and queue
launch. Carry verified private mutation facts through the existing plan watch.

**Stack** — Bun, TypeScript, SQLite and the existing operator console.

**Spec** — [Plan provenance correction](../specs/2026-12-31-plan-provenance-correction.md)

## Constraints and review focus

Local development only. Preserve the frozen checks and historical records.
Leave #2380 parked. Examine legacy sent cards, checkbox-only changes, receipt
reuse across todos, refresh failures and stale confirmations. For each change
observe the focused failure first, then verify the repair and inspect its diff.

## Work

- [ ] Reproduce the original failing cases in a clean checkout of `33225759`.
  Match each failure by name and assertion to the `cd7b99e9` log. Keep the
  same install and runtime conditions and record differences.
- [ ] In `tests/dispatch-main-workspace.test.ts`, exercise a normal write,
  failed refresh, unavailable card and end of run. Pass both contents to
  `PlanWatch.written` from the private mutation observer and keep path-only
  discovery separate. Keep the recovered todo on its existing review
  through the queue's settlement and restart paths. In `tests/todo-retry.test.ts`
  assert it stays blocked and cancellation preserves the document without
  starting work. A lost confined writer requires cancellation and a fresh review.
- [ ] In `tests/plan-provenance.test.ts` and `tests/plan-execute.test.ts`,
  pin legacy refusal, historical preservation, changed bytes and redirect
  handling. In `src/engine/plans.ts` require exact evidence before authorizing
  either the held writer or the queue. Exercise all build verbs and a valid
  card. Keep genuine positive fixtures for plan and chat actions.
- [ ] In `tests/todo-queue.test.ts`, start from a valid approval and vary one
  field at a time. Include missing evidence, replay, cancellation and changes
  across a wait. In `src/engine/todo-queue.ts` validate before any dispatch,
  bind the todo and receipt transactionally and recheck at launch. Register
  the refusal in `src/engine/todo-wait.ts`. Check the queue, liveness and
  existing wizard controls.
- [ ] Check the confirmed cancellation and candidate actions in
  `tests/console-needs-you.test.ts`, `tests/web.test.ts` and the plan card
  tests. Restore the explicit confirmed cancellation in
  `src/frontends/web/app.ts` and preserve the distinct dismissal effect.
- [ ] Commit reviewed checkpoints. Obtain independent review. Run frozen
  install, typecheck and serial full suite on a clean checkout at the final
  revision. Record logs, totals, inherited failure remedies and gate status.
