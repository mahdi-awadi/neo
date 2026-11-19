/**
 * W8 production composition (ADR-0109, ADR-0120 amendment 4): the `MainWorkspaceDeps` the queue's `attachWorkspace`
 * takes, built from W8's own pieces only (no second implementation):
 * - checkout: `makeMainCheckout` with a per-folder canonical lock (W8's operation lock keyed by folder), the canonical
 *   hook reader (`makeCanonicalHookReader`), the private container run (`makeMainCheckExecutor` on the explicit,
 *   freshly validated local Docker endpoint and the project's digest-pinned check image) and an import approval;
 * - `createWorkspaceOperationLock`, and `reconcileResources` through `reconcileWorkspaceContainer`;
 * - `changedLines`: W8's private numstat (`createMainWorkspaceGit(...).numstat`) in the sealed executor, never host
 *   Git on a worker-written tree.
 *
 * Fail closed where no production producer exists yet:
 * - import approval returns none (no persisted, revision-bound gate producer is composed), so a result is never
 *   imported into the canonical checkout; the private branch is retained for the operator;
 * - the executor has no commit authorization (no security clearance producer), so a private commit refuses;
 * - `capacity` is zero: only the queue's live `admission` recheck may reserve a workspace.
 * The daemon builds this only when some project has `parallelSlots` > 1 (restart-gated, as `attachWorkspace` is once).
 */
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Ledger } from "./ledger";
import { changedLinesOf } from "./best-of-n-queue";
import { makeCanonicalHookReader, makeMainCheckout } from "./main-checkout";
import { makeMainCheckExecutor, makeMainContainerController, validateLocalDockerEndpoint, type ExecutorPathReader, type MainCheckExecutorOptions,
  type MainContainerOperation, type MainExecutorDeps, type ContainerResult } from "./main-check-executor";
import { createMainWorkspaceGit } from "./main-workspace-git";
import { createWorkspaceOperationLock, reconcileWorkspaceContainer, type WorkspaceContainerController, type WorkspaceOperationLease, type ResourceReason } from "./main-workspace-resources";
import type { MainWorkspaceDeps, WorkspaceReason } from "./main-workspace";
import type { MainWorkspace, WorkspaceResourceAttempt } from "./main-workspace-types";
import type { ParallelCfg } from "./parallel-cfg";
import { runCommand } from "./run-command";
import type { VerifyCfg } from "./verify-cfg";

export interface ComposeMainWorkspaceInput {
  ledger: Ledger;
  /** The same object the queue admission holds (`attachWorkspace` refuses a foreign one). */
  cfg: ParallelCfg;
  verifyCfg(): VerifyCfg;
  now(): number;
  pathFacts: ExecutorPathReader;
  attention(workspace: MainWorkspace | WorkspaceResourceAttempt, reason: WorkspaceReason | ResourceReason): void | Promise<void>;
  run?: typeof runCommand;
  /** Test seam only (`MainExecutorDeps.lifetime`): the container lifetime of one operation. */
  lifetime?: MainExecutorDeps["lifetime"];
}
export interface ComposedMainWorkspace {
  deps: MainWorkspaceDeps;
  /** Lines added plus deleted in the attempt's private checkout against its base. Throws when not measurable. */
  changedLines(workspace: MainWorkspace): Promise<number>;
}

