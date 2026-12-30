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
4. Reuse the checkout ownership/lifetime orchestration with an independent-private-clone adapter on `neo/todo-<rootTodoId>`, not linked Git metadata. Source comes from an engine-owned pinned local bundle; no hardlinks/alternates/ambient config. Retry/continuation retain branch/base. Verified local object import and CAS update only the owned canonical branch; no merge, remote fetch, pull, push, CI or deployment.
5. Add v28 ownership and batch relationships to the existing SQLite ledger. These are execution/dependency records, not another queue. Transactional reservations, uniqueness and compare-and-set transitions include a durable attempt generation so stale callbacks cannot affect a later running attempt. Preserve referenced todos through pruning and fence automatic supersession to the same logical root. No Redis or second scheduler: all state and the sole daemon writer already live in this ledger.
6. Parallel main work initially uses the governed Claude adapter. The pinned Codex path cannot enforce the same shell/host-resource restrictions; a project configured for parallel work waits with a clear unsupported-provider reason on that adapter. It never silently runs in the canonical checkout. Default one-slot Codex behavior is unchanged.
7. Withdraw the proposed linked-worktree SDK-shell sandbox: pinned 0.3.316 source proves additive shared-.git allowances and non-overridable trusted shell exclusions. Expose only an engine-owned file/check/commit/fetch/consult façade with tools=[], settingSources=[], skills=[], plugins=[], strictMcpConfig and no native Agent/Bash. All project-controlled code, including private hooks and controlled commits, runs in digest-pinned already-local containers with no credentials/network/host privileges or canonical metadata mount. Public Internet remains the governed read-only fetch capability, separate from code execution. Preserve trusted security gates and ADR-0083/0108 planner/implementer/lead roles through sealed tools and safe consult: standard/big steps retain configured implementer delegation, bounded edit/check ownership and parent budget lineage; the lead reviews and commits. Missing Docker/image yields explicit unavailability; correctness no longer depends on a nonexistent SDK override. No host UID change or global policy activation.
8. Change-set legs and main PR rounds stay exclusive canonical-checkout work. They are FIFO barriers: drain parallel work before starting, and do not pass them. An existing active canonical session also blocks parallel starts. A new canonical session cannot start while the pool owns active work. This preserves W6 and prevents branch/resource interference.
9. Batch admission atomically stores children and one synthesis todo, held by dependency facts. A terminal child attempt is not a completed logical child when it has a continuation, pending acceptance, scheduled retry or outstanding verification consumer. Every batch attempt, including slots-one and exclusive canonical execution, registers pending finalization on its existing order record; no synthetic workspace is created. `onEnd` cannot remove artifacts or await observe verification because the observe latch opens after that callback returns. A generalized order-bound post-verification finalizer persists outcome before batch reconciliation and, where applicable, generation-bound workspace cleanup. Recovery resolves pending consumers explicitly rather than inferring success. Reverification resolves the owned branch, never canonical HEAD. Synthesis is released once after every logical child terminates, including failures/cancellations; it receives bounded evidence references and statuses, not sibling transcripts or secrets.
10. A client key scoped to the submitting order makes repeated admission idempotent; the same key with different input is refused. Customer/tainted sources cannot call the tool or forge batch membership. Work class and source come from the caller, never tool arguments.
11. Disabling slots or batches stops new admissions/releases without killing work, deleting branches, losing results or preventing recovery. Existing batch dependencies still settle; an explicitly disabled batch feature holds an unreleased synthesis with a visible reason until re-enabled or cancelled.
12. Verification consumption and workspace retirement are separate transactions. finalizeTodoAttempt only persists order facts. The old bound attempt retains workspace/container identity through serialized resource cleanup; settleWorkspaceAttempt alone may then retire or transfer ownership by exact CAS. Unknown container ownership/removal quarantines the old root and blocks its next generation until reconciled. This avoids invalidating the cleanup identity or letting an old callback release new resources.

