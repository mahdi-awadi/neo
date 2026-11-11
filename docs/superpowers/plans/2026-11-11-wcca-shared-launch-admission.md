# W8 shared launch admission: Pipeline and Daemon

Status: design brief, local-only, 2026-11-11. No source implementation, restart, activation,
publication, workflow launch or remote change is authorized by this document.

Read CLAUDE.md, CONTEXT.md (Session, Settled, Todo, Customer session, Main slot, Workspace
consumer), ADR-0109 and the W8 queue-producer brief first. This is the next bounded integration
after the approved queue patch, not the full workspace resource producer.

## Evidence and scope

The reviewed patch is `/tmp/wcca-queue-workspace.patch`, SHA-256
`5bbaf0cad0adec855f1c12a2301eb44bcb4587aa7fbad89b57dbd8ad571a032e`;
its source snapshot is `/tmp/neo-wcca-queue`. Check the integrated files before implementation;
other workers are changing dispatch/runtime/governance/replay and queue/ledger concurrently.

Observed gaps:

- `pipeline.ts:425` awaits an API-exhaustion warning before resolving a new `/open`. The new-open
  path then awaits context policy and its opening acknowledgement before `registry.add` (538).
- `pipeline.ts:619` awaits `pastClose` even for an immediately idle entry. `resumeSession` sets
  its local `resuming` guard before context policy, but marks the registry running only afterward
  (710). The queue cannot see that local guard. The stable registry id and the new order id differ.
- The queue patch's `queue-main-workspace.ts` owns one claims map and exact-object canonical
  capabilities, but requires `MainWorkspaceDeps` at construction. Its canonical-open API rejects
  existing idle entries, so it cannot yet represent a legitimate resume of that entry.
- `daemon.ts:165` creates the registry and constructs the todo queue at 186, before spend,
  verification and lifecycle composition. `startTelegram` at 1024 precedes the username await
  at 1034; default-project registration and session restoration are only at 1074/1079.
- Dispatch creates side/customer worktrees before registry registration. Its customer placement
  uses a capped `listTodos` count; queue side/customer checks use `hostRuns()` but install no
  PREPARATION claim. Reading capacity is not reserving it.
- `ingress.ts:155` creates scratch before registering its customer session. Idle seed creation
  in `default-project.ts`, `reload.ts` and `reply-routing.ts` starts no worker; actual resumes
  must use the shared admission seam, including company wakes.

Line numbers are review anchors, not patch offsets. This brief does not implement checkout,
Docker, scanner, fetch, helper, verification or recovery algorithms, or add another queue.

## ADR-0109 refinement: construct admission before resource composition

**Decision.** Keep `createQueueMainWorkspace` as the single admission owner. Refactor its
construction dependencies into synchronous admission inputs (ledger, registry, clock and live
placement/config readers) plus a one-time attachment of the real workspace lifecycle dependencies.
All canonical, todo and host-only claims remain variants in its existing private map. Preserve
`claimCanonical`, `bindCanonical`, `releaseCanonical` exact-object capability semantics.

Construct this controller immediately after the ledger and registry, before queue construction
and before inputs can run. Pass the same object to the queue and the engine deps used by every
surface. Resource attachment must not replace it, clear its claims or change its identity.
The attached lifecycle must have the identical ledger/registry/config ownership expected by the
controller. Reject duplicate or foreign attachment. No mutable resource handle reaches tools.

Before attachment, canonical admission and host-only admission work normally from synchronous
facts. A private attempt returns a typed `main_workspace_unavailable` hold before side effects;
owned private ancestry never falls back to canonical. The lifecycle provider is a typed optional
resource value, not a readiness boolean that authorizes work independently of ownership. Late
readers must return explicit unavailable facts instead of dereferencing uninitialized daemon
bindings. Do not use `as MainWorkspaceDeps`, all-pass stubs or a fake TodoRow to get early boot
through the type checker. Canonical `prepare`/`recheck`/finalization use the early clock/config;
only the private lifecycle methods require the attached resource value.

