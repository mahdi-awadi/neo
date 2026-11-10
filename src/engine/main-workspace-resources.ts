// W8 owned-container lifetime. Only the injected engine controller can supply Docker observations;
// worker/tool JSON never supplies resource facts. This module does not launch commands or bind ports.
import type {
  BoundWorkspaceAttempt, ContainerState, MainWorkspace, WorkspaceAttempt,
  WorkspaceContainer, WorkspaceResourceAttempt, WorkspaceState,
} from "./main-workspace-types";

export interface WorkspaceContainerIdentity extends WorkspaceResourceAttempt {
  opId: string;
  name: string;
}
export type ContainerObservation =
  | { kind: "absent" }
  | { kind: "unknown" }
  | { kind: "present"; id: string; name: string; labels: Record<string, string>; state: "created" | "running" | "exited" | "dead" };

/** The concrete controller must inspect by immutable id when supplied and must distinguish an
 * observed absence from a transport error. remove stops/removes only that positively owned id. */
export interface WorkspaceContainerController<Operation, Result> {
  create(operation: Operation, identity: WorkspaceContainerIdentity): Promise<ContainerObservation>;
  start(id: string, identity: WorkspaceContainerIdentity): Promise<ContainerObservation>;
  wait(id: string, identity: WorkspaceContainerIdentity): Promise<Result>;
  inspect(identity: WorkspaceContainerIdentity, id?: string): Promise<ContainerObservation>;
  remove(id: string, identity: WorkspaceContainerIdentity): Promise<void>;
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
export interface WorkspaceOperationLock {
  /** File mutations and code operations use this same lock. Never await a helper while holding it:
   * the helper's own individual file/check calls acquire the lock independently. */
  run<T>(rootTodoId: number, work: () => Promise<T>): Promise<T>;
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

/** The ledger's root todo id is globally unique. Rejected work cannot poison subsequent callers. */
export function createWorkspaceOperationLock(): WorkspaceOperationLock {
  const tails = new Map<number, Promise<void>>();
  return {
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
  };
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
function sameOperation(workspace: MainWorkspace | undefined, identity: WorkspaceContainerIdentity): workspace is MainWorkspace & { container: WorkspaceContainer } {
  const record = workspace?.container;
  return !!workspace && !!record && sameAttempt(workspace, identity)
    && record.opId === identity.opId && record.name === identity.name
    && record.generation === identity.generation && record.todoId === identity.currentTodoId
    && record.expectedOrderId === identity.expectedOrderId;
}
function observedOwned(observed: ContainerObservation, identity: WorkspaceContainerIdentity, id?: string): observed is Extract<ContainerObservation, { kind: "present" }> {
  return observed.kind === "present" && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(observed.id)
    && observed.name === identity.name && (id === undefined || observed.id === id)
    && Object.entries(workspaceContainerLabels(identity)).every(([key, value]) => observed.labels[key] === value)
    && (observed.state === "created" || observed.state === "running" || observed.state === "exited" || observed.state === "dead");
}
function identityOf(attempt: WorkspaceResourceAttempt, record: WorkspaceContainer): WorkspaceContainerIdentity {
  return { ...attempt, opId: record.opId, name: record.name };
}

async function quarantine<Operation, Result>(identity: WorkspaceContainerIdentity, reason: ResourceReason, deps: MainWorkspaceResourceDeps<Operation, Result>): Promise<ResourceReason> {
  const workspace = current(deps.ledger, identity);
  if (!sameOperation(workspace, identity)) return "stale_attempt";
  if (workspace.container.state !== "unknown" && workspace.container.state !== "removed") {
    if (!deps.ledger.transitionWorkspaceContainer(identity, identity.opId, workspace.container.state, "unknown")) return "stale_attempt";
  }
  if (workspace.state !== "quarantined") {
    const bound: WorkspaceAttempt | BoundWorkspaceAttempt = identity.expectedOrderId === null
      ? identity
      : { todoId: identity.currentTodoId, orderId: identity.expectedOrderId, workspace: identity };
    if (!deps.ledger.setMainWorkspace(bound, workspace.state, { state: "quarantined", updatedAt: deps.now() })) return "stale_attempt";
    // Resource ownership remains durable even if the attention transport fails. No exception text
    // or controller output is emitted through this boundary.
    try { await deps.attention(identity, reason); } catch { /* recovery will retain the quarantine */ }
  }
  return reason;
}

async function cleanup<Operation, Result>(identity: WorkspaceContainerIdentity, deps: MainWorkspaceResourceDeps<Operation, Result>): Promise<"clear" | ResourceReason> {
  let workspace = current(deps.ledger, identity);
  if (!sameOperation(workspace, identity)) return "stale_attempt";
  let observed: ContainerObservation;
  try {
    observed = await deps.controller.inspect(identity, workspace.container.containerId);
  } catch {
    return quarantine(identity, "cleanup_unavailable", deps);
  }
  workspace = current(deps.ledger, identity);
  if (!sameOperation(workspace, identity)) return "stale_attempt";
  if (observed.kind === "unknown") return quarantine(identity, "cleanup_unavailable", deps);
  if (observed.kind === "present") {
    if (workspace.container.state === "removed" || !observedOwned(observed, identity, workspace.container.containerId)) {
      return quarantine(identity, "container_identity_mismatch", deps);
    }
    if (!workspace.container.containerId) {
      // A create-before-record crash may adopt only an exactly labelled observed container. The
      // ledger requires reserved -> created before running; cleanup does not need to start it.
      const next = "created";
      if (!deps.ledger.transitionWorkspaceContainer(identity, identity.opId, workspace.container.state, next, observed.id)) return "stale_attempt";
    }
    if (!sameOperation(current(deps.ledger, identity), identity)) return "stale_attempt";
    try {
      await deps.controller.remove(observed.id, identity);
      observed = await deps.controller.inspect(identity, observed.id);
    } catch {
      return quarantine(identity, "cleanup_unavailable", deps);
    }
    workspace = current(deps.ledger, identity);
    if (!sameOperation(workspace, identity)) return "stale_attempt";
    if (observed.kind !== "absent") {
      const reason = observed.kind === "present" && !observedOwned(observed, identity, workspace.container.containerId)
        ? "container_identity_mismatch" : "cleanup_unavailable";
      return quarantine(identity, reason, deps);
    }
  }
  // Only a positive absence observation gets here. A timeout/error is never an empty container.
  if (workspace.container.state !== "removed"
    && !deps.ledger.transitionWorkspaceContainer(identity, identity.opId, workspace.container.state, "removed")) return "stale_attempt";
  return deps.ledger.clearWorkspaceContainer(identity, identity.opId) ? "clear" : "stale_attempt";
}

export async function withWorkspaceContainer<Operation, Result>(
  attempt: WorkspaceResourceAttempt,
  operation: Operation,
  deps: MainWorkspaceResourceDeps<Operation, Result>,
): Promise<WorkspaceContainerRun<Result>> {
  return deps.lock.run(attempt.rootTodoId, async () => {
    const workspace = current(deps.ledger, attempt);
    if (!workspace) return { ok: false, reason: "stale_attempt" };
    if (workspace.container) return { ok: false, reason: "operation_busy" };
    const opId = deps.operationId();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(opId)) return { ok: false, reason: "invalid_operation_identity" };
    const identity: WorkspaceContainerIdentity = { ...attempt, opId, name: `neo-main-${attempt.rootTodoId}-${attempt.generation}-${opId}` };
    if (!deps.ledger.reserveWorkspaceContainer(attempt, opId, identity.name, deps.now())) return { ok: false, reason: "stale_attempt" };
    let result: WorkspaceContainerRun<Result> = { ok: false, reason: "operation_failed" };
    try {
      if (!sameOperation(current(deps.ledger, attempt), identity)) return { ok: false, reason: "stale_attempt" };
      const created = await deps.controller.create(operation, identity);
      if (!observedOwned(created, identity) || created.state !== "created") {
        result = { ok: false, reason: created.kind === "present" ? "container_identity_mismatch" : "operation_failed" };
      } else if (!deps.ledger.transitionWorkspaceContainer(attempt, opId, "reserved", "created", created.id)) {
        result = { ok: false, reason: "stale_attempt" };
      } else {
        const started = await deps.controller.start(created.id, identity);
        if (!observedOwned(started, identity, created.id) || (started.state !== "running" && started.state !== "exited")) {
          result = { ok: false, reason: started.kind === "present" ? "container_identity_mismatch" : "operation_failed" };
        } else if (!deps.ledger.transitionWorkspaceContainer(attempt, opId, "created", "running", created.id)) {
          result = { ok: false, reason: "stale_attempt" };
        } else {
          result = { ok: true, value: await deps.controller.wait(created.id, identity) };
        }
      }
    } catch {
      result = { ok: false, reason: "operation_failed" };
    }
    const cleared = await cleanup(identity, deps);
    return cleared === "clear" ? result : { ok: false, reason: cleared };
  });
}

/** Recovery only observes/removes an already recorded operation; it never creates or starts one. */
export async function reconcileWorkspaceContainer<Operation, Result>(
  attempt: WorkspaceResourceAttempt,
  deps: MainWorkspaceResourceDeps<Operation, Result>,
): Promise<"clear" | "quarantined"> {
  return deps.lock.run(attempt.rootTodoId, async () => {
    const workspace = current(deps.ledger, attempt);
    if (!workspace) return "quarantined";
    if (!workspace.container) return "clear";
    return await cleanup(identityOf(attempt, workspace.container), deps) === "clear" ? "clear" : "quarantined";
  });
}
