# WCCA W8.1–W8.2: parallel main work and batch dispatch

**Status:** concrete design for the operator-authorized local completion build, 2026-11-10. No activation, publication, restart or CI launch is authorized by this document.
**Decision:** ADR-0109. **Build plan:** `../plans/2026-11-10-wcca-w8.md`.
**Sources:** world-class plan W8.1/W8.2; earlier research-improvements P6; ADR-0008, 0057, 0072, 0081, 0085, 0093, 0097, 0103. W8.3 is in `2026-11-10-wcca-w8-company-proposal.md`.

## 1. Outcome and exclusions

Neo can run independent main todos for an opted-in project in separate worktrees, through the existing queue and governor. A company session can atomically submit a bounded batch of self-contained briefs and one synthesis brief. The engine waits for every child's final outcome, then queues synthesis once with the evidence needed to report accurately.

Defaults preserve today's execution: one main slot per project; batch tool absent. This does not merge branches, start production services, launch CI, choose a deployment strategy, alter customer sessions, add a company board or make work live. A synthesized answer cannot turn a failed child into a successful one.

## 2. Terms and invariants

- **Main slot:** capacity for one main todo's active execution in a project. A slot is not a second queue or a numbered permanent worker.
- **Main worktree:** the branch and checkout owned by one logical main todo, retained across retries and continuations.
- **Logical child:** one batch member from initial todo through its continuations and retries. Its current todo determines whether it has ended.
- **Dispatch batch:** related child todos and one synthesis todo admitted together.
- **Synthesis todo:** ordinary governed main work released after every logical child has a final outcome. It never receives automatic merge authority.

Canonical project folder identifies policy, queue, config, registry grouping and history. Execution folder identifies files, Git HEAD, frozen evidence, dirty state and stop point. Never substitute one for the other implicitly. Add these resolved terms to CONTEXT during implementation; do not put schema or config details in the glossary.

## 3. Existing seams and owned files

`todo-queue.ts` remains the only release loop. Extract only a pure placement decision to `main-slots.ts`; put worktree ownership/resource lifetime in `main-workspace.ts`, using `lane-worktree.ts` unchanged where possible. `dispatch.ts` consumes a prepared engine-owned workspace; it does not allocate slots. `dispatch-batch.ts` validates/adopts batches and reconciles their dependencies through ledger transactions; it never starts SDK work itself. `dispatch-many-tool.ts` exposes that interface only on the existing trusted company tool surface.

`ledger.ts` / `ledger-migrations.ts` persist these facts. `parallel-cfg.ts` parses knobs without reading runtime secrets. `registry.ts` and `types.ts` gain a distinct main-workspace marker, not another `SessionLane.kind`. `main-workspace-sandbox.ts` builds the mandatory supported SDK sandbox profile; `main-check-executor.ts` adapts the existing `VerifyDeps.run` seam to isolated engine-owned checks. Existing commands/console show the extra facts on todos. Existing locale catalogues supply new visible text.

## 4. Configuration

All readers are pure; absent values preserve defaults; invalid values produce one field-specific warning and preserve that field's default. Unknown project names do not create projects. Resolve project keys through the existing project resolver; reject aliases resolving to the same folder with conflicting values.

| Key | Default | Contract |
|---|---|---|
| `parallelSlots` | `{}` | Project-name map to integers ≥1, bounded by `parallel.maxSlotsPerProject`; missing project = 1 |
| `parallel.maxSlotsPerProject` | `8` | Integer ≥1; operational guard, never increases configured slots |
| `parallel.portRange` | `[40000,49999]` | Two integers in 1024…65535, ordered; host-local allocation pool |
| `parallel.portsPerSlot` | `4` | Integer ≥1; range must fit at least one block, otherwise parallel launch refuses |
| `parallel.checkImages` | `{}` | Project→digest-pinned, already-local Docker image for frozen checks; absent means parallel verification unavailable, never host fallback |
| `parallel.checkResources` | `{memoryMb:1024,cpus:1,pids:256,tmpMb:256}` | Positive validated bounds for isolated checks; no unlimited/privileged variant |
| `dispatchMany.enabled` | `false` | Tool/admission disabled; existing batches retain state |
| `dispatchMany.maxChildren` | `8` | Integer ≥1; includes all child projects, excludes synthesis |
| `dispatchMany.requestKeyMaxChars` | `128` | Integer ≥1; nonempty idempotency keys are capped before admission |
| `dispatchMany.maxBriefChars` | `16000` | Integer ≥1 per brief; validates before ledger writes |
| `dispatchMany.maxEvidenceChars` | `24000` | Integer ≥1 for the synthesis evidence attachment; truncation explicitly marked |