**Rejected alternatives.** Two controllers or separate pipeline/side maps race and disagree on
capacity. Constructing the controller after resource composition leaves earlier inputs uncovered.
A boolean `canOpen` followed by asynchronous preparation loses the reservation. Registering a
fake worker/todo lies to `/kill`, routing, finalization and recovery. A folder mutex held across
awaits serializes independent private preparations. Redis or a second scheduler duplicates the
existing single-writer SQLite authority. An optional unused production adapter proves nothing.

These are construction/lifetime refinements of ADR-0109, not a new scheduling policy. Carry this
decision and rejected alternatives into ADR-0109 with its documentation owner when integrating.

## Bounded worker ownership and API handshake

First worker owns the narrow controller changes in `queue-main-workspace.ts`, pipeline integration,
daemon/engine dependency threading and their tests. Coordinate explicit handoffs before touching
`todo-queue.ts`, `ledger.ts` or `dispatch.ts`; their current owners implement the call sites below.
The worker is not alone in this checkout and must preserve others' edits. No migrations are
expected for transient pre-registration claims; durable workspace/consumer lifetime stays in
the existing ledger. If an indexed reader needs adjustment, send that change to the ledger owner.

Agree these engine-only extensions before source edits (names can follow existing conventions):

1. Early construction plus `attachWorkspace(resources)`; existing queue methods remain on the
   same object. Keep the existing pure `decideMainPlacement`, never a second placement callback.
2. Canonical claims accept an optional exact idle session being resumed, validated against this
   registry and canonical root. This excludes only that idle entry from its own conflict check;
   another session, any private owner/consumer, a pending older attempt, or a concurrent claim
   still holds. This is not a caller-supplied `allowBusy` flag. Fresh `/open` never claims reuse
   by asserting an id from text.
3. Binding records `{orderId, sessionId}` because a resumed order is not its stable session id.
   Both identities must match the captured session/attempt; replacing or removing that session
   invalidates binding. A spread copy, stale token, foreign controller or different folder cannot
   bind/release. Keep the original two-argument fresh-open form if useful for compatibility.
4. Add typed `claimHost`/`bindHost`/`releaseHost` variants for side, PR-side and customer runs,
   including tainted company drafts. The same owner snapshot evaluates capacity and inserts
   the claim synchronously. Record canonical root, actual lane/customer class and later actual
   order/session identity. Host-only claims consume host and relevant side/customer limits,
   never main project slots or canonical exclusivity. Never use a synthetic main todo.
5. Queue-owned main claims are passed to dispatch as an opaque engine capability. Dispatch
   validates/adopts that exact reservation; it does not acquire another canonical claim and
   deadlock against itself. Prepared workspace identity alone is not an admission capability.
   Direct canonical dispatch obtains its own canonical claim; reused live-worker delivery does
   not reserve another worker. Pass capabilities only through internal options, never MCP args.

The controller's owner union remains ledger owners + actual registry owners + preparation
claims. Deduplicate a bound session/order/workspace by proven binding, not folder or arbitrary
string equality. In particular do not count an old stable session id plus its new resumed order
twice. Keep unrelated pending finalizations and consumers separate. Idle handles alone consume
no active host slot, but still prevent private pool admission until safely closed. Bound claims
remain through preparation, closing and handoff so an early `idle` mark cannot create a gap.
Quarantine/unknown ownership continues to hold. Counts must not come from capped todo pages.

## Pipeline sequence and compatibility

Refactor the synchronous prefix of `handleMessage` to determine whether input is a new launch,
an idle resume or a live follow-up before any successful-launch-path await. Preserve parsing,
the provider firewall, focus routing and inbound trace behavior. A refusal can await its reply
without a claim because it will not start a worker.