export function composeMainWorkspace(input: ComposeMainWorkspaceInput): ComposedMainWorkspace | undefined {
  const { ledger, cfg, now } = input;
  const { localDockerHost, ownedRoot, gitBinary, dockerBinary, dockerConfigDir, gitHome } = cfg;
  if (!localDockerHost || !ownedRoot || !gitBinary || !dockerBinary || !dockerConfigDir || !gitHome) return undefined;
  const run = input.run ?? runCommand;
  const lock = createWorkspaceOperationLock();
  // The canonical project lock is W8's own keyed lock, keyed by a stable number per canonical folder.
  const folderLock = createWorkspaceOperationLock(), folderKeys = new Map<string, number>();
  const canonicalLock = { run: <T>(folder: string, work: () => Promise<T>) => {
    let key = folderKeys.get(folder);
    if (key === undefined) folderKeys.set(folder, key = folderKeys.size + 1);
    return folderLock.run(key, work);
  } };
  const hooks = makeCanonicalHookReader({ gitBinary, canonicalGitHome: gitHome, maxOutputChars: cfg.maxOutputChars, controlTimeoutMs: cfg.controlTimeoutMs }, run);
  const resourceAttention = (attempt: WorkspaceResourceAttempt, reason: ResourceReason) => input.attention(attempt, reason);
  const attemptOf = (w: MainWorkspace): WorkspaceResourceAttempt => ({ rootTodoId: w.rootTodoId, currentTodoId: w.currentTodoId, generation: w.generation, expectedOrderId: w.orderId ?? null });

  async function executorOptions(w: MainWorkspace): Promise<MainCheckExecutorOptions> {
    const endpoint = await validateLocalDockerEndpoint(localDockerHost, [w.projectFolder, ownedRoot!], input.pathFacts);
    if ("error" in endpoint) throw Error("local executor unavailable");
    // The check image is the project's: the project of the todo that owns the attempt, in that same folder.
    const todo = ledger.todoById(w.currentTodoId), project = todo?.folder === w.projectFolder ? todo.project : undefined;
    const image = project !== undefined && Object.hasOwn(cfg.checkImages, project) ? cfg.checkImages[project] : undefined;
    if (!image) throw Error("check image unavailable");
    return { endpoint, dockerBinary: dockerBinary!, dockerConfigDir: dockerConfigDir!, projectFolder: w.projectFolder, ownedRoot: ownedRoot!,
      checkout: w.path, scratch: checkout.paths(w.projectFolder, w.rootTodoId).scratch, image, resources: cfg.checkResources,
      ...(cfg.containerIdentity ? { containerIdentity: cfg.containerIdentity } : {}),
      attempt: attemptOf(w), revision: w.baseSha, ports: w.ports, maxBundleBytes: cfg.maxBundleBytes,
      maxOutputChars: cfg.maxOutputChars, controlTimeoutMs: cfg.controlTimeoutMs };
  }
  const resourceDeps = { ledger, lock, operationId: () => randomUUID().replace(/-/g, ""), now, attention: resourceAttention };
  async function privateRun(w: MainWorkspace, operation: MainContainerOperation, lease?: WorkspaceOperationLease): Promise<ContainerResult> {
    const executor = makeMainCheckExecutor(await executorOptions(w), { pathFacts: input.pathFacts, run, resourceDeps, ...(input.lifetime ? { lifetime: input.lifetime } : {}) });
    return executor.runOperation(operation, lease);
  }
  const checkout = makeMainCheckout({ ownedRoot, gitBinary, maxBundleBytes: cfg.maxBundleBytes, maxOutputChars: cfg.maxOutputChars, controlTimeoutMs: cfg.controlTimeoutMs }, {
    ledger, lock, canonicalLock, now, run,
    readCanonicalHooks: (w) => hooks(w.projectFolder),
    privateRun,
    // No revision-bound gate producer is composed: nothing is approved, so nothing is imported (fail closed).
    approveImport: async () => undefined,
  });
  // An unreachable executor is never removal proof: inspection throws, so a recorded container is quarantined.
  const unreachable: WorkspaceContainerController<MainContainerOperation, ContainerResult> = {
    create: async () => { throw Error("executor unavailable"); }, start: async () => { throw Error("executor unavailable"); },
    wait: async () => { throw Error("executor unavailable"); }, inspect: async () => { throw Error("executor unavailable"); },
    remove: async () => { throw Error("executor unavailable"); },
  };
  const deps: MainWorkspaceDeps = {
    ledger, checkout, lock, cfg, now,
    capacity: { project: 0, host: 0, activeProjectRuns: 0, activeHostRuns: 0 },
    async reconcileResources(attempt) {
      const w = ledger.mainWorkspaceForTodo(attempt.currentTodoId);
      let controller = unreachable;
      if (w?.container) try { controller = makeMainContainerController(await executorOptions(w), { pathFacts: input.pathFacts, run }); } catch { /* unreachable */ }
      return reconcileWorkspaceContainer(attempt, { ...resourceDeps, controller });
    },
    attention: (w, reason) => input.attention(w, reason),
  };
  async function changedLines(given: MainWorkspace): Promise<number> {
    const w = ledger.mainWorkspaceForTodo(given.currentTodoId);
    if (!w || w.rootTodoId !== given.rootTodoId || w.generation !== given.generation || w.path !== given.path) throw Error("workspace attempt changed");
    const scratchRoot = checkout.paths(w.projectFolder, w.rootTodoId).scratch;
    const git = createMainWorkspaceGit({
      attempt: attemptOf(w), path: w.path, scratchRoot, canonicalRepoKey: w.projectFolder, cfg: input.verifyCfg(), lock,
      isCurrent: (a) => { const now = ledger.mainWorkspaceForTodo(a.currentTodoId); return !!now && now.rootTodoId === a.rootTodoId && now.generation === a.generation; },
      runOperation: (operation, lease) => privateRun(w, operation, lease),
      async writePatch(patch) { const path = join(scratchRoot, `patch-${randomUUID()}`); await writeFile(path, patch, { flag: "wx", mode: 0o600 }); return { path, cleanup: () => rm(path) }; },
    });
    return changedLinesOf(await git.numstat(w.path, w.baseSha));
  }
  return { deps, changedLines };
}