Reuse `lanes.worktreeRoot` and `lanes.maxDispatchesHost`; do not invent another root or host concurrency limit. Host count includes every actual active/reserved dispatch (main, side, customer and PR), de-duplicated by order/reservation. No new wall-clock deadline, cost limit, scheduler or default-on feature.

## 5. Placement interface and rules

`decideMainPlacement(f: MainPlacementFacts, cfg: ParallelCfg): MainPlacement` is pure.

`MainPlacement` is `{kind:"wait", reason:string}` | `{kind:"canonical"}` | `{kind:"worktree"}`. Facts include canonical folder/project, desired slots, active main reservations, all host reservations/runs, active canonical session, queued head's explicit exclusive requirement, existing exclusive run, provider, Git availability, queue pause, drain/cooldown/reserve/commit-finish/handoff holds, and unsupported state. Counts are supplied by the queue/ledger, not discovered by this function.

1. Existing pause, conflict, lifecycle, handoff and budget rules apply first and on every launch. Interactive work retains its originating-trigger classification; batch work never creates a budget bypass.
2. One configured slot follows the existing canonical path exactly, except an already-owned retry/continuation retains its worktree until completion. It waits until no other main execution is active. Turning the setting down never relocates dirty work into the canonical checkout.
3. Above one, an ordinary main todo starts in a worktree only if project and host capacity are available, the provider supports the governor, mandatory sandbox/check-executor prerequisites are satisfied, the folder is Git-backed and no canonical/exclusive session is active. Unsupported provider, missing containment or non-Git gives a visible hold, never an unsafe fallback.
4. Explicit `execution:"exclusive"`, a change-set leg, or a main PR round creates a FIFO barrier. Drain existing main worktrees; then run that head in the canonical checkout. Do not skip it to launch later work. It occupies the project exclusively until settled; existing branch/leg checks remain.
5. A newly opened canonical operator session is refused with the active todo/session names while a main-worktree reservation is active. The operator can address a named session or wait; no implicit stop or handoff. Existing idle canonical sessions must close through the existing safe transition before the pool starts.
6. Re-check facts under the folder's existing launch lock, reserve durably, then perform asynchronous preparation. On the next iteration count reservations too. Starting N slots is repeated admission under this same lock, not `Promise.all` around the old single-slot guard.
7. Pool launch failure preserves queued work and records a bounded reason. A persistent ownership mismatch requires attention; it never deletes an unknown directory or starts a replacement beside a possibly live process.
8. A dependency-held synthesis is excluded from runnable queue selection until its batch is released. This exception applies only to that engine-owned dependency hold, not an ordinary exclusive head. Otherwise a same-project child continuation queued after synthesis could deadlock its own batch. Position displays identify this dependency wait explicitly.

## 6. Durable ownership and v28

Append migration 28; do not alter versions 1–27. Use the existing migration transaction/backup protocol. Add `project_todos.execution` (`auto` by default, `exclusive` allowed); existing rows remain canonical at default config. Keep status values unchanged.

Add `todo_workspaces` with `root_todo_id` primary key, `current_todo_id` unique, nullable `next_todo_id`, canonical `folder`, `path`, unique `branch`, `base_branch`, `base_sha`, `generation` (monotonically increasing integer), `state` (`reserved|running|finalizing|retained|released|quarantined`), `order_id`, `ports_json`, `namespace`, `created_at`, `updated_at`. A root survives continuation; current todo and generation identify its attempt. Store canonical paths, never arbitrary tool-supplied paths. Add unique port ownership rows `todo_workspace_ports(port PRIMARY KEY, root_todo_id FK, generation)`. Release port rows after the worker and verification consumers finish and probes permit release; retain worktree facts independently. A retained dirty tree consumes disk, not an active execution slot; a finalizing attempt still holds its root and resources.

Add `dispatch_batches` with id, submitting `parent_order_id`, `request_key`, normalized `request_hash`, cause/work class, `synthesis_todo_id UNIQUE`, state (`waiting|released|settled|cancelled`), `created_at`, `released_at`, `outcomes_json`; UNIQUE(parent_order_id,request_key). Add `dispatch_batch_members(batch_id, ordinal, root_todo_id UNIQUE, current_todo_id UNIQUE)` with UNIQUE(batch_id,ordinal). Foreign keys refer to existing todos; deleting a todo is not introduced. Queued synthesis is held by batch membership, not by overloading a decision id or inventing a second queue status.

