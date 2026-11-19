// W8 main ownership orchestration at the existing queue/lifecycle seam. It does not launch SDKs,
// select queue items or infer a verification result. Checkout and resource dependencies are injected.
import type { Ledger, TodoRow } from "./ledger";
import type { BoundWorkspaceAttempt, MainWorkspace, WorkspaceResourceAttempt } from "./main-workspace-types";
import type { MainCheckout } from "./main-checkout";
import type { ParallelCfg } from "./parallel-cfg";
import type { WorkspaceOperationLock } from "./main-workspace-resources";

export interface PreparedMainWorkspace extends MainWorkspace { sdkCwd: string; scratch: string }
export interface MainWorkspaceOutcome {
  success: boolean; verified: boolean; headSha?: string;
  /** A best-of-N loser (ADR-0120): never imported; removed through the checkout's `discard`, else retained. */
  discard?: true;
}
export interface MainWorkspaceDeps {
  ledger: Pick<Ledger, "mainWorkspaceForTodo" | "listMainWorkspaces" | "reserveMainWorkspace" | "setMainWorkspace"
    | "settleWorkspacePreparation" | "settleWorkspaceAttempt" | "readTodoAttemptFinalization" | "hasNonterminalWorkspacePlan">;
  checkout: MainCheckout;
  lock: WorkspaceOperationLock;
  cfg: ParallelCfg;
  /** Supplied/rechecked under the queue launch lock; existing workspace rows are counted by ledger. */
  capacity: { project: number; host: number; activeProjectRuns: number; activeHostRuns: number };
  /** Rechecked synchronously after source pinning and before reservation/filesystem effects. */
  admission?: () => MainWorkspaceDeps["capacity"] | { wait: string };
  now(): number;
  reconcileResources(attempt: WorkspaceResourceAttempt): Promise<"clear" | "quarantined">;
  attention(workspace: MainWorkspace, reason: WorkspaceReason): void | Promise<void>;
}
export type WorkspaceReason = "workspace_busy" | "workspace_capacity" | "workspace_preparation_unavailable"
  | "workspace_recovery_unavailable" | "workspace_settlement_unavailable" | "workspace_import_unavailable";

function sameOwner(workspace: MainWorkspace | undefined, expected: MainWorkspace): workspace is MainWorkspace {
  return !!workspace && workspace.rootTodoId === expected.rootTodoId && workspace.currentTodoId === expected.currentTodoId
    && workspace.generation === expected.generation && workspace.orderId === expected.orderId;
}
function activeOwnership(workspace: MainWorkspace): boolean {
  return ["reserved", "running", "finalizing", "quarantined"].includes(workspace.state);
}
function exact(workspace: MainWorkspace | undefined, attempt: BoundWorkspaceAttempt): workspace is MainWorkspace {
  return !!workspace && workspace.rootTodoId === attempt.workspace.rootTodoId && workspace.currentTodoId === attempt.todoId
    && attempt.workspace.currentTodoId === attempt.todoId && workspace.generation === attempt.workspace.generation && workspace.orderId === attempt.orderId;
}
async function notify(workspace: MainWorkspace, reason: WorkspaceReason, deps: MainWorkspaceDeps): Promise<void> {
  try { await deps.attention(workspace, reason); } catch { /* ownership facts remain the durable hold */ }
}
function quarantine(workspace: MainWorkspace, deps: MainWorkspaceDeps): void {
  const fresh = deps.ledger.mainWorkspaceForTodo(workspace.currentTodoId);
  if (!sameOwner(fresh, workspace) || !activeOwnership(fresh)) return;
  const attempt = fresh.orderId
    ? { todoId: fresh.currentTodoId, orderId: fresh.orderId, workspace: fresh }
    : fresh;
  deps.ledger.setMainWorkspace(attempt, fresh.state, { state: "quarantined", updatedAt: deps.now() });
}