For a valid new `/open`, resolve the canonical path using the existing project identity rules,
check source/provider, resolve an existing canonical session if any, and claim before the
exhaustion warning, context-policy read, handoff or opening reply. Do not use a raw relative or
symlink spelling as a second root. Do not introduce host Git reads of engine-owned private paths
to normalize identity; use the approved canonical-source boundary. Revalidate the captured
identity and applicable holds after awaits and immediately before SDK startup.

For an existing live session, retain current steering/reuse semantics and customer refusal.
For an idle resume, acquire/adopt its exact canonical claim synchronously before even the
no-op `pastClose` await. For an actually closing session, retain its current ownership while
waiting; re-resolve and acquire the next claim synchronously after close, before context policy.
Apply this in `deliverToSession`, `deliverToCompany` and checkpoint-driven `resumeSession`,
not only `/open`. The `resuming` set may remain a local UX guard but is never capacity authority.
Default/reloaded/decision-answer seeded idle sessions reach this same path when they start.

Keep the claim in a `try/finally` until either refusal/throw releases it, or ownership is
explicitly transferred to the captured run completion. `registry.add`/mark-running and binding
are synchronous with no intervening await. Failed binding refuses before SDK creation and
undoes only the new session mutation owned by that claim. Failed startup restores an existing
idle entry, preserving its SDK id and focus; it must not remove someone else's replacement.

Do not release a bound claim merely because `handleMessage` or `startSession` returned. Release
after the original run has settled and its completion/handoff obligations are clear. Existing
`runEnded`/handoff tracking provides the lifecycle seam; an uncertain failure holds and reports
instead of freeing ownership. Coordinate checkpoint auto-resume so predecessor release and
successor claim are synchronous at the handoff boundary, without self-deadlock or a gap.
Late completion of generation A cannot mark generation B idle, detach B's control or release B.

Preserve ordinary canonical behavior: one-slot work stays canonical; neither Docker, a check
image, sealed tools nor workspace runtime readiness becomes its prerequisite. Do not impose
background reserve/cooldown or queue pause as a new interactive-turn budget rule. Interactive
exhaustion warnings remain advisory. Shared host capacity and canonical/private exclusion use
the approved controller policy; no implicit interactive bypass of an owned private checkout.
Keep current provider selection, Codex canonical behavior, instruction approvals and resume
selection. A held direct open returns a concise reason and preserves input/focus; never claim
that it was queued unless a real todo was persisted through the existing queue path.

## Side/customer pre-registration and dispatch boundary

Capacity checks in `canStartSide`/`placeCustomerBrief` remain the existing pure policy. Their
counts now include exact shared preparation claims. A preliminary queue check may decide
whether to wait, but only the synchronous controller claim authorizes preparation.

Install a host claim at the actual dispatch boundary before creating a code/PR worktree,
scratch directory, context/index work or entering an awaited callback. Bind it to the real
session/order after registration and before launching the worker. Queue side/customer launches
must call this same boundary; if the queue reserves earlier, pass/adopt that capability instead
of claiming twice. Every early return, `onRefused` callback throw and factory failure is covered
by claim cleanup. On success transfer ownership to run settlement, not the returned start line.

`runCompanyBrief` claims after its synchronous isolation/provider checks but before `mkdtempSync`.
Both tainted and untainted runs count; release after the run and owned scratch cleanup. Keep the
submit-only queue, customer trust denial, tool stripping, zero-tool tainted isolation, scratch
fences and `CUSTOMER_CHAT` provenance intact. Admission is internal engine authority, never a
new customer tool. A customer/session marker may not be inferred from `source` alone: current
customer sessions deliberately use `source: neo` plus their lane/chat provenance.

Coordinate with the replay owner to reuse host admission for its actual isolated launcher;
do not edit replay execution here. Account for durable workspace consumers through the same
owner snapshot; their resource producer remains outside this worker's implementation.

## Daemon construction and recovery ordering

1. Open ledger, reconcile interrupted orders as today, create registry, then construct the
   admission controller synchronously. Create todo queue with that object immediately.
