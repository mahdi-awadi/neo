# W8 durable readers of retired workspace sources

Configured planner `wcca_dispatch_composition_plan` designed this prerequisite on 2026-11-10. It completes reverify and global private-plan source access without reopening a finished SDK attempt. Local implementation is authorized; no migration activation, publication or restart.

## Domain and authority

A workspace consumer is an engine-owned durable read/check lifetime borrowing a retained or released workspace source. It is neither a todo nor a workspace reservation. Kinds are `reverify` and `plan-source`. It holds source ownership through resource cleanup and atomic verdict/plan-effect application.

Token: `{id: UUID, rootTodoId, sourceTodoId, sourceGeneration, requestedTodoId, requestedOrderId}`. The record additionally stores kind, expected source state (`retained|released`), optional planId/planVersion/planSha256, immutable optional revision, unique absolute normalized storageRoot, state (`reserved|active|finalizing|quarantined|released`), typed singleton container record, optional result (`complete|unavailable|cancelled`) and created/updated/released timestamps. IDs come from the engine, never tool JSON.

## Persistence

Append migration **29**. Preserve committed migrations1–28 byte-for-byte;28 already represents ownership/batches. Although runtime is still27 and28 is not activated, appending29 also preserves any locally created28 database's upgrade path. Do not retrofit the new table into an already committed migration.

`workspace_consumers` has the token and record columns, FKs to workspace root/source+requested todos/requested order/optional plan, unique storage_root, kind/state/result checks, and plan_id present iff plan-source. Released rows require result/released_at and no container; unreleased rows have neither result nor released_at. One partial unique index permits at most one unreleased consumer per root. Recovery index is `(updated_at,id)` for unreleased rows; order and plan indexes support exact lookup. No cascading deletion. Preserve referenced todos, orders and plans during retention; consumer history is retained until explicit graph-aware GC exists.

Admission is transactional: exact current root/todo/generation/source state; no bound owner order, container, pending import/continuation or unfinished original finalization; no open consumer; own-work requested order and durable todo ancestry agree. Reverify checks existing eligibility/success-claim semantics and current requested order. Plan-source checks private folder/writer/execution linkage and expected plan version/hash. Released ownership needs importedSha; source preparation proves its exact owned ref. Enforce existing project/host capacity under the launch-lock contract. Same ID plus identical immutable input is idempotent; contradictory reuse or occupied root refuses.

Public ledger operations: reserve/read/by-root; activate once at a full40/64-hex revision; begin finalization; quarantine; release; reserve/transition/clear the consumer container; bounded keyset recovery pagination. Every mutation compares the complete token. Active operations also compare current source ownership. Cleanup may reconcile an exact labelled consumer resource after a source mismatch, but cannot affect a replacement workspace.

Transitions: reserved→active after source proof; reserved/active→finalizing stops execution; unreleased→quarantined on uncertainty; quarantined→finalizing after resource reconciliation only; finalizing→released after positive cleanup and committed/abandoned effect. No transition out of released. Containers reserve only while reserved/active, using existing operation-state edges; checks require active revision.

Unreleased consumers transactionally hold reserve/retry/continuation/import/preparation/settlement/retirement, and count in existing capacity projections. No UI-only hold or second scheduler. Add `parallel.recoveryConsumersPerPass=100`, positive safe integer, pacing only. Recovery advances keyset cursors past unresolved rows; time never releases a hold.

The specialized `continueWorkspaceConsumerPlan` transaction persists an immutable effectTodoId and canonical normalized effectPayloadHash with the child creation, retired-owner transfer, plan execution update and consumer release. Duplicate Execute compares that receipt, not mutable child fields. Read-only plan consumers may complete without a receipt and cannot later Execute through the released token. Plan writer order and mutable execution todo may differ if immutable order-finalization linkage and ancestry prove the same logical root.

## Resource and source lifetime

Extract the existing create/start/wait/inspect/remove/positive-absence algorithm behind `OwnedContainerStore<Token>`: read, reserve, transition, clear, quarantine. Existing workspace wrappers remain compatible. Consumer wrappers supply their own store and discriminated identity, including scope `workspace-consumer`, full consumer UUID, source root/todo/generation, requested order and operation ID. Never fabricate MainWorkspace or smuggle consumer identity through expectedOrderId. Reuse root locks and individually registered lease children.

Persist admission before directories or containers. Extract durable layout/marker and pinned-bundle helpers from MainCheckout. Retained sources keep their dirty bytes intact; resolve branch/headB through confined Git. Released sources require the recorded owned ref equal importedSha, then reconstruct an independent consumer checkout from that pinned bundle. Original base remains unchanged; canonical HEADA is never the subject. Consumer code cannot commit, import, publish or mutate the owned branch. Hold through setup/checks/evidence and effect application.

Close admission, drain calls, reconcile exact resources and positively remove only consumer-owned storage. Never delete a retained source checkout. Unknown cleanup quarantines. Boot recovery starts no code/model/container, cleans only proved ownership and records unavailable after cleanup.

## Atomic effects

Persist verification evidence, enter finalizing, drain and clean resources, then under the root lock recheck sourceB. One existing ledger transaction validates token plus order/plan version, applies the existing local verdict or canonical-project continuation, and releases the consumer last. Notifications and pumping follow commit. A crash before this transaction leaves a hold and recovery abandons effects as unavailable; a crash after it leaves both effect and release committed. Do not add a pending-verdict subsystem or reopen original order finalization.

Acceptance: prior migrations unchanged, fresh/27/28 upgrade, duplicate admission, source/lineage mismatch, all transactional holds, revision freeze, stale tokens, container CAS/label separation, pruning, fair recovery pages; retained/released sourceB with canonicalA; missing/changed ref; dirty preservation; crash positions; retry while reverify waits; atomic before/after effect crash; duplicate Execute/finalizers; restart and canonical same-name plan collision; no host private Git/FS fallback.