Expose narrow ledger methods:

```
reserveMainWorkspace(input: WorkspaceReservation): MainWorkspace | {refused:string}
setMainWorkspace(attempt: WorkspaceAttempt, expected: WorkspaceState, patch: WorkspacePatch): boolean
mainWorkspaceForTodo(todoId: number): MainWorkspace | undefined
listMainWorkspaces(filter: WorkspaceFilter): MainWorkspace[]
admitDispatchBatch(input: BatchAdmission, at: number): BatchAdmissionResult
continueTodo(oldTodoId: number, next: NewTodo, at: number, attempt?: WorkspaceAttempt): TodoRow
requireTodoFinalization(attempt: TodoAttempt, at: number): boolean
finalizeTodoAttempt(attempt: TodoAttempt, result: FinalizationResult, at: number): boolean
releaseDispatchBatch(id: number, outcomes: ChildOutcome[], brief: string, at: number): boolean
dispatchBatchForTodo(todoId: number): DispatchBatch | undefined
listWaitingDispatchBatches(): DispatchBatch[]
```

`admitDispatchBatch` creates all todos and relations in one transaction; failure creates none. `continueTodo` creates the next todo and updates batch membership plus `next_todo_id` in the same transaction; no interval can expose the old child as terminal. The workspace's current attempt stays owned by the old todo until its verification finalizer transfers current_todo_id to next_todo_id, clears next_todo_id and retains the checkout. This avoids invalidating the old finalizer while also preventing the continuation from starting too early. Enforce at most one continuation per old todo (unique non-null continuation_of); duplicate identical continuation requests return the existing child, contradictory ones refuse. A workspace continuation requires the exact attempt; stale/missing identity refuses before creating anything. `releaseDispatchBatch` rechecks member terminality, current ids and outstanding verification consumers transactionally, writes the immutable outcome snapshot and synthesis brief, and transitions waiting→released by compare-and-set. Return existing ids for an identical admission key/hash; refuse changed input. No nested batch membership or cycle is admitted.

Every reservation/retry increments the durable generation before launch; reserving an already active/finalizing owner refuses rather than incrementing it. All state updates, port claims/releases, end callbacks, observe finalizers, retry/continuation transfers and recovery compare rootTodoId + currentTodoId + generation (and orderId after binding), not state alone. Port cleanup probes first, then deletes only matching-generation rows in a transaction. A running→retry→running cycle cannot accept the first attempt's delayed callback. No public root-only release method is allowed.

**Every batch attempt has verification lifetime, including canonical execution.** Extend the existing `orders` record in v28 with nullable `finalization_todo_id` FK, `finalization_required` default 0, nullable `finalization_result` (`complete|unavailable|not_required`) and `finalized_at`. These are verification-consumer facts, not another todo status or queue. `requireTodoFinalization` registers pending consumption for every batch child/synthesis attempt and every main-workspace attempt after its order exists and before SDK launch/onLaunched can complete. Existing order upserts must preserve these facts. An order id is a unique attempt identity even when a canonical todo retries; workspace attempts additionally carry their generation. No workspace row is invented for serial/exclusive work.

`finalizeTodoAttempt` compares order id + todo id, pending registration and, when present, exact workspace generation; it persists result/time only after verification outcome/evidence is durable. Repeated identical completion is a no-op. A stale callback may never mark the current retry's order finalized, transfer membership or release resources. `releaseDispatchBatch` checks every current logical member's actual order finalization facts and every still-pending ancestor consumer in its continuation chain inside its transaction. A member with a terminal todo but pending/missing required finalization is held. Missing registration on an attempted v28 member is unavailable/held, never an implied pass. A never-launched cancelled child has no verification consumer and can contribute cancelled; a refused launch must explicitly finalize not_required or unavailable before becoming eligible.

Recovery reconciles pending order finalization before batch release, regardless of slots/feature switches. It preserves available evidence and either safely resumes pinned observation or durably records unavailable with the interruption reason; it never infers a successful verification from terminal todo status. A newer retry order is independent of the older pending order, and stale callbacks cannot settle it. Retention protects orders carrying pending finalization and their todo/continuation references; normal referenced evidence retention continues after finalization.

The shared TypeScript records use these exact fields (timestamps are epoch milliseconds):