export async function prepareMainWorkspace(todo: TodoRow, deps: MainWorkspaceDeps): Promise<PreparedMainWorkspace | { wait: string }> {
  let workspace: MainWorkspace | undefined;
  try {
    const old = deps.ledger.mainWorkspaceForTodo(todo.id);
    if (old && (old.currentTodoId !== todo.id || (old.state !== "retained" && old.state !== "released")
      || old.orderId || old.container || old.pendingImportSha || old.nextTodoId !== undefined)) return { wait: "workspace_busy" };
    const base = old ? { branch: old.baseBranch, sha: old.baseSha } : await deps.checkout.source(todo.folder);
    if ("error" in base) return { wait: base.error };
    const rootTodoId = old?.rootTodoId ?? todo.id;
    const paths = deps.checkout.paths(todo.folder, rootTodoId);
    if (old && (old.projectFolder !== todo.folder || old.path !== paths.checkout || old.branch !== `neo/todo-${rootTodoId}`)) return { wait: "workspace_preparation_unavailable" };
    const cfg = deps.cfg;
    if (cfg.portRange[1] - cfg.portRange[0] + 1 < cfg.portsPerSlot) return { wait: "port_range_unavailable" };
    const capacity = deps.admission?.() ?? deps.capacity;
    if ("wait" in capacity) return capacity;
    const reserved = deps.ledger.reserveMainWorkspace({ rootTodoId, currentTodoId: todo.id, projectFolder: todo.folder,
      path: paths.checkout, branch: `neo/todo-${rootTodoId}`, baseBranch: base.branch, baseSha: base.sha,
      ports: Array.from({ length: cfg.portsPerSlot }, (_, i) => cfg.portRange[0] + i), namespace: `neo-todo-${rootTodoId}`, at: deps.now(),
      projectCapacity: capacity.project, hostCapacity: capacity.host,
      activeProjectRuns: capacity.activeProjectRuns, activeHostRuns: capacity.activeHostRuns });
    if ("refused" in reserved) return { wait: "workspace_capacity" };
    workspace = reserved;
    const prepared = await deps.checkout.prepare(workspace);
    const current = deps.ledger.mainWorkspaceForTodo(todo.id);
    if (!current || current.generation !== workspace.generation || current.orderId || current.state !== "reserved" || current.container
      || prepared.kind !== "ready") throw new Error("workspace preparation unavailable");
    const sdkCwd = await deps.checkout.createSdkCwd(current, "lead");
    const after = deps.ledger.mainWorkspaceForTodo(todo.id);
    if (!after || after.currentTodoId !== todo.id || after.generation !== workspace.generation || after.state !== "reserved" || after.orderId || after.container) throw new Error("workspace preparation changed");
    return { ...after, sdkCwd, scratch: paths.scratch };
  } catch {
    if (workspace) { quarantine(workspace, deps); await notify(workspace, "workspace_preparation_unavailable", deps); }
    return { wait: "workspace_preparation_unavailable" };
  }
}

export async function settleMainWorkspace(attempt: BoundWorkspaceAttempt, outcome: MainWorkspaceOutcome, deps: MainWorkspaceDeps): Promise<void> {
  let workspace = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
  if (!exact(workspace, attempt) || !["finalizing", "quarantined"].includes(workspace.state)
    || !deps.ledger.readTodoAttemptFinalization(attempt)) return;
  try {
    if (workspace.container) {
      if (await deps.reconcileResources({ ...attempt.workspace, expectedOrderId: attempt.orderId }) !== "clear") throw new Error("resource cleanup unavailable");
      workspace = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
      if (!exact(workspace, attempt) || workspace.container) throw new Error("resource cleanup ownership changed");
    }
    if (workspace.pendingImportSha) {
      const imported = await deps.checkout.recoverImport(attempt);
      if (!imported.ok) throw new Error("pending import unavailable");
      workspace = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
      if (!exact(workspace, attempt) || workspace.pendingImportSha) throw new Error("pending import ownership changed");
    }
    // A recovered quarantine may not launch a new code container. Metadata can prove retention,
    // which preserves all work; it cannot prove a clean tree or authorize deletion/import.
    if (workspace.state === "quarantined") {
      await deps.lock.run(workspace.rootTodoId, async () => {
        const current = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
        if (!exact(current, attempt) || !deps.ledger.readTodoAttemptFinalization(attempt) || current.container || current.pendingImportSha) throw new Error("settlement no longer safe");
        const disposition = await deps.checkout.recoveryDisposition(current);
        if (!disposition || (disposition === "released" && (!current.importedSha || current.nextTodoId !== undefined || deps.ledger.readTodoAttemptFinalization(attempt) !== "complete"))
          || !deps.ledger.settleWorkspaceAttempt(attempt, disposition, deps.now())) throw new Error("quarantined checkout cannot be retired");
      });
      return;
    }
    const facts = await deps.checkout.inspect(workspace);
    workspace = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
    if (!exact(workspace, attempt) || workspace.state !== "finalizing" || workspace.container || !deps.ledger.readTodoAttemptFinalization(attempt)) throw new Error("settlement changed");
    if (facts.kind === "absent") {
      await deps.lock.run(workspace.rootTodoId, async () => {
        const current = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
        if (!exact(current, attempt) || current.state !== "finalizing" || current.container || current.pendingImportSha || current.nextTodoId !== undefined
          || !current.importedSha || deps.ledger.readTodoAttemptFinalization(attempt) !== "complete" || await deps.checkout.recoveryDisposition(current) !== "released"
          || !deps.ledger.settleWorkspaceAttempt(attempt, "released", deps.now())) throw new Error("missing checkout has no retirement proof");
      });
      return;
    }
    if (outcome.discard && facts.kind === "ready" && deps.checkout.discard) {
      const discarded = await deps.checkout.discard(workspace, disposition => {
        const fresh = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
        return exact(fresh, attempt) && fresh.state === "finalizing" && !fresh.container && !fresh.pendingImportSha && !fresh.importedSha
          && !!deps.ledger.readTodoAttemptFinalization(attempt) && deps.ledger.settleWorkspaceAttempt(attempt, disposition, deps.now());
      });
      if (discarded.kind === "unavailable") throw new Error("discard unavailable");
      return;
    }
    const removable = !outcome.discard && outcome.success && outcome.verified && deps.ledger.readTodoAttemptFinalization(attempt) === "complete"
      && !workspace.nextTodoId && !deps.ledger.hasNonterminalWorkspacePlan(workspace.rootTodoId) && facts.kind === "ready" && !facts.dirty && facts.headSha === outcome.headSha;
    if (removable) {
      const headSha = facts.headSha;
      if (workspace.importedSha !== headSha) {
        const imported = await deps.checkout.importResult(attempt, headSha);
        if (!imported.ok) { await notify(workspace, "workspace_import_unavailable", deps); throw new Error("import unavailable"); }
        workspace = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
        if (!exact(workspace, attempt) || workspace.state !== "finalizing" || workspace.importedSha !== headSha) throw new Error("import ownership changed");
      }
      const retirement = await deps.checkout.remove(workspace, headSha, disposition => {
        const fresh = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
        return exact(fresh, attempt) && fresh.state === "finalizing" && fresh.importedSha === headSha
          && !fresh.container && !fresh.pendingImportSha && deps.ledger.readTodoAttemptFinalization(attempt) === "complete"
          && deps.ledger.settleWorkspaceAttempt(attempt, disposition, deps.now());
      });
      if (retirement.kind === "unavailable") throw new Error("checkout retirement unavailable");
      return;
    }
    if (facts.kind !== "ready") throw new Error("checkout ownership unavailable");
    await deps.lock.run(workspace.rootTodoId, async () => {
      const current = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
      if (!exact(current, attempt) || current.state !== "finalizing" || current.container || current.pendingImportSha
        || !deps.ledger.readTodoAttemptFinalization(attempt) || !deps.ledger.settleWorkspaceAttempt(attempt, "retained", deps.now())) throw new Error("retention unavailable");
    });
  } catch {
    workspace = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
    if (exact(workspace, attempt)) { quarantine(workspace, deps); await notify(workspace, "workspace_settlement_unavailable", deps); }
  }
}

