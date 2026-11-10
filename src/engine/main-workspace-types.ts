// W8 main ownership and attempt identities (ADR-0109). Pure records shared by ledger and dispatch.
export type WorkspaceState = "reserved" | "running" | "finalizing" | "retained" | "released" | "quarantined";
export interface WorkspaceAttempt { rootTodoId: number; currentTodoId: number; generation: number }
/** Canonical attempts are order-bound; worktree attempts additionally compare durable generation. */
export interface TodoAttempt { todoId: number; orderId: string; workspace?: WorkspaceAttempt }
export type FinalizationResult = "complete" | "unavailable" | "not_required";
export interface MainWorkspace {
  rootTodoId: number; currentTodoId: number; projectFolder: string;
  path: string; branch: string; baseBranch: string; baseSha: string;
  state: WorkspaceState; generation: number; nextTodoId?: number; orderId?: string;
  ports: number[]; namespace: string;
  createdAt: number; updatedAt: number;
}
/** Engine-only execution marker; never accepted from tool JSON or represented as a side lane. */
export interface MainWorkspaceExecution {
  rootTodoId: number; currentTodoId: number; generation: number; projectFolder: string;
  path: string; branch: string; baseSha: string; env: Record<string, string>;
}
