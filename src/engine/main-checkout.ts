// W8 private checkout adapter. Host Git sees only canonical/engine-owned repositories and bounded
// bundles; every Git operation that opens the private checkout crosses the isolated executor.
import { allocateNeutralSdkDirectory, makeMainCheckoutStorage, exportPinnedCanonicalSource, preflightCanonicalRepository, isSha, within, absolute, exists, directory, empty, ordinaryFile } from "./main-checkout-storage";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Ledger } from "./ledger";
import type { BoundWorkspaceAttempt, MainWorkspace, WorkspaceAttempt } from "./main-workspace-types";
import type { MainContainerOperation, ContainerResult } from "./main-check-executor";
import { sealLease, type WorkspaceOperationLock, type WorkspaceOperationLease } from "./main-workspace-resources";
import { runCommand, type RunCommandResult } from "./run-command";

export interface MainWorkspacePaths {
  engineRoot: string; checkout: string; scratch: string; control: string; sdkRoot: string;
}
export interface CanonicalHookFacts { directory: string; configurationIdentity: string }
export interface CanonicalProjectLock { run<T>(projectFolder: string, work: () => Promise<T>): Promise<T> }
export interface MainImportApproval {
  headSha: string; baseSha: string; verification: "pass"; hooks: "passed";
  security: { status: "complete" | "incomplete"; blocking: false }; policyIdentity: string; canonicalHooks: CanonicalHookFacts;
}
export type CheckoutInspection = { kind: "ready"; headSha: string; dirty: boolean }
  | { kind: "empty" | "absent" | "foreign" | "unavailable" };
export type MainImportResult = { ok: true; headSha: string } | { ok: false; reason: string };
export type CheckoutRetirement = { kind: "removed" | "retained" | "unavailable" };
export interface MainCheckout {
  paths(projectFolder: string, rootTodoId: number): MainWorkspacePaths;
  source(projectFolder: string): Promise<{ branch: string; sha: string } | { error: string }>;
  prepare(workspace: MainWorkspace): Promise<CheckoutInspection>;
  inspect(workspace: MainWorkspace, lease?: WorkspaceOperationLease): Promise<CheckoutInspection>;
  recoveryDisposition(workspace: MainWorkspace): Promise<"retained" | "released" | undefined>;
  importResult(attempt: BoundWorkspaceAttempt, expectedHead: string): Promise<MainImportResult>;
  recoverImport(attempt: BoundWorkspaceAttempt): Promise<MainImportResult>;
  remove(workspace: MainWorkspace, expectedHead: string, settle: (disposition: "released" | "retained") => boolean): Promise<CheckoutRetirement>;
  /** Remove a finalized attempt that was never imported (a best-of-N loser, ADR-0120). Nothing lands. Optional: a
   *  checkout without it keeps the loser retained for the operator. */
  discard?(workspace: MainWorkspace, settle: (disposition: "released") => boolean): Promise<CheckoutRetirement>;
  createSdkCwd(workspace: MainWorkspace, role: "lead" | "planner" | "reviewer" | "implementer"): Promise<string>;
}
export interface MainCheckoutOptions {
  ownedRoot: string; gitBinary: string; maxBundleBytes: number; maxObjectEntries?:number; maxOutputChars: number; controlTimeoutMs: number;
}
export interface MainCheckoutDurabilityEvent {
  kind: "file_sync" | "publish" | "directory_sync" | "directory_create";
  phase: "before" | "after"; path: string; target?: string;
}
export interface MainCheckoutDeps {
  ledger: Pick<Ledger, "mainWorkspaceForTodo" | "beginWorkspaceImport" | "completeWorkspaceImport" | "setMainWorkspace" | "readTodoAttemptFinalization" | "hasNonterminalWorkspacePlan">;
  lock: WorkspaceOperationLock;
  canonicalLock: CanonicalProjectLock;
  /** Fresh trusted resolution of nonsecret local/global configured hook facts. */
  readCanonicalHooks(workspace: MainWorkspace): Promise<CanonicalHookFacts | undefined>;
  privateRun(workspace: MainWorkspace, operation: MainContainerOperation, lease?: WorkspaceOperationLease): Promise<ContainerResult>;
  /** Consumes already persisted, revision-bound gates. It must not start a nested code operation. */
  approveImport(attempt: BoundWorkspaceAttempt, headSha: string): Promise<MainImportApproval | undefined>;
  run?: typeof runCommand;
  now(): number;
  /** Engine fault-injection seam; no worker/tool can supply it. */
  afterRefUpdate?(): void;
  /** Engine-only observation/fault injection. It may deny an operation, never replace actual sync. */
  onDurabilityEvent?(event: MainCheckoutDurabilityEvent): void | Promise<void>;
}
interface Retirement { rootTodoId: number; currentTodoId: number; generation: number; orderId: string; headSha: string }
interface Ownership { version: 1; rootTodoId: number; projectFolder: string; path: string; branch: string; baseSha: string }
function sameAttempt(workspace: MainWorkspace | undefined, expected: MainWorkspace): workspace is MainWorkspace {
  return !!workspace && workspace.rootTodoId === expected.rootTodoId && workspace.currentTodoId === expected.currentTodoId
    && workspace.generation === expected.generation && workspace.orderId === expected.orderId && workspace.path === expected.path
    && workspace.projectFolder === expected.projectFolder && workspace.branch === expected.branch && workspace.baseSha === expected.baseSha;
}
function bound(workspace: MainWorkspace | undefined, attempt: BoundWorkspaceAttempt): workspace is MainWorkspace {
  return !!workspace && workspace.rootTodoId === attempt.workspace.rootTodoId && workspace.currentTodoId === attempt.todoId
    && attempt.todoId === attempt.workspace.currentTodoId && workspace.generation === attempt.workspace.generation && workspace.orderId === attempt.orderId;
}

