# Executed plan cards implementation

Local development · Neo #2382 · GitHub issue #16 · ADR 0189

**Goal** — Settle already-executed plan and spec cards without reauthorizing
their builds.

**Spec** — [Executed plan cards](../specs/2026-12-31-executed-plan-cards.md)

**Stack** — Bun, TypeScript, SQLite, existing Git facts and plan configuration.

1. Build an isolated Git and SQLite fixture. Reproduce duplicate approvals
   at `072e705a` with exact authored versions and ledger settlement. Add
   passing and blocked outcomes, legacy provenance, new and revised documents,
   replay, independent reviews and stale actions to the regression tests.
2. Add one reconciliation seam in the plan lifecycle. Bind exact versions to
   authoring or execution evidence and the owning logical task's landed result.
   Preserve unresolved legacy versions and identify their known settlement.
   Invoke the same reconciliation from normal run-end and recovery paths.
3. Surface the settled or reconciliation status in card and console states.
   Keep both locale catalogues complete. Block replay at the plan action seam
   and retain receipt checks at queue admission.
4. Run focused provenance, gate, execution and card integration checks. Commit
   locally, check scope with the established scanner and obtain an independent
   review of the exact revision. Record the frozen gate accurately.

The live daemon, cards, configuration and other tasks are outside this order.
