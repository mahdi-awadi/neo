// W8 owned-container lifetime. Only the injected engine controller can supply Docker observations;
// worker/tool JSON never supplies resource facts. This module does not launch commands or bind ports.
import type {
  BoundWorkspaceAttempt, ContainerState, MainWorkspace, WorkspaceAttempt,
  GenericOwnedContainerRecord, WorkspaceResourceAttempt, WorkspaceState,
} from "./main-workspace-types";

export interface WorkspaceContainerIdentity extends WorkspaceResourceAttempt {
  opId: string;
  name: string;
}
export type ContainerObservation =
  | { kind: "absent" }
  | { kind: "unknown" }
  | { kind: "present"; id: string; name: string; labels: Record<string, string>; state: "created" | "running" | "exited" | "dead" };

export interface OwnedContainerIdentity { opId: string; name: string }

/** The concrete controller must inspect by immutable id when supplied and must distinguish an
 * observed absence from a transport error. remove stops/removes only that positively owned id. */
export interface WorkspaceContainerController<Operation, Result, Identity extends OwnedContainerIdentity = WorkspaceContainerIdentity> {
  create(operation: Operation, identity: Identity): Promise<ContainerObservation>;
  start(id: string, identity: Identity): Promise<ContainerObservation>;
  wait(id: string, identity: Identity): Promise<Result>;
  inspect(identity: Identity, id?: string): Promise<ContainerObservation>;
  remove(id: string, identity: Identity): Promise<void>;
}

export interface WorkspaceResourceLedger {
  mainWorkspaceForTodo(todoId: number): MainWorkspace | undefined;
  reserveWorkspaceContainer(attempt: WorkspaceResourceAttempt, opId: string, name: string, at: number): boolean;
  transitionWorkspaceContainer(attempt: WorkspaceResourceAttempt, opId: string, expected: ContainerState, next: ContainerState, containerId?: string): boolean;
  clearWorkspaceContainer(attempt: WorkspaceResourceAttempt, opId: string): boolean;
  setMainWorkspace(
    attempt: WorkspaceAttempt | BoundWorkspaceAttempt,
    expected: WorkspaceState,
    patch: { state?: WorkspaceState; updatedAt: number },
  ): boolean;
}
declare const workspaceLeaseBrand: unique symbol;
/** An engine-only capability. Copies/serialized objects cannot acquire its private identity. */
export interface WorkspaceOperationLease { readonly [workspaceLeaseBrand]: true }

export interface WorkspaceOperationLock {
  /** File mutations and code operations use this same lock. Never await a helper while holding it:
   * the helper's own individual file/check calls acquire the lock independently. */
  run<T>(rootTodoId: number, work: () => Promise<T>): Promise<T>;
  /** Retain this same root lock across several explicitly leased operations and final settlement. */
  withLease<T>(rootTodoId: number, work: (lease: WorkspaceOperationLease) => Promise<T>): Promise<T>;
}
export interface MainWorkspaceResourceDeps<Operation, Result> {
  ledger: WorkspaceResourceLedger;
  controller: WorkspaceContainerController<Operation, Result>;
  lock: WorkspaceOperationLock;
  operationId(): string;
  now(): number;
  attention(attempt: WorkspaceResourceAttempt, reason: ResourceReason): void | Promise<void>;
}
export type ResourceReason = "stale_attempt" | "operation_busy" | "operation_failed"
  | "cleanup_unavailable" | "container_identity_mismatch" | "invalid_operation_identity";
export type WorkspaceContainerRun<Result> = { ok: true; value: Result } | { ok: false; reason: ResourceReason };

interface LeaseState {
  lock: WorkspaceOperationLock;
  rootTodoId: number;
  active: boolean;
  sealed: boolean;
  pending?: Promise<unknown>;
  failure?: { error: unknown };
}
const leaseStates = new WeakMap<WorkspaceOperationLease, LeaseState>();

function validLease(lock: WorkspaceOperationLock, rootTodoId: number, lease: WorkspaceOperationLease): LeaseState {
  const state = leaseStates.get(lease);
  if (!state || !state.active || state.lock !== lock || state.rootTodoId !== rootTodoId) {
    throw new Error("invalid or expired workspace operation lease");
  }
  return state;
}