export async function recoverMainWorkspaces(deps: MainWorkspaceDeps): Promise<void> {
  for (const original of deps.ledger.listMainWorkspaces({ states: ["reserved", "running", "finalizing", "quarantined"] })) {
    let workspace = deps.ledger.mainWorkspaceForTodo(original.currentTodoId);
    if (!sameOwner(workspace, original) || !activeOwnership(workspace)) continue;
    try {
      if (workspace.container) {
        const state = await deps.reconcileResources({ ...workspace, expectedOrderId: workspace.orderId ?? null });
        workspace = deps.ledger.mainWorkspaceForTodo(original.currentTodoId);
        if (!sameOwner(workspace, original) || !activeOwnership(workspace)) continue;
        if (state !== "clear" || workspace.container) throw new Error("resource recovery unavailable");
      }
      if (workspace.orderId) {
        const attempt = { todoId: workspace.currentTodoId, orderId: workspace.orderId, workspace };
        if (!deps.ledger.readTodoAttemptFinalization(attempt)) throw new Error("order consumers still pending");
        // Lost process state proves no terminal tree. Metadata-only quarantine settlement
        // preserves work without starting a fresh private inspector/check container at boot.
        if (workspace.state !== "quarantined") {
          if (!deps.ledger.setMainWorkspace(attempt, workspace.state, { state: "quarantined", updatedAt: deps.now() })) throw new Error("order recovery changed");
        }
        await settleMainWorkspace(attempt, { success: false, verified: false }, deps);
        continue;
      }
      const unbound = workspace;
      await deps.lock.run(unbound.rootTodoId, async () => {
        const current = deps.ledger.mainWorkspaceForTodo(unbound.currentTodoId);
        if (!current || current.rootTodoId !== unbound.rootTodoId || current.generation !== unbound.generation
          || current.orderId || current.container || current.pendingImportSha || !["reserved", "quarantined"].includes(current.state)) throw new Error("preparation recovery changed");
        const disposition = await deps.checkout.recoveryDisposition(current);
        if (!disposition || !deps.ledger.settleWorkspacePreparation(current, current.state as "reserved" | "quarantined", disposition, deps.now())) throw new Error("preparation recovery unavailable");
      });
    } catch {
      workspace = deps.ledger.mainWorkspaceForTodo(original.currentTodoId);
      if (sameOwner(workspace, original) && activeOwnership(workspace)) { quarantine(original, deps); await notify(original, "workspace_recovery_unavailable", deps); }
    }
  }
}
