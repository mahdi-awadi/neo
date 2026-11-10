# Main todos share the queue and run in owned worktrees

**Status:** designed for local implementation (2026-11-10), under the operator's full WCCA completion order. Runtime activation is not approved. W8.3 remains a separate product proposal requiring review.

**Spec:** `docs/superpowers/specs/2026-11-10-wcca-w8-parallel-work.md`.
**Plan:** `docs/superpowers/plans/2026-11-10-wcca-w8.md`.

## Context

W8.1 asks for multiple main-queue slots; W8.2 adds `dispatch_many` and a synthesis todo. The previous roadmap parked both. The current order reopens local implementation, while requiring risky switches to remain off. ADR-0008's one queue, ADR-0057's worktree functions, ADR-0081's publication approval, ADR-0085's revision-bound evidence and ADR-0103's change-set gates remain authoritative.

`todo-queue.ts` currently selects one running main todo and holds a folder during launch. `dispatch.ts` treats side lanes differently: no main session reuse, different plan/context handling and different completion behavior. Representing parallel main work as a code side lane would silently remove main-work guarantees. `lane-worktree.ts` already supports explicit branch names, retained dirty worktrees and safe non-forced removal. Ledger migrations are currently v27.

## Decision

1. Keep `project_todos` as the only queue. A new small placement module decides whether its head waits, runs in the canonical checkout, or reserves a main worktree. The queue remains the sole launcher.
2. Default to one slot. An explicit project setting above one selects owned worktrees for ordinary main todos; it never changes side-lane or customer placement. Batch dispatch is separately off. Source defaults alone are never reported as runtime settings.
3. Separate canonical project identity from execution folder using an engine-only `mainWorkspace` dispatch option. It keeps main-plan, verification, budget, lineage and completion behavior, but never reuses another todo's session. No side-lane marker is attached.
4. Reuse `createLaneWorktree` / `endLaneWorktree`, with branch `neo/todo-<rootTodoId>` and scrubbed Git execution. Persist ownership before Git or SDK work. Retry and continuation retain the logical root's branch and base. No automatic merge, fetch, pull, push, CI launch or deployment follows completion.
5. Add v28 ownership and batch relationships to the existing SQLite ledger. These are execution/dependency records, not another queue. Transactional reservations, uniqueness and compare-and-set transitions include a durable attempt generation so stale callbacks cannot affect a later running attempt. Preserve referenced todos through pruning and fence automatic supersession to the same logical root. No Redis or second scheduler: all state and the sole daemon writer already live in this ledger.
6. Parallel main work initially uses the governed Claude adapter. The pinned Codex path cannot enforce the same shell/host-resource restrictions; a project configured for parallel work waits with a clear unsupported-provider reason on that adapter. It never silently runs in the canonical checkout. Default one-slot Codex behavior is unchanged.
7. Parallel shell execution requires a dedicated fail-closed supported SDK sandbox profile, exact filesystem grants and no host sockets, preserving own-work public-network policy/private restrictions. Side-lane Bash rules are insufficient: they allow plain Docker run and cannot analyze interpreter/script bodies. Engine verification commands use an isolated digest-pinned already-local Docker image through the existing verifier runner seam, with no pull/network/privileges and only owned mounts. Missing capability holds the feature; no host fallback, host user change or global sandbox activation. Actual confinement requires supported-host positive proof, not mock tests. Governor rules remain defense in depth and retain their documented limitation for opaque public-network code.
8. Change-set legs and main PR rounds stay exclusive canonical-checkout work. They are FIFO barriers: drain parallel work before starting, and do not pass them. An existing active canonical session also blocks parallel starts. A new canonical session cannot start while the pool owns active work. This preserves W6 and prevents branch/resource interference.
9. Batch admission atomically stores children and one synthesis todo, held by dependency facts. A terminal child attempt is not a completed logical child when it has a continuation, pending acceptance, scheduled retry or outstanding verification consumer. Every batch attempt, including slots-one and exclusive canonical execution, registers pending finalization on its existing order record; no synthetic workspace is created. `onEnd` cannot remove artifacts or await observe verification because the observe latch opens after that callback returns. A generalized order-bound post-verification finalizer persists outcome before batch reconciliation and, where applicable, generation-bound workspace cleanup. Recovery resolves pending consumers explicitly rather than inferring success. Reverification resolves the owned branch, never canonical HEAD. Synthesis is released once after every logical child terminates, including failures/cancellations; it receives bounded evidence references and statuses, not sibling transcripts or secrets.
10. A client key scoped to the submitting order makes repeated admission idempotent; the same key with different input is refused. Customer/tainted sources cannot call the tool or forge batch membership. Work class and source come from the caller, never tool arguments.
11. Disabling slots or batches stops new admissions/releases without killing work, deleting branches, losing results or preventing recovery. Existing batch dependencies still settle; an explicitly disabled batch feature holds an unreleased synthesis with a visible reason until re-enabled or cancelled.

## Rejected alternatives

- **Start N sessions in the same checkout:** branch, index, file and service races invalidate evidence.
- **Treat main slots as code side lanes:** silently skips main-plan/context/commit-finish rules and creates unwanted merge work.
- **Create another queue or external queue service:** duplicates durable todo/retry/acceptance ownership; no independent distributed consumer exists here.
- **Track slots or batch completion only in memory/events:** restart and duplicate callbacks can lose ownership or synthesize twice; events remain the audit trail, not the transactional dependency state.
- **Infer completion from a result paragraph:** violates W1 and misreads failures/continuations.
- **Automatically merge children into synthesis:** conflicts with fresh merge approval and allows unverified combinations.
- **Give every worker the Docker socket and rely on a unique name:** the socket still controls other workers' containers. Names are not authority isolation.
- **Extend a Bash blacklist to claim script isolation:** arbitrary interpreters, Git hooks/filters and package scripts escape syntactic classification. Use supported mandatory containment for worker shell and isolated engine checks; do not treat a frozen command as trusted code.
- **Compare only workspace state:** running→retry→running makes an old callback match again. Persist an attempt generation on ownership and port leases.
- **Pretend port allocation prevents every collision:** external processes need not respect the ledger; reservation plus bind probing reduces races, and a later collision is an explicit failure, never a reason to kill another process.
- **Build the company layer as part of this queue change:** W8.3 changes the product model and has an explicit separate review gate.

## Consequences

The first release is dormant: one main slot, no batch tool, no new loops, no production changes. v28 is additive and previous migrations are immutable. Safe rollback disables admission and waits for active work and verification finalizers to settle; older binaries must not launch unfinished v28 work. Runtime activation needs later explicit configuration/reload actions, available supported SDK containment, a pre-provisioned local digest-pinned check image and positive supported-host isolation proof. No image build/pull/publication or dependency installation is part of activation. Host-resource-dependent work needs an exclusive main todo. Referenced ownership/batch/continuation rows are retained until a future explicit graph-aware retention policy; no silent pruning may break recovery or outcomes.

An older binary does not understand a queued synthesis's dependency hold. W5 may declare backward-compatible rollback only after unfinished v28 facts are drained/reconciled; otherwise this deployment is forward_only/needs_operator. Turning off the new switches alone does not make the database safe for an unaware binary. This is a rollout precondition, not a change to old binaries or permission to deploy.