/** Run one explicitly leased operation without reacquiring the root queue. Registration precedes
 * callback invocation, including synchronous/nested callers; no implicit reentrancy is granted. */
export function runUnderLease<T>(
  lock: WorkspaceOperationLock,
  rootTodoId: number,
  lease: WorkspaceOperationLease,
  work: () => Promise<T>,
): Promise<T> {
  let state: LeaseState;
  try {
    state = validLease(lock, rootTodoId, lease);
    if (state.sealed) throw new Error("workspace operation lease is sealed");
    if (state.pending) throw new Error("workspace operation lease is already in use");
  } catch (error) {
    return Promise.reject(error);
  }
  // Promise scheduling ensures pending is assigned before work can invoke any nested call.
  const operation = Promise.resolve().then(work);
  const registered = operation.then(
    (value) => { if (state.pending === registered) state.pending = undefined; return value; },
    (error: unknown) => {
      if (state.pending === registered) state.pending = undefined;
      state.failure ??= { error };
      state.sealed = true;
      throw error;
    },
  );
  state.pending = registered;
  // An owner may return early and rely on finally's drain. Keep the original rejection available
  // to that drain/caller without producing an unhandled-rejection event in the meantime.
  void registered.catch(() => {});
  return registered;
}

/** Terminally stop new calls, then drain the already registered operation including its cleanup.
 * Call from the lease owner, never from inside an operation which this seal must itself await. */
export async function sealLease(lock: WorkspaceOperationLock, rootTodoId: number, lease: WorkspaceOperationLease): Promise<void> {
  const state = validLease(lock, rootTodoId, lease);
  state.sealed = true;
  try { await state.pending; } catch { /* first failure remains attached to this lease */ }
  if (state.failure) throw state.failure.error;
}

/** The ledger's root todo id is globally unique. Rejected work cannot poison subsequent callers. */
export function createWorkspaceOperationLock(): WorkspaceOperationLock {
  const tails = new Map<number, Promise<void>>();
  const lock: WorkspaceOperationLock = {
    async run(rootTodoId, work) {
      const previous = tails.get(rootTodoId) ?? Promise.resolve();
      let release!: () => void;
      const done = new Promise<void>((resolve) => { release = resolve; });
      const tail = previous.then(() => done);
      tails.set(rootTodoId, tail);
      await previous;
      try {
        return await work();
      } finally {
        release();
        if (tails.get(rootTodoId) === tail) tails.delete(rootTodoId);
      }
    },
    withLease<T>(rootTodoId: number, work: (lease: WorkspaceOperationLease) => Promise<T>): Promise<T> {
      return lock.run(rootTodoId, async () => {
        const lease = Object.freeze(Object.create(null)) as WorkspaceOperationLease;
        const state: LeaseState = { lock, rootTodoId, active: true, sealed: false };
        leaseStates.set(lease, state);
        let result: { value: T } | undefined;
        let ownerFailure: { error: unknown } | undefined;
        let operationFailure: { error: unknown } | undefined;
        try {
          result = { value: await work(lease) };
        } catch (error) {
          ownerFailure = { error };
        } finally {
          try {
            await sealLease(lock, rootTodoId, lease);
          } catch (error) {
            operationFailure = { error };
          } finally {
            state.active = false;
          }
        }
        if (ownerFailure && operationFailure && ownerFailure.error !== operationFailure.error) {
          throw new AggregateError([ownerFailure.error, operationFailure.error], "workspace lease owner and operation failed");
        }
        if (ownerFailure) throw ownerFailure.error;
        if (operationFailure) throw operationFailure.error;
        return result!.value;
      });
    },
  };
  return lock;
}

export function workspaceContainerLabels(identity: WorkspaceContainerIdentity): Record<string, string> {
  return {
    "neo.workspace.root": String(identity.rootTodoId),
    "neo.workspace.todo": String(identity.currentTodoId),
    "neo.workspace.generation": String(identity.generation),
    "neo.workspace.order": JSON.stringify(identity.expectedOrderId),
    "neo.workspace.operation": identity.opId,
  };
}

