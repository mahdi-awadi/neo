# Executed plan cards

Local development · Neo #2382 · GitHub issue #16 · ADR 0189

## Goal

Show the settled execution outcome on both documents of an implemented design
unit. Keep each document's exact review history. A blocked verification gate
must remain visible and an old card must be unable to dispatch the build again.

The original corrective spec and plan both appeared as v1 build approvals on
running build `3322575`. On candidate `072e705a`, verified copies of the same
documents still became build approvals in an isolated ledger. The two
independent parked design cards have their own authoring order.

## Interface

Reconcile pending authored reviews through the existing plan lifecycle. Use
the plan's authoring order, the logical todo's settlement, evidence of
implementation and the verdict at the settled head.
Use the existing verification path classification to distinguish implementation
from design-only changes. Resolve ambiguity within a design unit conservatively.
Keep the recheck idempotent and fence build actions against stale card state.
Existing build receipts still govern the approval-driven execution path.

An exact executed version can show done or verification blocked. A legacy
review with evidence that its owner implemented the unit and incomplete exact
provenance shows reconciliation required alongside the known outcome. When
verification was blocked, both facts appear on the card. A reconciliation
decision records no operator consent.

## Acceptance criteria

1. A verified plan and its spec settle as done when the owning work executed
   their exact versions and passed verification at the recorded revision.
2. The same evidence of execution and a blocked verification verdict produce
   verification-blocked cards without build controls, even when the checklist
   has open items.
3. Missing exact evidence for a legacy card tied to implemented work results in
   reconciliation and retains the original attachment identity. File discovery
   alone still produces a candidate. Unknown provenance cannot authorize work.
4. A genuinely new plan and a new verified revision require review. Revising
   only checkbox bytes creates a new review version for a formerly executed
   plan. Stale actions cannot affect the new version.
5. Discovery and settlement can occur in either order. Restart and replay
   converge on the same status, preserve history and start no work.
6. A separate design-only order retains its pending card and decision. A
   terminal status, title or project match alone cannot prove implementation.
7. Original files, prior receipts and version history remain readable. Replay
   and stale build commands cannot dispatch a second todo for an executed version.
8. Exercise the focused regression and affected integration paths before
   independent review of the final local revision. The existing verification
   gate keeps its configuration and its actual outcome.
