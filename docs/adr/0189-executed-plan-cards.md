# 0189 · Settle plan cards from their owning work

2026-12-31 · Neo #2382 · GitHub issue #16 · extends ADRs 0036 and 0188

A verified plan can describe work already completed by its authoring todo.
Unchecked steps describe the document's progress markers. They cannot
establish that a settled build is still waiting for its first approval.

Reconcile pending authored reviews in the plan lifecycle using the existing
ledger and Git evidence. Bind the exact version to its verified authorship,
an unambiguous design unit, implementation and logical todo settlement. The
verdict at that revision determines the verification status. Keep an
unresolved legacy review in reconciliation when the execution is known and
the exact relationship is incomplete. Display a blocked verification outcome
alongside the need for reconciliation. Keep both versions' original history
when revised bytes enter a fresh review. Existing approval-driven builds
follow their bound receipts.

Closing every review belonging to a completed todo would also close pending
design-only reviews. Reconstructing an exact review from current disk bytes
would create evidence the operator never supplied. Adding a separate queue or
receipt store would split approval and settlement facts across stores. The
existing SQLite ledger retains the identifiers and can close a matched review
without recording approval, with the established receipt checks still
governing new dispatch.