```typescript
type WorkspaceState = "reserved" | "running" | "finalizing" | "retained" | "released" | "quarantined";
interface WorkspaceAttempt { rootTodoId: number; currentTodoId: number; generation: number }
interface TodoAttempt { todoId: number; orderId: string; workspace?: WorkspaceAttempt }
type FinalizationResult = "complete" | "unavailable" | "not_required";
interface MainWorkspace {
  rootTodoId: number; currentTodoId: number; projectFolder: string;
  path: string; branch: string; baseBranch: string; baseSha: string;
  state: WorkspaceState; generation: number; nextTodoId?: number; orderId?: string; ports: number[]; namespace: string;
  createdAt: number; updatedAt: number;
}
interface MainWorkspaceExecution {
  rootTodoId: number; currentTodoId: number; generation: number; projectFolder: string;
  path: string; branch: string; baseSha: string; env: Record<string, string>;
}
interface BatchCaller {
  parentOrderId: string; source: "neo"; company: true;
  workClass: WorkClass; cause?: Cause;
}
interface ChildOutcome {
  ordinal: number; rootTodoId: number; currentTodoId: number;
  todoIds: number[]; status: "done" | "failed" | "cancelled";
  orderId?: string; branch?: string; headSha?: string;
  verdict?: string; reason?: string; summary: string;
  evidenceRefs: string[]; retainedWorkspace: boolean;
}
```

`WorkspaceReservation` is the identity/base/ports/namespace subset of `MainWorkspace`, plus `at`, project capacity and host capacity facts validated inside the reservation transaction. Only reservation/continuation transaction methods can advance generation/current ownership; `WorkspacePatch` allows state, orderId, ports and updatedAt, never identity/base/generation. `WorkspaceFilter` supports canonical project folder and states. `BatchAdmission` holds caller, request key/hash, already normalized child `NewTodo[]` and synthesis `NewTodo`. `DispatchBatch` carries id, caller, request key/hash, synthesisTodoId, state, createdAt, releasedAt and optional immutable ChildOutcome[]. Derive child ancestry from the durable continuation links established by `continueTodo`; add `project_todos.continuation_of` nullable FK in v28 so the outcome's todoIds never depend on an event scan.

**Existing ledger behavior must be fenced.** `closeSupersededTodos` currently closes earlier failed todos sharing a thread/folder. For any batch/workspace member on either side, close only an ancestor in the same logical root; never a sibling or unrelated todo. Unrelated legacy todos retain the old rule. `pruneTodos` must exclude every todo referenced by workspace ownership, batch membership/synthesis or continuation ancestry, including done/cancelled ancestors. Do not rely on foreign-key errors to abort a normal status update. With no separate retention feature in W8, retain these referenced rows; storage growth is explicit and future GC must delete whole settled unreferenced graphs transactionally. Test beyond the existing 1,000-completed-row pruning threshold.

## 7. Workspace and resource lifetime

`prepareMainWorkspace(todo, deps): Promise<MainWorkspace | {wait:string}>` owns reservation, path validation, port allocation and Git preparation. `settleMainWorkspace(attempt: WorkspaceAttempt, outcome, deps)` retains or cleans the checkout only after that attempt's verification finalizer. `recoverMainWorkspaces(deps)` reconciles persisted ownership and Git without launching work.

Create branch `neo/todo-<rootTodoId>` through `createLaneWorktree`, using a scrubbed fixed-argv runner derived from `gitIsolated`; reuse its canonical safe root/path generation. For engine-owned Git preparation/checks, disable hooks and fsmonitor explicitly and suppress configured clean/smudge/process filters via validated per-invocation config overrides (required=false); diff/show commands disable external diff/textconv. Read filter names through a bounded config query without executing their contents; unsafe/unreadable configuration refuses preparation. Test malicious hook/filter fixtures cause zero execution. Frozen setup inside the isolated executor restores any project-required generated assets; never run checkout filters on the host. Explicitly validate that an existing path is a registered worktree of the same repository and exact branch; branch name alone is insufficient. Record base SHA before launch and retain it through retries. Never overwrite dirty files, reset a branch or force-remove a worktree. A foreign branch/path or uncertain ownership becomes quarantined attention.