13. Project code uses only an explicitly configured local Unix Docker endpoint (unset by default), selected on every command with an owned empty Docker config. No ambient context, Docker credentials, model keys or host socket reach containers. Network-none/no-host-publication means internal port labels may repeat. One nullable generation/order/opId-bound container record replaces the unshipped global-port lease table; settlement waits for observed owned-container removal. No second resource scheduler exists.
14. Host Git never interprets the private clone configuration or hooks: controlled private Git and bundle export run inside the isolated executor; the host validates bundle content through an engine-owned bare quarantine and CAS-imports only the owned canonical branch. Required project hooks run confined, trusted engine security gates remain mandatory, and no bypass flag or suppressed hook counts as passing evidence.

15. Containment applies to every Git/policy dependency, not only command execution. Existing VerifyGit/policyAtHead return Awaitable values, with awaited producer/cleanup consumers and unchanged synchronous canonical defaults. Private baseline/commit-finish/stop-point reads use refreshed structured container facts; host Git never lazily opens private repositories.
16. Sealed edits explicitly preserve write-time security scanning because native PostToolUse hooks are absent. Scan content-hash-bound neutral snapshots through the trusted existing kit with accepted baseline/rules; preserve new high/critical blocking, fingerprints, redaction and warning/incomplete outage policy. Required private chained hooks and trusted pre-commit gates still apply. Helper handles settle before parent cleanup, and no operation lock is held across model/helper waits.

15. Give every fresh sealed SDK launch a neutral engine-owned cwd, with an explicit Git discovery ceiling and no inherited repository/config-routing overrides. Private instructions use confined/precomputed observer facts with the existing comparison/approval/event semantics. Never depend on native tools being absent to prevent all startup discovery; never remove the platform's outer Git markers or disable instruction checks.

16. Docker always uses the actual engine UID/GID unless an explicit validated mapping is configured. Rootless mappings require ownership proof; image USER, namespace/cap relaxation or accepting foreign-owned files is not a fallback.
17. Scoped opaque leases on the existing workspace lock protect final confined inspection through deletion/settlement. Terminal sealing drains operations and prevents late use. Durable exclusive control-file publication syncs file and directory before dependent destructive/SQLite effects; no new queue, state table or implicit reentrancy is introduced.

## Rejected alternatives

- **Accept an outer Git marker because it is currently empty:** transient metadata is not a durable discovery boundary. Validate the owned neutral subtree and use the supported explicit Git ceiling without changing outer state.

- **Start N sessions in the same checkout:** branch, index, file and service races invalidate evidence.
- **Treat main slots as code side lanes:** silently skips main-plan/context/commit-finish rules and creates unwanted merge work.
- **Create another queue or external queue service:** duplicates durable todo/retry/acceptance ownership; no independent distributed consumer exists here.
- **Track slots or batch completion only in memory/events:** restart and duplicate callbacks can lose ownership or synthesize twice; events remain the audit trail, not the transactional dependency state.
- **Infer completion from a result paragraph:** violates W1 and misreads failures/continuations.
- **Automatically merge children into synthesis:** conflicts with fresh merge approval and allows unverified combinations.
- **Give every worker the Docker socket and rely on a unique name:** the socket still controls other workers' containers. Names are not authority isolation.
- **Extend a Bash blacklist to claim script isolation:** arbitrary interpreters, Git hooks/filters and package scripts escape syntactic classification. Remove native worker shell and use isolated execution for every project-code operation; do not treat a frozen command as trusted code.
- **Linked worktree + SDK deny-parent/allow-child:** pinned Linux denyWrite parent wins, while omitting it exposes shared Git metadata; a future positive probe cannot fix those semantics.
- **SDK excludedCommands=[] as an override:** trusted settings merge exclusions separately; false unsandboxed-command escape does not erase them.
- **Run the whole credentialed SDK in the project-code container:** this puts model credentials and arbitrary project code in one security domain unless a new authenticated broker exists. No such supported broker/spawner is assumed or built here.
- **Independent clones with an unrestricted SDK shell:** clones solve shared Git metadata only; arbitrary shell still accesses host services/settings. Sealed tools plus container execution address both.
- **Compare only workspace state:** running→retry→running makes an old callback match again. Persist attempt generation plus operation id on workspace/container ownership.
- **Keep global host port leases under network-none containers:** no host port is published or consumed; bind probes/uniqueness create false holds. Keep PORT/NEO_PORTS only as repeatable internal labels and use one durable container-operation record per serialized workspace.
- **Use ambient Docker host/context/auth:** it can silently select a production or remote engine. Require an explicit validated local Unix socket and engine-owned empty CLI config with fixed scrubbed environment on every invocation.
- **Swap only VerifyDeps.run:** synchronous Git/policy/producer and commit-finish reads would still execute against untrusted private metadata on the host. Adapt and await the full dependency bundle.
- **Rely on installed Edit/Write hooks for custom facade edits:** those native tools/settings are absent; explicit neutral snapshot scanning is required for equivalent coverage.
- **Make all sealed helpers read-only and let standard/big leads implement inline:** violates ADR-0083/0108. A bounded sealed implementer preserves delegation without native Agent or commit authority.
- **Build the company layer as part of this queue change:** W8.3 changes the product model and has an explicit separate review gate.