/** Resolve only nonsecret hook routing facts. Git config lookup does not run hooks/helpers; no
 * whole global configuration is copied, returned or printed. Callers supply trusted engine HOME. */
export function makeCanonicalHookReader(options: {
  gitBinary: string; canonicalGitHome: string; maxOutputChars: number; controlTimeoutMs: number;
}, execute: typeof runCommand = runCommand): (projectFolder: string) => Promise<CanonicalHookFacts | undefined> {
  const cfg = { ...options };
  if (!absolute(cfg.gitBinary) || !absolute(cfg.canonicalGitHome) || !Number.isSafeInteger(cfg.maxOutputChars) || cfg.maxOutputChars < 1
    || !Number.isSafeInteger(cfg.controlTimeoutMs) || cfg.controlTimeoutMs < 0) throw new Error("invalid canonical hook reader");
  return async projectFolder => {
    try {
      if (!absolute(projectFolder)) return undefined;
      const read = async (args: string[]) => {
        const out = await execute([cfg.gitBinary, "--no-optional-locks", "-C", projectFolder, ...args], {
          cwd: projectFolder, timeoutMs: cfg.controlTimeoutMs, maxOutputChars: cfg.maxOutputChars, replaceEnv: true,
          env: { PATH: dirname(cfg.gitBinary), HOME: cfg.canonicalGitHome, LANG: "C", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
        });
        if (out.spawnError || out.timedOut || out.truncated || (out.exit !== 0 && out.exit !== 1)) throw new Error("canonical hook facts unavailable");
        return out;
      };
      const origins = await read(["config", "--show-origin", "--get-all", "core.hooksPath"]);
      const configured = await read(["config", "--path", "--get", "core.hooksPath"]);
      const common = await read(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (common.exit !== 0 || !absolute(common.stdout.trim()) || /[\0\r\n]/.test(configured.stdout.trim())) return undefined;
      const requested = configured.exit === 0 ? resolve(projectFolder, configured.stdout.trim()) : join(common.stdout.trim(), "hooks");
      const directory = await exists(requested) ? await realpath(requested) : join(await realpath(dirname(requested)), basename(requested));
      if (!absolute(directory)) return undefined;
      const configurationIdentity = createHash("sha256").update(JSON.stringify({ origins: origins.stdout, configured: configured.stdout, common: common.stdout.trim(), directory })).digest("hex");
      return { directory, configurationIdentity };
    } catch { return undefined; }
  };
}

export function makeMainCheckout(input: MainCheckoutOptions, deps: MainCheckoutDeps): MainCheckout {
  const options = { ...input };
  if (!absolute(options.ownedRoot) || options.ownedRoot === sep || !absolute(options.gitBinary)
    || (options.maxObjectEntries!==undefined && (!Number.isSafeInteger(options.maxObjectEntries)||options.maxObjectEntries<1))
    || !Number.isSafeInteger(options.maxBundleBytes) || options.maxBundleBytes < 1
    || !Number.isSafeInteger(options.maxOutputChars) || options.maxOutputChars < 1
    || !Number.isSafeInteger(options.controlTimeoutMs) || options.controlTimeoutMs < 0) throw new Error("invalid checkout configuration");
  const execute = deps.run ?? runCommand;
  const engineRoot = join(options.ownedRoot, "main");
  const home = join(engineRoot, "git-home"), template = join(engineRoot, "empty-template");
  const neutralDirectories=new Set<string>();
  function paths(projectFolder: string, rootTodoId: number): MainWorkspacePaths {
    if (!absolute(projectFolder) || !Number.isSafeInteger(rootTodoId) || rootTodoId < 1
      || within(projectFolder, options.ownedRoot) || within(options.ownedRoot, projectFolder)) throw new Error("invalid checkout identity");
    const projectKey = createHash("sha256").update(projectFolder).digest("hex");
    return { engineRoot, checkout: join(engineRoot, "checkouts", projectKey, String(rootTodoId)),
      scratch: join(engineRoot, "scratch", projectKey, String(rootTodoId)),
      control: join(engineRoot, "control", projectKey, String(rootTodoId)),
      sdkRoot: join(engineRoot, "sdk", projectKey, String(rootTodoId)) };
  }
  const storage = makeMainCheckoutStorage(options, deps);
  const {ensureDirectory,publishDurableExclusive,publishJson} = storage;
  async function initialize(): Promise<void> {
    await ensureDirectory(engineRoot); await ensureDirectory(home); await ensureDirectory(template);
    if (!await empty(home) || !await empty(template)) throw new Error("trusted Git directory is not empty");
  }
  async function git(folder: string, args: string[], actualHooksPath?: string): Promise<RunCommandResult> {
    await initialize();
    if(within(options.ownedRoot,folder)){if(!neutralDirectories.has(folder))throw Error("unregistered neutral Git directory");await directory(folder);}
    else await preflightCanonicalRepository(folder,options.ownedRoot,{controlTimeoutMs:options.controlTimeoutMs,maxMetadataBytes:options.maxOutputChars,maxObjectEntries:options.maxObjectEntries,maxPathBytes:options.maxBundleBytes},{gitBinary:options.gitBinary,neutralCwd:engineRoot,gitHome:home,run:execute});
    if (!absolute(folder) || ["checkouts", "scratch", "sdk"].some(part => within(join(engineRoot, part), folder))) throw new Error("invalid trusted Git path");
    const output = await execute([options.gitBinary, "--no-optional-locks",
      ...(actualHooksPath ? ["-c", `core.hooksPath=${actualHooksPath}`] : []),
      "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-C", folder, ...args], {
      cwd: engineRoot, timeoutMs: options.controlTimeoutMs, maxOutputChars: options.maxOutputChars,
      replaceEnv: true, env: { PATH: dirname(options.gitBinary), HOME: home, LANG: "C", GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "file" },
    });
    if (output.truncated || output.timedOut || output.spawnError) throw new Error("trusted Git unavailable");
    return output;
  }
  async function checkedGit(folder: string, args: string[], actualHooksPath?: string): Promise<string> {
    const out = await git(folder, args, actualHooksPath); if (out.exit !== 0) throw new Error("trusted Git operation failed"); return out.stdout.trim();
  }
  function current(workspace: MainWorkspace): MainWorkspace {
    const fresh = deps.ledger.mainWorkspaceForTodo(workspace.currentTodoId);
    if (!sameAttempt(fresh, workspace)) throw new Error("stale workspace attempt");
    return fresh;
  }
  function identity(workspace: MainWorkspace): Ownership {
    return { version: 1, rootTodoId: workspace.rootTodoId, projectFolder: workspace.projectFolder,
      path: workspace.path, branch: workspace.branch, baseSha: workspace.baseSha };
  }
  async function ownership(workspace: MainWorkspace, create = false): Promise<MainWorkspacePaths> {
    const p = paths(workspace.projectFolder, workspace.rootTodoId);
    if (workspace.path !== p.checkout || workspace.branch !== `neo/todo-${workspace.rootTodoId}` || !isSha(workspace.baseSha)) throw new Error("workspace identity mismatch");
    await initialize(); await ensureDirectory(dirname(p.control));
    const marker = join(p.control, "owner.json");
    if (!await exists(marker)) {
      if (!create || await exists(p.checkout) || await exists(p.scratch)) throw new Error("foreign workspace path");
    }
    await publishJson(marker, JSON.stringify(identity(workspace)), create);
    await directory(p.control);
    return p;
  }
  async function metadata(workspace: MainWorkspace): Promise<"absent" | "empty" | "git"> {
    const p = await ownership(workspace);
    if (!await exists(p.checkout)) return "absent";
    await directory(p.checkout);
    if (await empty(p.checkout)) return "empty";
    const gitDir = join(p.checkout, ".git"); await directory(gitDir);
    await directory(join(gitDir, "objects")); await directory(join(gitDir, "objects", "info"));
    await ordinaryFile(join(gitDir, "config"), options.maxOutputChars);
    if (await exists(join(gitDir, "commondir")) || await exists(join(gitDir, "objects", "info", "alternates"))) throw new Error("shared private metadata");
    return "git";
  }
  function retirement(workspace: MainWorkspace, headSha: string): Retirement {
    if (!workspace.orderId) throw new Error("unbound cleanup receipt");
    return { rootTodoId: workspace.rootTodoId, currentTodoId: workspace.currentTodoId,
      generation: workspace.generation, orderId: workspace.orderId, headSha };
  }
  function retirementPath(workspace: MainWorkspace, p: MainWorkspacePaths): string {
    const order = createHash("sha256").update(workspace.orderId ?? "").digest("hex");
    return join(p.control, `retire-${workspace.generation}-${order}.json`);
  }
  async function retirementProven(workspace: MainWorkspace, p: MainWorkspacePaths): Promise<boolean> {
    if (!workspace.orderId || !workspace.importedSha) return false;
    const attempt = { todoId: workspace.currentTodoId, orderId: workspace.orderId, workspace };
    if (deps.ledger.readTodoAttemptFinalization(attempt) !== "complete") return false;
    const path = retirementPath(workspace, p);
    await publishJson(path, JSON.stringify(retirement(workspace, workspace.importedSha)), false);
    return await canonicalRef(workspace) === workspace.importedSha;
  }
  async function runPrivate(workspace: MainWorkspace, operation: MainContainerOperation, lease?: WorkspaceOperationLease): Promise<ContainerResult> {
    current(workspace);
    const result = await deps.privateRun(workspace, operation, lease);
    current(workspace);
    if (result.exit !== 0 || result.spawnError || result.truncated || result.timedOut) throw new Error("private Git unavailable");
    return result;
  }
  async function inspect(workspace: MainWorkspace, lease?: WorkspaceOperationLease): Promise<CheckoutInspection> {
    try {
      current(workspace);
      const layout = await metadata(workspace);
      if (layout !== "git") return { kind: layout };
    } catch { return { kind: "foreign" }; }
    try {
      const branch = (await runPrivate(workspace, { kind: "git", request: { kind: "branch" } }, lease)).stdout.trim();
      const head = (await runPrivate(workspace, { kind: "git", request: { kind: "head" } }, lease)).stdout.trim();
      if (branch !== workspace.branch || !isSha(head)) return { kind: "foreign" };
      await runPrivate(workspace, { kind: "git", request: { kind: "ancestor", base: workspace.baseSha, head } }, lease);
      const dirty = (await runPrivate(workspace, { kind: "git", request: { kind: "dirty" } }, lease)).stdout.length > 0;
      return { kind: "ready", headSha: head, dirty };
    } catch { return { kind: "unavailable" }; }
  }
  async function canonicalRef(workspace: MainWorkspace): Promise<string | null> {
    const out = await git(workspace.projectFolder, ["rev-parse", "--verify", `refs/heads/${workspace.branch}`]);
    if (out.exit === 1 || out.exit === 128) return null;
    if (out.exit !== 0 || !isSha(out.stdout.trim())) throw new Error("owned canonical ref unavailable");
    return out.stdout.trim();
  }
  async function approval(attempt: BoundWorkspaceAttempt, workspace: MainWorkspace, headSha: string): Promise<MainImportApproval> {
    const gate = await deps.approveImport(attempt, headSha);
    if (!gate || gate.headSha !== headSha || gate.baseSha !== workspace.baseSha || gate.verification !== "pass"
      || gate.hooks !== "passed" || !gate.policyIdentity || gate.security.blocking !== false
      || !["complete", "incomplete"].includes(gate.security.status) || !gate.canonicalHooks
      || !absolute(gate.canonicalHooks.directory) || !/^[a-f0-9]{64}$/.test(gate.canonicalHooks.configurationIdentity)) throw new Error("required import gates unavailable");
    return gate;
  }
  async function checkCanonicalHooks(workspace: MainWorkspace, expected: CanonicalHookFacts): Promise<string> {
    const fresh = await deps.readCanonicalHooks(workspace);
    if (!fresh || fresh.configurationIdentity !== expected.configurationIdentity || fresh.directory !== expected.directory
      || !absolute(fresh.directory) || within(engineRoot, fresh.directory)) throw new Error("canonical hook configuration changed");
    const root = await exists(fresh.directory) ? fresh.directory : dirname(fresh.directory);
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root || (info.mode & 0o022) !== 0
      || (info.uid !== 0 && info.uid !== process.getuid?.())) throw new Error("untrusted canonical hook directory");
    // A canonical reference hook may contain project code. It cannot run on the host or be
    // suppressed; a supported confined reference-hook route is required if one is configured.
    if (await exists(join(fresh.directory, "reference-transaction"))) throw new Error("canonical reference hook requires confined execution");
    return fresh.directory;
  }
  async function freezeBundle(source:string,target:string):Promise<void> {await storage.freezeBundle(source,target,options.maxBundleBytes);}
  async function exportPinnedSource(workspace: MainWorkspace, p: MainWorkspacePaths, target:string, revision = workspace.baseSha):Promise<void> {
    await exportPinnedCanonicalSource({ projectFolder:workspace.projectFolder, revision, ...(workspace.importedSha ? {baseRevision:workspace.baseSha} : {}), control:p.control,engineRoot:options.ownedRoot,template,maxBundleBytes:options.maxBundleBytes,maxObjectEntries:options.maxObjectEntries,controlTimeoutMs:options.controlTimeoutMs,maxMetadataBytes:options.maxOutputChars,gitBinary:options.gitBinary,neutralCwd:engineRoot,gitHome:home,run:execute,neutralDirectory:(path,active)=>{if(active)neutralDirectories.add(path);else neutralDirectories.delete(path);} },target,checkedGit);
  }
  async function verifyBundle(workspace: MainWorkspace, bundle: string, next: string, p: MainWorkspacePaths): Promise<void> {
    await ordinaryFile(bundle, options.maxBundleBytes);
    const quarantine = await mkdtemp(join(p.control, "quarantine-"));
    neutralDirectories.add(quarantine);
    try {
      await checkedGit(quarantine, ["init", "--bare", `--template=${template}`, ...(next.length === 64 ? ["--object-format=sha256"] : [])]);
      const heads = await checkedGit(quarantine, ["bundle", "list-heads", bundle]);
      if (heads !== `${next} refs/heads/${workspace.branch}`) throw new Error("unexpected bundle refs");
      await checkedGit(quarantine, ["bundle", "verify", bundle]);
      await checkedGit(quarantine, ["bundle", "unbundle", bundle]);
      await checkedGit(quarantine, ["update-ref", `refs/heads/${workspace.branch}`, next]);
      await checkedGit(quarantine, ["cat-file", "-e", `${next}^{commit}`]);
      await checkedGit(quarantine, ["merge-base", "--is-ancestor", workspace.baseSha, next]);
      await checkedGit(quarantine, ["fsck", "--strict", "--no-reflogs"]);
    } finally {try{await rm(quarantine, { recursive: true, force: true });}finally{neutralDirectories.delete(quarantine);}}
  }
  function quarantine(workspace: MainWorkspace): void {
    const fresh = deps.ledger.mainWorkspaceForTodo(workspace.currentTodoId);
    if (sameAttempt(fresh, workspace) && fresh.orderId) deps.ledger.setMainWorkspace({ todoId: fresh.currentTodoId, orderId: fresh.orderId, workspace: fresh }, fresh.state, { state: "quarantined", updatedAt: deps.now() });
  }
  async function finishImport(attempt: BoundWorkspaceAttempt, workspace: MainWorkspace, next: string, bundle: string, p: MainWorkspacePaths, gates: MainImportApproval): Promise<MainImportResult> {
    const actualHooks = await checkCanonicalHooks(workspace, gates.canonicalHooks);
    const before = await canonicalRef(workspace);
    if (workspace.pendingImportSha) {
      if (workspace.pendingImportSha !== next) throw new Error("pending import mismatch");
      if (before === next) {
        if (!deps.ledger.completeWorkspaceImport(attempt, next, deps.now())) throw new Error("stale import completion");
        return { ok: true, headSha: next };
      }
    }
    if (before !== (workspace.importedSha ?? null)) { quarantine(workspace); throw new Error("owned ref moved"); }
    await publishDurableExclusive(bundle, { allowCreate: false, limit: options.maxBundleBytes,
      async write() { throw new Error("existing frozen bundle required"); },
      validate: path => verifyBundle(workspace, path, next, p),
    });
    if (!deps.ledger.beginWorkspaceImport(attempt, workspace.importedSha ?? null, next, deps.now())) throw new Error("stale import journal");
    // These plumbing commands execute no project hooks. Required private commit hooks and trusted
    // security gates have already been proven for this exact SHA above; they are not bypassed here.
    await checkedGit(workspace.projectFolder, ["bundle", "unbundle", bundle]);
    current(workspace);
    const old = workspace.importedSha ?? "0".repeat(next.length);
    await checkedGit(workspace.projectFolder, ["update-ref", "--no-deref", `refs/heads/${workspace.branch}`, next, old], actualHooks);
    deps.afterRefUpdate?.();
    if (!deps.ledger.completeWorkspaceImport(attempt, next, deps.now())) throw new Error("stale import completion");
    return { ok: true, headSha: next };
  }
  return {
    paths,
    async source(projectFolder) {
      try {
        paths(projectFolder, 1);
        if (await realpath(projectFolder) !== projectFolder) throw new Error("canonical project alias");
        const branch = await checkedGit(projectFolder, ["symbolic-ref", "--short", "HEAD"]);
        const sha = await checkedGit(projectFolder, ["rev-parse", "--verify", "HEAD"]);
        if (!branch || !isSha(sha)) throw new Error("canonical base unavailable");
        return { branch, sha };
      } catch { return { error: "canonical_base_unavailable" }; }
    },
    async prepare(workspace) {
      let ownedLayout = false;
      try {
        current(workspace);
        const p = await ownership(workspace, true);
        const layout = await metadata(workspace);
        if (layout === "git") return inspect(workspace);
        if (layout !== "absent" && layout !== "empty") return { kind: "foreign" };
        ownedLayout = true;
        await ensureDirectory(p.checkout); await ensureDirectory(p.scratch);
        const source = join(p.scratch, `source-${randomUUID()}.bundle`);
        // A released imported checkout resumes B, while baseSha A remains its evidence baseline.
        // The exact engine-owned canonical ref proves B; a missing/moved ref never rebuilds A.
        const revision = workspace.importedSha ?? workspace.baseSha;
        if (workspace.importedSha && await canonicalRef(workspace) !== revision) throw new Error("imported source moved");
        await exportPinnedSource(workspace, p, source, revision);
        current(workspace);
        if (workspace.importedSha && await canonicalRef(workspace) !== revision) throw new Error("imported source changed");
        await runPrivate(workspace, { kind: "bootstrap", sourceBundle: source, baseSha: revision, branch: workspace.branch });
        return inspect(workspace);
      } catch { return { kind: ownedLayout ? "unavailable" : "foreign" }; }
    },
    inspect,
    async recoveryDisposition(workspace) {
      try {
        current(workspace);
        // A reservation can crash before its first filesystem effect. Only an unbound attempt
        // with both data roots absent may establish its intended ownership marker now.
        if (!workspace.orderId) await ownership(workspace, true);
        const layout = await metadata(workspace);
        if (layout !== "absent") return "retained";
        if (!workspace.orderId) return "released";
        const p = await ownership(workspace);
        return await retirementProven(workspace, p) ? "released" : undefined;
      } catch { return undefined; }
    },
    async importResult(attempt, expectedHead) {
      try {
        let workspace = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
        if (!bound(workspace, attempt) || workspace.state !== "finalizing" || !isSha(expectedHead) || workspace.container) throw new Error("import attempt unavailable");
        const p = await ownership(workspace); const gates = await approval(attempt, workspace, expectedHead); current(workspace);
        if (workspace.pendingImportSha) return this.recoverImport(attempt);
        const frozen = join(p.control, `result-${expectedHead}.bundle`);
        if (!await exists(frozen)) {
          const output = join(p.scratch, `result-${randomUUID()}.bundle`);
          await runPrivate(workspace, { kind: "export", branch: workspace.branch, expectedSha: expectedHead, outputBundle: output });
          await freezeBundle(output, frozen);
        }
        return await deps.canonicalLock.run(workspace.projectFolder, () => deps.lock.run(workspace!.rootTodoId, async () => {
          workspace = current(workspace!);
          if (workspace.state !== "finalizing" || workspace.container) throw new Error("import no longer quiescent");
          return finishImport(attempt, workspace, expectedHead, frozen, p, gates);
        }));
      } catch { return { ok: false, reason: "workspace_import_unavailable" }; }
    },
    async recoverImport(attempt) {
      try {
        const workspace = deps.ledger.mainWorkspaceForTodo(attempt.todoId);
        if (!bound(workspace, attempt) || !workspace.pendingImportSha || workspace.container
          || !["finalizing", "quarantined"].includes(workspace.state)) throw new Error("pending import unavailable");
        const p = await ownership(workspace), next = workspace.pendingImportSha;
        const gates = await approval(attempt, workspace, next);
        return await deps.canonicalLock.run(workspace.projectFolder, () => deps.lock.run(workspace.rootTodoId, async () => {
          current(workspace);
          return finishImport(attempt, workspace, next, join(p.control, `result-${next}.bundle`), p, gates);
        }));
      } catch { return { ok: false, reason: "workspace_import_recovery_unavailable" }; }
    },
    async remove(workspace, expectedHead, settle) {
      try {
        return await deps.canonicalLock.run(workspace.projectFolder, () => deps.lock.withLease(workspace.rootTodoId, async lease => {
          let fresh = current(workspace);
          const finalized = () => !!fresh.orderId && deps.ledger.readTodoAttemptFinalization({ todoId: fresh.currentTodoId, orderId: fresh.orderId, workspace: fresh }) === "complete";
          if (fresh.state !== "finalizing" || !fresh.orderId || fresh.container || fresh.pendingImportSha
            || fresh.importedSha !== expectedHead || !finalized()) return { kind: "unavailable" };
          // Only these sequential, fully awaited trusted inspector calls receive the capability.
          // Ordinary file/container writers remain queued behind this same root lock.
          const facts = await inspect(fresh, lease);
          await sealLease(deps.lock, fresh.rootTodoId, lease);
          // No further private/container operation is legal after the terminal seal. Remaining
          // checks use only immutable ownership/control data, DB facts and canonical Git reads.
          fresh = current(workspace);
          if (fresh.state !== "finalizing" || !fresh.orderId || fresh.container || fresh.pendingImportSha
            || fresh.importedSha !== expectedHead || !finalized() || facts.kind !== "ready") return { kind: "unavailable" };
          if (await metadata(fresh) !== "git" || await canonicalRef(fresh) !== expectedHead) return { kind: "unavailable" };
          if (facts.dirty || facts.headSha !== expectedHead || fresh.nextTodoId !== undefined || deps.ledger.hasNonterminalWorkspacePlan(fresh.rootTodoId)) {
            fresh = current(workspace);
            if (fresh.state !== "finalizing" || fresh.container || fresh.pendingImportSha || !finalized()) return { kind: "unavailable" };
            return settle("retained") ? { kind: "retained" } : { kind: "unavailable" };
          }
          const p = await ownership(fresh), receipt = retirementPath(fresh, p);
          await publishJson(receipt, JSON.stringify(retirement(fresh, expectedHead)), true);
          fresh = current(workspace);
          if (fresh.state !== "finalizing" || fresh.container || fresh.pendingImportSha || fresh.nextTodoId !== undefined
            || fresh.importedSha !== expectedHead || !finalized() || deps.ledger.hasNonterminalWorkspacePlan(fresh.rootTodoId) || await metadata(fresh) !== "git"
            || await canonicalRef(fresh) !== expectedHead) return { kind: "unavailable" };
          current(workspace);
          await rm(fresh.path, { recursive: true });
          storage.forgetDirectory(fresh.path);
          return settle("released") ? { kind: "removed" } : { kind: "unavailable" };
        }));
      } catch { return { kind: "unavailable" }; }
    },
    async discard(workspace, settle) {
      try {
        return await deps.canonicalLock.run(workspace.projectFolder, () => deps.lock.withLease(workspace.rootTodoId, async lease => {
          // A best-of-N loser (ADR-0120 amendment 2): never imported, so the canonical repository has no ref to keep.
          const safe = (w: MainWorkspace) => w.state === "finalizing" && !!w.orderId && !w.container && !w.pendingImportSha && !w.importedSha
            && w.nextTodoId === undefined && !deps.ledger.hasNonterminalWorkspacePlan(w.rootTodoId)
            && deps.ledger.readTodoAttemptFinalization({ todoId: w.currentTodoId, orderId: w.orderId, workspace: w }) !== undefined;
          let fresh = current(workspace);
          if (!safe(fresh)) return { kind: "unavailable" };
          await sealLease(deps.lock, fresh.rootTodoId, lease);
          fresh = current(workspace);
          if (!safe(fresh) || await metadata(fresh) !== "git" || await canonicalRef(fresh) !== null) return { kind: "unavailable" };
          await rm(fresh.path, { recursive: true });
          storage.forgetDirectory(fresh.path);
          return settle("released") ? { kind: "removed" } : { kind: "unavailable" };
        }));
      } catch { return { kind: "unavailable" }; }
    },
    async createSdkCwd(workspace, role) {
      current(workspace); const p = await ownership(workspace);
      if (!["lead", "planner", "reviewer", "implementer"].includes(role)) throw new Error("invalid workspace helper role");
      await ensureDirectory(p.sdkRoot);
      return (await allocateNeutralSdkDirectory(p.sdkRoot, `${workspace.generation}-${role}-`)).path;
    },
  };
}