Reserve a host-unique contiguous block from the configured range transactionally, then bind-probe every port on loopback. A collision tries the next free block, with a finite scan of the configured range; exhaustion holds the todo. No process is killed. Inject `PORT` (first), `NEO_PORTS` (JSON array), `NEO_TODO_ID`, `NEO_WORKSPACE_ID` and `COMPOSE_PROJECT_NAME=neo-todo-<rootTodoId>` through the existing scrubbed worker-env seam. Engine values override user-supplied names for this run. These names convey identity; they do not grant Docker access.

A port probe cannot reserve a socket for arbitrary project executables. Document that limitation; bind failure is reported normally, never hidden by stealing a process. Child background processes count toward settlement under the existing settled-run contract. If a port remains bound after settlement, quarantine its lease and raise one attention item; future runs skip it until a successful probe releases it. No automatic host cleanup. Host service/container lifecycle remains forbidden in parallel work; a task requiring it requests an exclusive todo through existing governed flows.

Retries reuse the branch and dirty checkout. Context/decision continuations transfer current ownership atomically, retain base and logical-child identity, and use a fresh session governed by existing continuation rules. At worker end enter workspace `finalizing` when applicable and capture revision/evidence/dirty facts; canonical batch attempts already have their pending order finalization record. `onEnd` records the todo outcome and returns promptly; it must neither remove the checkout/evidence inbox nor await observe verification. Dispatch releases the existing observe latch only after `onEnd` returns, awaits observe outside that callback, then invokes `onFinalized(attempt: TodoAttempt, result: FinalizationResult)` in `finally` for both canonical and workspace attempts. The hook first persists the matching order's finalization, then performs matching workspace cleanup/transfer when present, then reconciles batch release. Only this hook releases workspace root/ports and calls `endLaneWorktree(...,{keepBranch:true})`. Enforce/off use the same finalizer after their last consumer. Deferred scratch cleanup includes `.neo/evidence/<order>` for canonical batch runs too; missing/failed observation is recorded unavailable before cleanup. Continuations may be queued by onEnd but cannot launch until prior consumers finish. Repeated finalizers use order identity and optional generation CAS. A crash retains artifacts and reconciles the pending order before release; it never guesses success. Clean workspace trees may then be removed; dirty trees and branches stay. No automatic merge todo is created.

At boot, invoke existing queue recovery plus ownership reconciliation before any pump. A previous running order is interrupted with its stop point using existing retry policy; never resume an SDK handle on inference. Check persisted branch/path against Git. Reservations with no worker can be retried safely; uncertain ownership stays quarantined. Repeated recovery is idempotent. Do not sweep this root with a side-only sweeper that might delete W8 work; extend existing sweep ownership filtering.

## 8. Dispatch, governor and registry integration

Add engine-only `DispatchOpts.mainWorkspace?: MainWorkspaceExecution` and corresponding `SessionInfo.mainWorkspace` marker carrying root/current todo, canonical folder, branch and path. It is mutually exclusive with customer, replay and side-lane options; reject combinations before spawning. Tool JSON cannot supply it.

Build policy/profile/project lookup and notifications from the canonical project; run shell/files, commit-finish, size guard, dirty checks, stop points and verification against the execution folder. Fresh session identity is `<project>-todo-<rootTodoId>`; `findByFolder` remains the canonical interactive-session lookup and excludes workspace sessions. Named-session lookup and kill work normally. A workspace session cannot become a chat's accidental canonical default. Resuming one logical todo must not resume another's SDK conversation.

Keep main-plan approval (including big orders), stop hook, report/cause tools, enforced evidence, protected-file policy, no-progress handling, provenance and budget accounting. Freeze/check evidence at the workspace SHA; history and PR ownership still group under canonical project identity. Hook/canUseTool must share the same workspace fence.

Extract reusable worktree restrictions where appropriate, but **do not inherit the side-lane shell allow behavior**: `lanes.ts` permits plain `docker run`, and the normal governor permits unmatched Bash. Main workspaces deny every Docker/Podman/socket-host-control command, including plain run, exec and socket HTTP clients, plus branch switching and shared resources. Shell syntax classified as unknown never falls through to allow. Do not claim a Bash parser can inspect `python -c`, a script file or a package alias. Opaque commands may execute only inside the mandatory sandbox below; without its verified capability the parallel run does not start. Normal publication, protected-file and source checks still apply; SDK helper agents inherit the same profile. Never attach a side-lane marker as a shortcut.