## Consequences

The first release is dormant: one main slot, no batch tool, no new loops, no production changes. v28 is additive and previous migrations are immutable. Safe rollback disables admission and waits for active work and verification finalizers to settle; older binaries must not launch unfinished v28 work. Runtime activation needs later explicit configuration/reload actions, the sealed SDK tool surface, an explicit trusted local Unix Docker endpoint, a pre-provisioned digest-pinned executor image and positive supported-host container proof. No image build/pull/publication or dependency installation is part of activation. Host-resource-dependent work needs an exclusive main todo. Referenced ownership/batch/continuation rows are retained until a future explicit graph-aware retention policy; no silent pruning may break recovery or outcomes.

An older binary does not understand a queued synthesis's dependency hold. W5 may declare backward-compatible rollback only after unfinished v28 facts are drained/reconciled; otherwise this deployment is forward_only/needs_operator. Turning off the new switches alone does not make the database safe for an unaware binary. This is a rollout precondition, not a change to old binaries or permission to deploy.

### Governed public research transport

Use one engine-owned curl adapter through the existing bounded command runner, with Node `isIP`/`BlockList` classification and a numeric `--connect-to` target for every approved hop. Preserve original Host/SNI/certificate verification, configured proxy/NO_PROXY policy and CA trust; proxy refusal has no direct fallback. Curl is an explicit trusted runtime dependency, not a native worker tool. Each redirect repeats canonical WebFetch approval, destination policy and all-address validation. No cookies, caller headers, credentials or arbitrary command arguments cross the façade.

Rejected: unpinned hostname fetch (DNS rebinding), presumed Node custom Agent under Bun1.3.11 (pinned implementation has no socket seam), numeric-URL Bun fetch with incompatible original-host NO_PROXY policy, a hostname-resolving proxy, handwritten HTTP/IP parsing, another SDK client or a broker. The dedicated `2026-11-10-wcca-w8-workspace-fetch.md` plan records primary-source evidence and required transport acceptance; fake transport contracts do not prove actual network policy enforcement.

### Dispatch integration refinements

A strict workspace scanner accepts only the explicitly negotiated current report protocol with validated findings and completeness. New findings code must not stamp this protocol on an older scanner invocation. Legacy canonical report consumers retain compatibility. Rejected: treating an arbitrary nonempty kitIdentity or a plain successful exit as supported completeness evidence.

Sealed continuity uses an armed, attempt/session/logical-root-bound opaque handoff write handle. Ask the existing warm SessionRun for the note before closing it; persist and validate the note before clearing continuity. Rejected: resuming a sealed session, reconstructing an old context in an empty new session, arbitrary host note paths, and one shared note that parallel siblings can overwrite.

Preserve durable execution origin across retries and continuations. A previously canonical dirty attempt remains canonical when slots increase; retained private work remains private when slots decrease. Unknown origin holds. Rejected: silently cloning committed HEAD for a canonical retry and dropping its uncommitted work. The dedicated dispatch-integration plan records complete dependency injection and interlock acceptance.

### Complete regular-file operations and installed-library compatibility