/** Construct only engine-owned values; callers cannot merge a worker environment into this API. */
export function workspaceContainerEnv(workspace: MainWorkspace, attempt: WorkspaceResourceAttempt): Record<string, string> {
  if (!sameAttempt(workspace, attempt) || workspace.namespace !== `neo-todo-${workspace.rootTodoId}`
    || workspace.ports.length === 0 || workspace.ports.some((port, index) =>
      !Number.isInteger(port) || port < 1024 || port > 65535 || port !== workspace.ports[0]! + index)) {
    throw new Error("invalid workspace container environment");
  }
  return {
    PORT: String(workspace.ports[0]),
    NEO_PORTS: JSON.stringify(workspace.ports),
    NEO_TODO_ID: String(attempt.currentTodoId),
    NEO_WORKSPACE_ID: String(attempt.rootTodoId),
    COMPOSE_PROJECT_NAME: workspace.namespace,
  };
}

function sameAttempt(workspace: MainWorkspace, attempt: WorkspaceResourceAttempt): boolean {
  return workspace.rootTodoId === attempt.rootTodoId
    && workspace.currentTodoId === attempt.currentTodoId
    && workspace.generation === attempt.generation
    && (workspace.orderId ?? null) === attempt.expectedOrderId;
}
function current(ledger: WorkspaceResourceLedger, attempt: WorkspaceResourceAttempt): MainWorkspace | undefined {
  const workspace = ledger.mainWorkspaceForTodo(attempt.currentTodoId);
  return workspace && sameAttempt(workspace, attempt) ? workspace : undefined;
}
/** Store adapters enforce their complete durable token predicate on every read and mutation. */
export interface OwnedContainerStore<Token> {
  read(token: Token): { quarantined: boolean; container?: GenericOwnedContainerRecord } | undefined;
  reserve(token: Token, identity: OwnedContainerIdentity, at: number): boolean;
  transition(token: Token, opId: string, expected: ContainerState, next: ContainerState, containerId?: string): boolean;
  clear(token: Token, opId: string): boolean;
  /** Only after exact controller observation proves ownership; never an execution admission. */
  adoptForCleanup?(token: Token, identity: OwnedContainerIdentity, expected: ContainerState, containerId: string): boolean;
  quarantine(token: Token, opId: string, reason: ResourceReason, at: number): boolean;
}
export interface OwnedContainerDeps<Token, Operation, Result, Identity extends OwnedContainerIdentity = OwnedContainerIdentity> {
  store: OwnedContainerStore<Token>;
  controller: WorkspaceContainerController<Operation, Result, Identity>;
  rootLockKey: number;
  lock: WorkspaceOperationLock;
  operationId(): string;
  identity(token: Token, opId: string): Identity;
  labels(identity: Identity): Record<string, string>;
  now(): number;
  attention(token: Token, reason: ResourceReason): void | Promise<void>;
}

type OwnedRecord = { quarantined: boolean; container?: GenericOwnedContainerRecord };
function sameOperation(record: OwnedRecord | undefined, identity: OwnedContainerIdentity): record is OwnedRecord & { container: GenericOwnedContainerRecord } {
  return !!record?.container && record.container.opId === identity.opId && record.container.name === identity.name;
}
function observedOwned<Identity extends OwnedContainerIdentity>(observed: ContainerObservation, identity: Identity, labels: (identity: Identity) => Record<string, string>, id?: string): observed is Extract<ContainerObservation, { kind: "present" }> {
  return observed.kind === "present" && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(observed.id)
    && observed.name === identity.name && (id === undefined || observed.id === id)
    && Object.entries(labels(identity)).every(([key, value]) => observed.labels[key] === value)
    && (observed.state === "created" || observed.state === "running" || observed.state === "exited" || observed.state === "dead");
}

async function quarantine<Token, Operation, Result, Identity extends OwnedContainerIdentity>(token: Token, identity: Identity, reason: ResourceReason, deps: OwnedContainerDeps<Token, Operation, Result, Identity>): Promise<ResourceReason> {
  const record = deps.store.read(token);
  if (!sameOperation(record, identity)) return "stale_attempt";
  if (record.container.state !== "unknown" && record.container.state !== "removed") {
    if (!deps.store.transition(token, identity.opId, record.container.state, "unknown")) return "stale_attempt";
  }
  const alreadyQuarantined = record.quarantined;
  if (!deps.store.quarantine(token, identity.opId, reason, deps.now())) return "stale_attempt";
  if (!alreadyQuarantined) {
    try { await deps.attention(token, reason); } catch { /* durable quarantine survives transport failure */ }
  }
  return reason;
}