2. Register default/restore idle sessions before input listeners or scheduler pumps can run.
   Preserve their bookkeeping-only behavior. Build lifecycle/meter and other ordinary engine
   services before exposing callbacks which read them; do not capture temporal-dead-zone values.
3. Later attach the real workspace lifecycle once its resource dependencies exist. If the
   producer is not yet implemented, leave it explicitly unavailable: canonical/host admission
   remains real, private launches remain held. This bounded worker must not fabricate the producer.
4. Before enabling queue pumping, preserve the queue brief's recovery order: ordinary interrupted
   todo recovery, bounded consumer/finalization/workspace/batch reconciliation. Unknown retained
   facts stay held in the ledger. Recovery starts no SDK or fresh code/check container. The
   existing recovery owner supplies this pass; this worker threads its startup barrier.
5. Thread the same controller through Telegram, web, `dispatchDepsFrom`, company/report wakes,
   scheduler dispatch deps, inbox drafts and ingress/customer launcher construction. Replay
   receives the same host view through its owner's seam. Start listeners only after these deps
   and restored identities are installed; username resolution may await without leaving an
   unprotected already-started bot. The normal tick reuses the existing bounded recovery pass.

No feature flags are turned on, no local runtime config is edited, and no daemon is started or
restarted. Source defaults remain one main slot and batch dispatch off. Merely threading the
controller is not evidence that complete private resource composition is implemented or live.

## TDD acceptance and file sequence

Use real temporary SQLite ledgers/registries and deferred latches with injected SDK starts.
Never run a model, repository index, Docker, network call or daemon to prove these races.

1. `tests/queue-main-workspace.test.ts`: construct before resources; canonical and host claims
   work; private launch holds without side effects; one-time attachment preserves existing
   claims. Copied/foreign/stale capabilities fail; resume binding deduplicates distinct session
   and order ids. Releasing old generation cannot free or alter the replacement. Counts include
   pending finalizers, consumers, registry-only sessions and preparation across two roots.
2. `tests/pipeline-admission.test.ts` (new) plus `pipeline.test.ts`: latch the exhaustion reply,
   context policy and opening reply separately. While each is held, a real queue private claim
   on the same root waits. Reverse the order and `/open` waits before context/SDK calls. Exercise
   duplicate `/open`, relative/symlink aliases, idle seeded resume, company wake, closing wait,
   checkpoint resume, throw/reply rejection and private/consumer quarantine. Live follow-ups
   reserve no extra worker. Interactive reserve exhaustion stays advisory; one-slot Codex and
   canonical launches need no workspace attachment. Assert focus/session preservation on hold.
3. Coordinate `tests/dispatch.test.ts`, `dispatch-lanes.test.ts`, `dispatch-customer.test.ts`
   with dispatch owner: canonical queue claim is adopted once; direct canonical claim precedes
   handoff; side/customer claim precedes worktree/scratch factory; factory throws release only
   that claim. Two preparations at the final host slot yield exactly one start. Side/customer
   per-project caps also include preparations. Queue tests race those real boundaries with a
   private main preparation, not a fake `hostRuns()` return value.
4. `tests/ingress.test.ts`: tainted and untainted claim before scratch; hold creates no scratch,
   SDK or tools; errors/abort clean up exact ownership. Existing firewall assertions remain green.
5. `tests/daemon-launch-admission.test.ts` (new): test the small construction helper called by
   daemon with faked external services, real controller/queue, and a delayed resource attachment
   or username response. Invoke an input during the delay; every surface sees the same existing
   claim. Restore/recovery ordering holds pumping; absence of resource composition never enables
   private work. A source-string assertion alone is insufficient proof of startup ordering.
6. Run affected tests, then `bunx tsc --noEmit`, then required full `bun test`. Capture failures
   separately from known concurrent/pre-existing failures. No test failure authorizes changing
   permission/security behavior or substituting a fake production capability.

Finish report: changed `path:line` items, exact verification commands/results, remaining producer
and recovery dependencies, and “built locally, not live.” No push, merge, CI launch or restart.