Extend the existing descriptor-anchored file service for nested creation, exact-hash deletion and guarded regular-file rename through workspace_edit. Keep the replacement input compatible and reject unknown fields. Rename publishes an absent destination, scans it and only then deletes the unchanged source; partial failure preserves the source and reports the new destination. Rejected: claiming renameSync is atomic no-replace, native syscall machinery before required, recursive directory operations, a raw shell escape, or replacement-only tools that cannot implement ordinary module creation/removal.

Use a separate installed-library routing capability handshake before any engine-requested Docker invocation. Clear inherited capability state, validate/capture explicit local authority, install the wrapper and require the supported capability. Reject old mixed libraries. Rejected: assuming report protocol proves routing or adding a whole-kit artifact-manifest lifecycle for this narrow compatibility gap. Batch cancellation distinguishes cancelling a synthesis todo alone from explicit batch cancellation of synthesis plus queued children; running work is never stopped implicitly.

### Durable readers after SDK-attempt retirement

Use one durable workspace_consumer record for reverify and retired private-plan source reads. It owns its scratch/container lifetime and holds source identity until cleanup plus atomic verdict/continuation application. Parameterize the existing container lifecycle behind a typed store; preserve existing workspace wrappers. Append migration29 rather than rewriting committed28, protecting both committed source and any locally created28 database. Runtime remains27 until an explicitly authorized activation.

Rejected: reopening one-shot order finalization, changing released work back to running, in-memory-only holds, fabricated workspace/todo rows, a duplicate container algorithm, host project-code execution or a second queue. Private source and canonical queue identities stay separate; canonical HEAD is never substituted for the requested owned revision. The owned-consumers spec records exact transactions, recovery and tests.

## Completed canonical-source boundary and consumer effects

Before host Git opens a canonical source, prove the project/gitdir/common-dir are outside the full engine-owned private storage. A bounded metadata traversal rejects aliases, hardlinks, special files and alternate object routing. Git itself parses descriptor-proved repository configuration from a neutral cwd with includes disabled; any include routing is unsupported and refuses before canonical Git. Retain the external linked-worktree gitfile in the proof and revalidate it after parsing. Engine-internal host Git is limited to exact registered neutral directories. Rejected: eventual refusal after a private read, resolving and following private aliases, a broad owned-root exemption, and another config/ref parser. The ordinary linked-worktree happy path remains supported. Source proof: eeeee8a.

Consumer reverify effects use one synchronous SQLite transaction over the existing todo/attention/order policy, followed by release last. Compare exact source/token and expected current snapshots, bind a persisted current-reservation verification at B, recompute its verdict, and refuse any already released token. No pending-verdict subsystem or reopened original finalization is needed. Canonical and consumer effects share the same durable mapper; model summaries/notifications execute only after commit. Acquisition and same-live-lease cleanup receipt orchestration remain required caller work. Source proof:8eaefd8.

Consumer verification recording must defer todo acceptance passes until that same completion transaction. Reconstruct eligible auto-check IDs from the existing persisted engine acceptance evidence and current immutable acceptance definition; unavailable verification contributes no new passes. Observe leaves the todo unchanged. Rejected: recording passes before cleanup, weakening the expected-passes CAS, trusting transient/caller-supplied IDs, and adding a separate pending-pass store. The 2026-11-11 consumer orchestration plan records the real-hub reproduction and integration tests.

Canonical-folder proofs share one source-owned private-root boundary, bootstrapped from complete durable layout facts and extended by explicit resource-root registration before attachment becomes executable. A proved empty boundary permits legacy operation; unknown layout or unavailable required metadata proof refuses. Rejected: inventing a default storage root, capped row scans, checking only the selected checkout rather than private siblings, host-private Git, or late attachment silently redefining an active canonical worker's path. Existing descriptor/config preflight remains the metadata authority.

## Count a resumed worker once · 21 December 2026

The registry keeps the original session id when a new order resumes a
project. The ledger records the new order id. The queue must bind these
two identities before another admission can inspect host capacity. Without
the binding, a single resumed worker could exhaust a two-slot host.

Dispatch passes the registry id to the queue after recording the running
todo and before starting the SDK. Use the existing claim's adoption check
for the exact session, order and workspace generation. A failed binding
continues through launch failure, retry and finalization. Keep counting
unrelated sessions, pending finalizations and consumers independently.
The host and project limits are unchanged.