async function cleanup<Token, Operation, Result, Identity extends OwnedContainerIdentity>(token: Token, identity: Identity, deps: OwnedContainerDeps<Token, Operation, Result, Identity>): Promise<"clear" | ResourceReason> {
  let record = deps.store.read(token);
  if (!sameOperation(record, identity)) return "stale_attempt";
  let observed: ContainerObservation;
  try {
    observed = await deps.controller.inspect(identity, record.container.containerId);
  } catch {
    return quarantine(token, identity, "cleanup_unavailable", deps);
  }
  record = deps.store.read(token);
  if (!sameOperation(record, identity)) return "stale_attempt";
  if (observed.kind === "unknown") return quarantine(token, identity, "cleanup_unavailable", deps);
  if (observed.kind === "present") {
    if (record.container.state === "removed" || !observedOwned(observed, identity, deps.labels, record.container.containerId)) {
      return quarantine(token, identity, "container_identity_mismatch", deps);
    }
    if (!record.container.containerId) {
      // A create-before-record crash may adopt only an exactly labelled observed container. The
      // ledger requires reserved -> created before running; cleanup does not need to start it.
      const next = "created";
      if (!(deps.store.adoptForCleanup
        ? deps.store.adoptForCleanup(token, identity, record.container.state, observed.id)
        : deps.store.transition(token, identity.opId, record.container.state, next, observed.id))) return "stale_attempt";
    }
    if (!sameOperation(deps.store.read(token), identity)) return "stale_attempt";
    try {
      await deps.controller.remove(observed.id, identity);
      observed = await deps.controller.inspect(identity, observed.id);
    } catch {
      return quarantine(token, identity, "cleanup_unavailable", deps);
    }
    record = deps.store.read(token);
    if (!sameOperation(record, identity)) return "stale_attempt";
    if (observed.kind !== "absent") {
      const reason = observed.kind === "present" && !observedOwned(observed, identity, deps.labels, record.container.containerId)
        ? "container_identity_mismatch" : "cleanup_unavailable";
      return quarantine(token, identity, reason, deps);
    }
  }
  // Only a positive absence observation gets here. A timeout/error is never an empty container.
  if (record.container.state !== "removed"
    && !deps.store.transition(token, identity.opId, record.container.state, "removed")) return "stale_attempt";
  return deps.store.clear(token, identity.opId) ? "clear" : "stale_attempt";
}

export async function withOwnedContainer<Token, Operation, Result, Identity extends OwnedContainerIdentity>(
  token: Token,
  operation: Operation,
  deps: OwnedContainerDeps<Token, Operation, Result, Identity>,
  lease?: WorkspaceOperationLease,
): Promise<WorkspaceContainerRun<Result>> {
  const run = <T>(work: () => Promise<T>) => lease === undefined
    ? deps.lock.run(deps.rootLockKey, work)
    : runUnderLease(deps.lock, deps.rootLockKey, lease, work);
  return run(async () => {
    const record = deps.store.read(token);
    if (!record) return { ok: false, reason: "stale_attempt" };
    if (record.container) return { ok: false, reason: "operation_busy" };
    const opId = deps.operationId();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(opId)) return { ok: false, reason: "invalid_operation_identity" };
    const identity = deps.identity(token, opId);
    if (!deps.store.reserve(token, identity, deps.now())) return { ok: false, reason: "stale_attempt" };
    let result: WorkspaceContainerRun<Result> = { ok: false, reason: "operation_failed" };
    try {
      if (!sameOperation(deps.store.read(token), identity)) return { ok: false, reason: "stale_attempt" };
      const created = await deps.controller.create(operation, identity);
      if (!observedOwned(created, identity, deps.labels) || created.state !== "created") {
        result = { ok: false, reason: created.kind === "present" ? "container_identity_mismatch" : "operation_failed" };
      } else if (!deps.store.transition(token, opId, "reserved", "created", created.id)) {
        result = { ok: false, reason: "stale_attempt" };
      } else {
        const started = await deps.controller.start(created.id, identity);
        if (!observedOwned(started, identity, deps.labels, created.id) || (started.state !== "running" && started.state !== "exited")) {
          result = { ok: false, reason: started.kind === "present" ? "container_identity_mismatch" : "operation_failed" };
        } else if (!deps.store.transition(token, opId, "created", "running", created.id)) {
          result = { ok: false, reason: "stale_attempt" };
        } else {
          result = { ok: true, value: await deps.controller.wait(created.id, identity) };
        }
      }
    } catch {
      result = { ok: false, reason: "operation_failed" };
    }
    const cleared = await cleanup(token, identity, deps);
    return cleared === "clear" ? result : { ok: false, reason: cleared };
  });
}

