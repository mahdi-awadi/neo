// W8 main ownership and attempt identities (ADR-0109). Pure records shared by ledger and dispatch.
export type WorkspaceState = "reserved" | "running" | "finalizing" | "retained" | "released" | "quarantined";
export interface WorkspaceAttempt { rootTodoId: number; currentTodoId: number; generation: number }
/** Canonical attempts are order-bound; worktree attempts additionally compare durable generation. */
export type ContainerState = "reserved" | "created" | "running" | "removed" | "unknown";
export interface WorkspaceResourceAttempt extends WorkspaceAttempt { expectedOrderId: string | null }
export interface GenericOwnedContainerRecord {
  opId: string; name: string; containerId?: string; state: ContainerState;
}
export interface WorkspaceContainer extends GenericOwnedContainerRecord {
  opId: string; name: string; containerId?: string; state: ContainerState;
  generation: number; todoId: number; expectedOrderId: string | null;
}
export interface TodoAttempt { todoId: number; orderId: string; workspace?: WorkspaceAttempt }
export type BoundWorkspaceAttempt = TodoAttempt & { workspace: WorkspaceAttempt };
export type FinalizationResult = "complete" | "unavailable" | "not_required";
export interface MainWorkspace {
  rootTodoId: number; currentTodoId: number; projectFolder: string;
  path: string; branch: string; baseBranch: string; baseSha: string;
  state: WorkspaceState; generation: number; nextTodoId?: number; orderId?: string;
  /** Container-internal labels, never host port leases. */
  ports: number[]; namespace: string;
  container?: WorkspaceContainer; importedSha?: string; pendingImportSha?: string;
  createdAt: number; updatedAt: number;
}
/** Engine-only execution marker; never accepted from tool JSON or represented as a side lane. */
export interface MainWorkspaceExecution {
  rootTodoId: number; currentTodoId: number; generation: number; projectFolder: string;
  path: string; branch: string; baseSha: string; env: Record<string, string>;
}

export type WorkspaceConsumerKind = "reverify" | "plan-source";
export type WorkspaceConsumerState = "reserved" | "active" | "finalizing" | "quarantined" | "released";
export type WorkspaceConsumerResult = "complete" | "unavailable" | "cancelled";
export interface WorkspaceConsumerToken {
  id: string; rootTodoId: number; sourceTodoId: number; sourceGeneration: number;
  requestedTodoId: number; requestedOrderId: string;
}
export interface WorkspaceConsumer extends WorkspaceConsumerToken {
  kind: WorkspaceConsumerKind; expectedSourceState: "retained" | "released";
  planId?: number; planVersion?: number; planSha256?: string; revision?: string;
  storageRoot: string; state: WorkspaceConsumerState; container?: GenericOwnedContainerRecord;
  /** Immutable completion receipt for the atomic plan continuation effect. */
  effectTodoId?: number; effectPayloadHash?: string;
  result?: WorkspaceConsumerResult; createdAt: number; updatedAt: number; releasedAt?: number;
}
export interface WorkspaceConsumerReservation extends WorkspaceConsumerToken {
  kind: WorkspaceConsumerKind; expectedSourceState: "retained" | "released";
  planId?: number; planVersion?: number; planSha256?: string; storageRoot: string; at: number;
  projectCapacity: number; hostCapacity: number; activeProjectRuns: number; activeHostRuns: number;
}
export interface WorkspaceConsumerCursor { updatedAt: number; id: string }