**Mandatory parallel containment.** Reuse the supported SDK `RunDeps.sandbox` seam and `sandboxMissing` capability detection, not a new user or a global W0 sandbox change. The dedicated opt-in main-workspace profile sets `enabled:true`, `failIfUnavailable:true`, `allowUnsandboxedCommands:false`, `autoAllowBashIfSandboxed:false`, no excluded commands/ignored violations/weaker isolation, exact workspace + branch-scoped Git + owned scratch write paths, denied canonical/sibling/engine-secret paths, no Unix socket grants, and no Docker socket. Retain the existing own-work public-network policy and its effective private/admin restrictions; this filesystem overlay must not accidentally classify an own-work session as customer/restricted. Preserve explicit stricter supplied network policy. The new profile confines local files/process access; it does not make arbitrary public HTTP calls read-only. Existing publication approvals/governor stay in force for recognized tool actions, and that tool-level limitation for opaque network code must remain stated. Projects needing host services use an exclusive todo. The SDK model transport is separate from project-shell filesystem containment.

`docs/sdk-notes.md:336` documents negative fail-closed support when bubblewrap/socat are absent; positive isolation has not been demonstrated there. Therefore a supported-host positive confinement test remains a rollout prerequisite, not evidence supplied by this design. No dependency installation, native probe, worker-uid change or sandbox bypass is authorized here. Missing/unproven capability is a visible hold; defaults remain serial.

**Frozen checks are not a host-shell escape.** Add a `main-check-executor.ts` adapter at existing `VerifyDeps.run`, selected only for workspace-owned verification, including observe/reverify, setup, held-out, reproduction, migration/contract and producer commands. Frozen policy selects allowed commands but does not make their script contents safe. Execute them via engine-owned Docker `run` with an already-local configured digest-pinned image, `--pull=never`, `--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, no host PID/IPC, no socket/device mounts, read-only container root and bounded tmpfs/memory/CPU/PIDs. Use the engine's numeric UID/GID for owned scratch compatibility, without any new host user or privilege; container UID 0 is not permission for privileges/capabilities/host mounts. Mount only the verifier's owned detached worktree/scratch writable and necessary evidence/exact resolved Git metadata read-only, never canonical checkout, broad Git metadata parent, secrets, devices or sockets. Realpath/ownership-check every mount and reject symlink escapes. Override image entrypoint with validated argv; do not interpolate shell text. Require a fully qualified image reference ending `@sha256:<64 lowercase hex>`; inspect the already-local image identity before use and bind evidence to that digest. Use runCommand's timeout/output/env/abort semantics and engine-owned container identity for cleanup. Missing image/Docker, ownership mismatch, unsupported command environment or isolation failure returns unavailable; never fall back to `runCommand` on the host. No image is built, pulled or published automatically. Host Git operations that create/read verification trees remain engine-owned fixed argv; project hooks/filters must be disabled or executed in the same isolated executor, never ambient host Git configuration.

This supplies meaningful project tests with pre-provisioned dependencies and isolated loopback services; it intentionally does not support scripts requiring host Docker/services. The SDK sandbox and isolated check executor are distinct adapters with separate capability proofs. Tool-level governor checks remain defense in depth, not an OS-isolation claim.

**Reverification:** update `verify-hub.reverify` as well as dispatch. Resolve the todo's durable workspace lineage and owned branch, never `todo.folder` HEAD. For a retained worktree verify its exact registered ownership and current branch head; for a removed checkout resolve the retained owned branch in the canonical repository, create an owned detached verification tree at that SHA, and use canonical folder only as policy/registry key. Refuse absent/mismatched ownership or missing branch instead of canonical fallback. Record the chosen SHA, original base, policy and isolated executor identity. The current owned revision, not an unrelated canonical HEAD, is the reverify subject.

W3 links run commits to the canonical project and the actual workspace branch. A PR lane for a branch still owned by active or retained work is held, not checked out a second time; an explicit later operator-owned resolution can release ownership. W6 legs always stay exclusive and retain existing live-version, policy, branch and compatibility requirements.

## 9. Batch interface and completion

`submitDispatchBatch(input: BatchInput, caller: BatchCaller, deps): Promise<BatchResult>` performs pure validation/resolution, then transactional admission, then asks the existing queue to pump. The caller is the trusted company path, with source, work class, parent order and cause derived from the current session. No arbitrary caller claims are accepted.

```
BatchInput = {
  key: string; // nonempty, capped by requestKeyMaxChars; scoped to submitting order
  children: Array<{project:string; task:string; size?:OrderSize;
    workKind?:WorkKind; acceptance?:AcceptanceItem[]; execution?:"auto"|"exclusive"}>;
  synthesis: {project:string; task:string; size?:OrderSize;
    workKind?:WorkKind; acceptance?:AcceptanceItem[]}
}
BatchResult = {ok:true; id:number; children:number[]; synthesis:number; reused:boolean}
  | {ok:false; reason:string}