/** Recovery only observes/removes an already recorded operation; it never creates or starts one. */
export async function reconcileOwnedContainer<Token, Operation, Result, Identity extends OwnedContainerIdentity>(
  token: Token,
  deps: OwnedContainerDeps<Token, Operation, Result, Identity>,
  lease?: WorkspaceOperationLease,
): Promise<"clear" | "quarantined"> {
  const run = <T>(work: () => Promise<T>) => lease === undefined
    ? deps.lock.run(deps.rootLockKey, work)
    : runUnderLease(deps.lock, deps.rootLockKey, lease, work);
  return run(async () => {
    const record = deps.store.read(token);
    if (!record) return "quarantined";
    if (!record.container) return "clear";
    return await cleanup(token, { ...deps.identity(token, record.container.opId), name: record.container.name }, deps) === "clear" ? "clear" : "quarantined";
  });
}

/** Workspace-specific generation/order predicates stay here; the lifecycle only sees an opaque token. */
function workspaceResourceAdapter<Operation, Result>(attempt: WorkspaceResourceAttempt, deps: MainWorkspaceResourceDeps<Operation, Result>): OwnedContainerDeps<WorkspaceResourceAttempt, Operation, Result, WorkspaceContainerIdentity> {
  return {
    ...deps,
    rootLockKey: attempt.rootTodoId,
    identity: (token, opId) => ({ ...token, opId, name: `neo-main-${token.rootTodoId}-${token.generation}-${opId}` }),
    labels: workspaceContainerLabels,
    attention(token, reason) {
      const record = current(deps.ledger, token)?.container;
      return deps.attention(record ? { ...token, opId: record.opId, name: record.name } as WorkspaceContainerIdentity : token, reason);
    },
    store: {
      read(token) {
        const workspace = current(deps.ledger, token);
        if (!workspace) return undefined;
        const record = workspace.container;
        // A corrupt or replacement record must never become an ownership proof.
        if (record && (record.generation !== token.generation || record.todoId !== token.currentTodoId
          || record.expectedOrderId !== token.expectedOrderId)) return undefined;
        return { quarantined: workspace.state === "quarantined", container: record };
      },
      reserve: (token, identity, at) => deps.ledger.reserveWorkspaceContainer(token, identity.opId, identity.name, at),
      transition: (token, opId, expected, next, id) => deps.ledger.transitionWorkspaceContainer(token, opId, expected, next, id),
      clear: (token, opId) => deps.ledger.clearWorkspaceContainer(token, opId),
      quarantine(token, opId, _reason, at) {
        const workspace = current(deps.ledger, token);
        if (!workspace || workspace.container?.opId !== opId) return false;
        if (workspace.state === "quarantined") return true;
        const bound: WorkspaceAttempt | BoundWorkspaceAttempt = token.expectedOrderId === null
          ? token : { todoId: token.currentTodoId, orderId: token.expectedOrderId, workspace: token };
        return deps.ledger.setMainWorkspace(bound, workspace.state, { state: "quarantined", updatedAt: at });
      },
    },
  };
}

export function withWorkspaceContainer<Operation, Result>(attempt: WorkspaceResourceAttempt, operation: Operation, deps: MainWorkspaceResourceDeps<Operation, Result>, lease?: WorkspaceOperationLease): Promise<WorkspaceContainerRun<Result>> {
  return withOwnedContainer(attempt, operation, workspaceResourceAdapter(attempt, deps), lease);
}
export function reconcileWorkspaceContainer<Operation, Result>(attempt: WorkspaceResourceAttempt, deps: MainWorkspaceResourceDeps<Operation, Result>, lease?: WorkspaceOperationLease): Promise<"clear" | "quarantined"> {
  return reconcileOwnedContainer(attempt, workspaceResourceAdapter(attempt, deps), lease);
}