```

No lane/customer/PR/change-set/parent-id fields are accepted. Validate all projects, briefs, sizes, acceptance and count caps before any write; use the existing dispatch submission normalizers rather than duplicate their rules. Synthesis defaults `workKind:"investigate"`, size `standard`, and is exclusive; an explicit stronger kind keeps its normal verification obligations. All children inherit work class and trusted lineage; each remains self-contained. Different children may target the same project; project slots decide concurrency. A batch can work sequentially when slots are one.

Add `dispatch_many` alongside `dispatch` only when `dispatchMany.enabled` and the same trusted company dispatch capability are true. It is absent from customer/tainted, project-worker, replay, judge and disallowed-tool profiles, including Codex tool descriptions. Internal admission rechecks origin so hiding the tool is not the firewall.

Final logical-child states are `done`, `failed`, `cancelled`, with no continuation or verification consumer pending. `queued`, `running`, `retry`, `waiting`, `awaiting-acceptance` are not final. This applies equally to slots=1, exclusive canonical children and workspace children. Engine finish, continuation and generalized finalization hooks reconcile after their transactional work; the daemon pump reconciles pending order consumers before batch release after a crash. A failed child does not suppress synthesis. A cancelled child is reported as cancelled. Never treat `done` from a handed-off ancestor or a canonical child awaiting observe as the member's final outcome.

Snapshot each child's id chain, final status, order id, branch/head, verdict/reason, bounded summary, evidence references and dirty/retained warning. Stable order is submission ordinal. Cap the total attachment; list omitted evidence refs/count and where to inspect them. Redact with existing output policy; no transcript, secret, raw production log or unsupported readiness claim enters the synthesis brief. Synthesis reports each child's actual outcome and does not mutate it.

Cancelling a queued synthesis cancels the batch's automatic synthesis release; it does not kill children. Queued children can be cancelled individually through existing todo commands. Running work retains existing `/kill <session>` semantics. Add batch status/cancel operations to the company tool (`action:"status"|"cancel"` with id) or a dedicated existing command extension; cancel means cancel synthesis and queued children, report running child ids without stopping them. Do not create a hidden mass-kill action.

After release, child outcome snapshots are immutable. An operator's later retry is new follow-up work for reporting purposes: it cannot cause a second synthesis or rewrite the completed report. The operator may create a new batch/key. Once synthesis ends terminal, batch becomes settled; retries of the same synthesis todo use existing retry semantics and never create another synthesis todo.

## 10. Operator surfaces and rollout

Extend existing `/todo` text and console todo cards with workspace branch, session name, slot usage/wait reason, batch id/member role, and synthesis dependency counts. Show “code on branch; not merged/live” where applicable. Use `src/engine/card-text.ts` for engine English text and the existing AR/EN catalogues for visible text, with existing RTL conventions; do not add a second board or literal UI strings. Metrics: active/reserved main workspaces, retained/quarantined trees, waiting/released batches, terminal children by result; reuse metrics snapshot and evidence counters.

Local build ends with all switches at defaults, migration tests and fixture integration green, typecheck, appropriate suite proof and reviewed source. No daemon restart or config mutation is performed. Later operator rollout: back up ledger; deploy/reload under fresh approval; verify v28 and default inactivity; opt one disposable Git project into two slots with approved checks and test-only work; observe identities/evidence; enable one bounded batch separately. No production project is a rollout fixture. Disable batch admission/slots to drain; do not downgrade a database with active v28 ownership to a binary unaware of it. An older binary ignores batch dependency holds and could execute a queued synthesis early: config-off alone is not a safe rollback. W5 migration compatibility must not declare backward-compatible rollback while unfinished v28 ownership/batches/finalizers exist; require verified drain/reconciliation, otherwise declare forward_only and enter needs_operator rather than automatically rolling back. Retain branches/backups and reconcile every active row; do not patch or assume behavior of an older binary.

## 11. Acceptance criteria

- A1 Default config exactly preserves single-main behavior and omits the batch tool; invalid config cannot turn either feature on.
- A2 FIFO and project/host caps include reservations under concurrent submit/pump/end callbacks; no duplicate launch.
- A3 Exclusive head, active canonical session, PR round, change-set leg, pause, drain, cooldown, reserve and commit-finish each hold the correct work without starvation or bypass.
- A4 Default one-slot Codex stays supported; unsupported parallel provider/non-Git refuses clearly without canonical fallback.
- B1 v27→v28 is additive/idempotent through the migration framework; old rows retain behavior; injected admission failure leaves no partial batch.
- B2 Exact request replay returns identical ids; changed payload with same scoped key refuses; two concurrent admissions create one batch.
- B3 Ownership reservation/transfer/release compare-and-set includes durable generation; old callback after same-todo running→retry→running cannot release/change the new run or ports.
- B4 Failed child A and child B share thread/project; B continues and succeeds: A remains failed and synthesis reports its failure. Supersession is logical-root fenced.
- B5 Crossing 1,000 done/cancelled rows never prunes unfinished batch members/synthesis, retained workspace owners or continuation ancestors; ordinary unreferenced retention still works.
- C1 Two real local Git worktrees have distinct branches/files/heads; dirty canonical checkout is not copied or modified; same-basename repos cannot cross ownership.
- C2 Retry/continuation reuses original branch/base; foreign checkout, symlink escape or missing/uncertain Git identity is quarantined without destructive cleanup.
- C3 Port blocks are disjoint, collision/exhaustion bounded; leaked/bound ports stay quarantined; scrubbed engine identity env cannot be overridden.
- C4 Clean final worktrees are removed without deleting branches; dirty ones stay; failed/cancelled results preserve stop points; repeated recovery is safe.
- D1 Main-worktree runs retain big-plan gating, commit finish, context continuation, report/cause tools, revision-bound verification and budget attribution.
- D2 Workspace sessions never reuse canonical/sibling conversations; canonical opens are held while active workspaces exist; named kill targets one session.
- D3 Governor hook/canUseTool and helper inheritance deny canonical/foreign writes, unauthorized Git/service/container actions and publication; customer/tainted inputs cannot select workspace mode.
- D4 W3 ownership uses actual branch and canonical project; an active/retained branch cannot also start a PR lane; W6 remains exclusive with unchanged leg gates.
- D5 Reverify retained and removed workspace checkouts uses owned branch SHA, never canonical HEAD; missing ownership/branch refuses.
- D6 Observe's latch is released after onEnd returns, so no deadlock; evidence inbox survives until verification and outcome persistence finish; cleanup/failure/crash paths finalize once per generation.
- D7 Direct Docker/socket commands refuse in hook and canUseTool; opaque scripts cannot run unsandboxed; missing sandbox/check-image capability holds; every engine producer uses isolated executor with no host fallback. Fixture argv/settings tests are separate from still-required supported-host confinement proof.
- E1 Zero/oversized children, invalid project/acceptance, empty/oversized brief and missing caller lineage refuse atomically.
- E2 Batch source/work class are inherited; customer/replay/project-worker paths cannot call admission; children never receive sibling contexts.
- E3 Failed/cancelled child still releases one synthesis after all others finish; retry/decision wait/acceptance/context continuation holds it.
- E4 Crash before/after completion reconciliation, duplicate callbacks and concurrent pumps release exactly once with an immutable snapshot.
- E4a With slots=1, a canonical child and an exclusive child each reach onEnd while observe is deferred: synthesis stays held until their own order finalizes. Crash/recovery records complete or unavailable explicitly; an old canonical finalizer after retry cannot settle the new order. No synthetic workspace is created.
- E5 Cancelling batch never kills running workers; disabled batch feature retains dependencies; re-enable can release once; late child retry never creates another synthesis.
- E6 Synthesis uses bounded redacted evidence with explicit truncation and correct failed/blocked/not-live language; no auto-merge/publication.
- F1 Todo/console/metrics facts agree with ledger; AR/EN complete and RTL renders ids/branches legibly.
- F2 Local Git fixture harness covers two concurrent children, one failure, a continuation, recovery and one synthesis without SDK, network, Docker or external publication.
- F3 Existing single-main, side/customer, PR, change-set, verification, source-firewall and publication tests pass; complete required checks or record executor limitation truthfully.

## 12. Build tasks

T1 config and placement; T2 v28 ledger transactions; T3 workspace/resources/recovery; T4 dispatch/registry/governor integration; T5 queue and continuation integration; T6 batch lifecycle/tool; T7 surfaces and metrics; T8 local fixture harness, security/final review and docs. The implementation plan splits these into independently testable commits and supplies ownership.
