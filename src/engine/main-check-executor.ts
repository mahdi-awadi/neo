// W8: fixed, explicitly local Docker authority for private-checkout code and Git. This module
// exposes engine dependencies, never a worker raw-command tool. Factories perform no I/O.
import { lstat, opendir, realpath, readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { isContainerIdentity, isLocalDockerHost, readParallelCfg, type CheckResourcesCfg, type ContainerIdentityCfg } from "./parallel-cfg";
import { runCommand, type RunCommandOpts, type RunCommandResult } from "./run-command";
import { COMMIT_LOG_FORMAT } from "./history/repo-parse";
import type { SecuritySignals } from "./review";
import type { WorkspaceConsumerToken, WorkspaceResourceAttempt } from "./main-workspace-types";
import {
  withWorkspaceContainer, workspaceContainerLabels,
  type ContainerObservation, type MainWorkspaceResourceDeps, type WorkspaceContainerController,
  type WorkspaceContainerIdentity, type WorkspaceContainerRun, type WorkspaceOperationLease,
} from "./main-workspace-resources";

import { consumerContainerIdentity, consumerContainerLabels, sameConsumerToken, validConsumerToken, withConsumerContainer, type ConsumerContainerIdentity, type ConsumerResourceDeps } from "./main-workspace-consumer-resources";

export type ConsumerExecutorPurpose = { kind: "source-read"; sourcePath: string } | { kind: "checkout"; checkoutPath: string };
export interface ConsumerCheckExecutorOptions extends Omit<MainCheckExecutorOptions, "attempt" | "checkout" | "commitIdentity"> {
  consumer: WorkspaceConsumerToken;
  /** Engine-proved original baseline, available only to checkout consumers. */
  baselineRevision?: string;
  purpose: ConsumerExecutorPurpose;
}
type ExecutorOwner = { kind: "workspace"; attempt: WorkspaceResourceAttempt } | { kind: "consumer"; token: WorkspaceConsumerToken; purpose: ConsumerExecutorPurpose; baselineRevision?: string };
type InternalExecutorOptions = Omit<MainCheckExecutorOptions, "attempt"> & { owner: ExecutorOwner };
type ExecutorContainerIdentity = WorkspaceContainerIdentity | ConsumerContainerIdentity;
const ownerRoot = (owner: ExecutorOwner) => owner.kind === "workspace" ? owner.attempt.rootTodoId : owner.token.rootTodoId;
const ownerTodo = (owner: ExecutorOwner) => owner.kind === "workspace" ? owner.attempt.currentTodoId : owner.token.requestedTodoId;
const identityLabels = (identity: ExecutorContainerIdentity) => "scope" in identity ? consumerContainerLabels(identity) : workspaceContainerLabels(identity);

const endpointBrand: unique symbol = Symbol("validated local Docker endpoint");
export interface ValidatedLocalDockerEndpoint {
  readonly uri: string;
  readonly socket: string;
  readonly [endpointBrand]: true;
}
export interface ExecutorPathFacts {
  realPath: string;
  kind: "socket" | "directory" | "file" | "symlink" | "other";
  ownerTrusted: boolean;
  workerWritable: boolean;
  empty?: boolean;
  links?: number;
  size?: number;
  executable?: boolean;
}
export type ExecutorPathReader = (path: string) => Promise<ExecutorPathFacts | undefined>;
export type WorkspaceGitRequest =
  | { kind: "head"; treeKey?: string }
  | { kind: "changedPaths"; base: string }
  | { kind: "commitLog"; start: string; end: string; notPushed?: boolean }
  | { kind: "dirty"; treeKey?: string }
  | { kind: "branch"; treeKey?: string }
  | { kind: "fileInventory"; mode?: "all" | "untracked"; treeKey?: string }
  | { kind: "numstat"; base: string; treeKey?: string }
  | { kind: "diff"; base: string; head: string; paths?: string[]; full?: boolean; treeKey?: string }
  | { kind: "ancestor"; base: string; head: string; treeKey?: string }
  | { kind: "treeEntries"; revision: string; treeKey?: string }
  | { kind: "blob"; revision: string; path: string; treeKey?: string }
  | { kind: "show"; revision: string; path: string; treeKey?: string }
  | { kind: "prepareTree"; revision: string; key: string }
  | { kind: "removeTree"; key: string }
  | { kind: "applyPatch"; key: string; patchFile: string }
  | { kind: "facts"; paths?: string[]; treeKey?: string }
  | { kind: "stageIntent"; paths: string[] };
export type MainContainerOperation =
  | { kind: "bootstrap"; sourceBundle: string; baseSha: string; branch: string }
  | { kind: "check"; frozenCheck: { name: string; argv: string[]; timeoutMs?: number }; revision: string; treeKey?: string; env?: Record<string, string> }
  | { kind: "commit"; message: string; paths: string[]; expectedTree: string }
  | { kind: "export"; branch: string; expectedSha: string; outputBundle: string }
  | { kind: "git"; request: WorkspaceGitRequest };
export interface ContainerResult extends RunCommandResult {
  containerId: string;
  image: string;
}
export interface WorkspaceHookFile { path: string; content: string; executable: boolean }
export type WorkspaceHookBinding =
  | { kind: "file"; path: string }
  | { kind: "directory"; path: string; requiredFiles: readonly string[] };
export interface WorkspaceHookPlan {
  snapshotRoot: string; hooksPath: string; policyHash: string; chainComplete: true;
  files: readonly Readonly<WorkspaceHookFile>[]; bindings: Readonly<Record<string, Readonly<WorkspaceHookBinding>>>; digest: string;
}
/** The trusted canonical/policy adapter supplies the full captured chain. This pure function
 * neither reads hooks nor approves them; missing external dependencies cannot be assumed safe. */
export function freezeWorkspaceHookPlan(input: Omit<WorkspaceHookPlan, "digest" | "chainComplete" | "bindings"> & { chainComplete: boolean; bindings?: Readonly<Record<string, WorkspaceHookBinding>> }): WorkspaceHookPlan {
  if (!safeAbsolute(input.snapshotRoot) || !hookRelativePath(input.hooksPath) || !/^[a-f0-9]{64}$/.test(input.policyHash)
    || input.chainComplete !== true || !Array.isArray(input.files) || input.files.some(file => !file
      || !hookRelativePath(file.path) || typeof file.content !== "string" || typeof file.executable !== "boolean")) {
    throw new Error("complete frozen workspace hook plan required");
  }
  const files = input.files.map(file => Object.freeze({ ...file })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (new Set(files.map(file => file.path)).size !== files.length) throw new Error("duplicate frozen hook path");
  const bindings: Record<string, Readonly<WorkspaceHookBinding>> = {};
  if (input.bindings !== undefined && (!input.bindings || typeof input.bindings !== "object" || Array.isArray(input.bindings))) throw new Error("invalid frozen hook bindings");
  for (const [name, binding] of Object.entries(input.bindings ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!safeHookBindingName(name) || !binding || !hookRelativePath(binding.path)) throw new Error("unsafe frozen hook dependency binding");
    if (binding.kind === "file") {
      exactKeys(binding, ["kind", "path"]);
      if (!files.some(file => file.path === binding.path)) throw new Error("uncaptured frozen hook dependency");
      bindings[name] = Object.freeze({ ...binding });
    } else if (binding.kind === "directory") {
      exactKeys(binding, ["kind", "path", "requiredFiles"]);
      if (!Array.isArray(binding.requiredFiles) || binding.requiredFiles.length === 0 || binding.requiredFiles.some(path => !ownedPath(path)
        || !files.some(file => file.path === `${binding.path}/${path}`))) throw new Error("uncaptured frozen hook dependency directory");
      bindings[name] = Object.freeze({ ...binding, requiredFiles: Object.freeze([...new Set(binding.requiredFiles)].sort()) });
    } else throw new Error("invalid frozen hook dependency kind");
  }
  const frozen = { snapshotRoot: input.snapshotRoot, hooksPath: input.hooksPath, policyHash: input.policyHash, chainComplete: true as const, files: Object.freeze(files), bindings: Object.freeze(bindings) };
  return Object.freeze({ ...frozen, digest: digest(JSON.stringify(frozen)) });
}
export interface MainCheckExecutorOptions {
  endpoint: ValidatedLocalDockerEndpoint;
  dockerBinary: string;
  dockerConfigDir: string;
  projectFolder: string;
  ownedRoot: string;
  checkout: string;
  scratch: string;
  image: string;
  resources: CheckResourcesCfg;
  /** Optional namespace mapping; post-bootstrap ownership must still equal the engine on host. */
  containerIdentity?: ContainerIdentityCfg;
  attempt: WorkspaceResourceAttempt;
  revision: string;
  ports: readonly number[];
  maxBundleBytes: number;
  maxOutputChars: number;
  controlTimeoutMs: number;
  /** Names come from accepted engine policy; dangerous loader/credential names still refuse. */
  checkEnvNames?: ReadonlySet<string>;
  /** Explicit operator-owned configuration, never inherited from host Git or tool JSON. */
  commitIdentity?: { name: string; email: string };
  hookPlan?: WorkspaceHookPlan;
}
export interface WorkspaceCommitClearance {
  treeSha: string;
  hookPlanDigest: string;
  policyHash: string;
  /** Fresh trusted neutral-snapshot security-kit/Docker results, already filtered against the
   * accepted baseline. Private-hook stdout/warnings and exit 0 are not scanner evidence. */
  signals: SecuritySignals;
}
export interface MainContainerDeps {
  /** Engine authority, injectable for tests; absent reads the real process uid/gid, never env. */
  engineIdentity?: ContainerIdentityCfg;
  run?: typeof runCommand;
  pathFacts: ExecutorPathReader;
  readTrustedHookFile?: (path: string) => Promise<Uint8Array>;
  /** The host's trusted neutral-snapshot gate must run the established Docker-backed kit and
   * bind its fresh SecuritySignals to this tree/policy/hooks identity. An unavailable scanner
   * stays warning/incomplete in reports and cannot authorize this controlled commit. Project
   * hooks additionally run inside the commit container; their warnings never clear this gate. */
  controlFor?: (operation: MainContainerOperation) => { signal?: AbortSignal; maxOutputChars?: number } | undefined;
  authorizeCommit?: (input: { attempt: WorkspaceResourceAttempt; expectedTree: string; paths: readonly string[]; hookPlanDigest: string; policyHash: string }) => Promise<{ ok: true; clearance: WorkspaceCommitClearance } | { ok: false; reason: string }>;
}
export interface MainExecutorDeps extends MainContainerDeps {
  /** Tests may inject the existing lifetime seam. Production supplies resourceDeps below. */
  lifetime?: (operation: MainContainerOperation, lease?: WorkspaceOperationLease) => Promise<WorkspaceContainerRun<ContainerResult>>;
  resourceDeps?: Omit<MainWorkspaceResourceDeps<MainContainerOperation, ContainerResult>, "controller">;
}

function within(root: string, path: string): boolean {
  const r = relative(root, path);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}
function safeAbsolute(path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path) && resolve(path) === path
    && !/[\0\r\n,]/.test(path);
}
const sha = (value: unknown): value is string => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
const containerId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function exactKeys(value: object, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("unsupported workspace operation field");
}
function ownedPath(path: unknown): path is string {
  if (typeof path !== "string" || !path || path.startsWith("/") || /[\0\r\n\\]/.test(path)) return false;
  return path.split("/").every(part => part !== "" && part !== "." && part !== ".." && part !== ".git");
}
function hookRelativePath(path: unknown): path is string {
  if (typeof path !== "string" || path.split("/").some(part => /^\.env(?:\.|$)/i.test(part))) return false;
  if (path === ".git/hooks" || (typeof path === "string" && path.startsWith(".git/hooks/") && ownedPath(path.slice(".git/hooks/".length)))) return true;
  return ownedPath(path) && !path.split("/").some(part => /^\.env(?:\.|$)/i.test(part));
}
const digest = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const CONTAINER_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
// Keep fixed identity/routing names unavailable to hook dependencies. The construction-time
// collision check below also protects newly added fixed keys until this inventory is updated.
const ENGINE_ENV_NAMES = new Set([
  "PATH", "LANG", "LANGUAGE", "HOME", "TMPDIR", "PORT", "NEO_PORTS", "NEO_TODO_ID", "NEO_WORKSPACE_ID",
  "COMPOSE_PROJECT_NAME", "CI", "NEO_VERIFY", "NEO_ENV", "NEO_SOURCE", "NEO_WORK_CLASS",
]);
function safeHookBindingName(name: string): boolean {
  return /^[A-Z_][A-Z0-9_]*$/.test(name)
    && !ENGINE_ENV_NAMES.has(name)
    && !/^(?:LC_|NEO_(?:ORDER|TODO|WORKSPACE|VERIFY|PROJECT|TRACE|PARENT)(?:_|$))/.test(name)
    && !/^(?:PATH|HOME|TMPDIR|TMP|TEMP|USER|SHELL|ENV|IFS|CDPATH|FPATH|PS4|PROMPT_COMMAND|ZDOTDIR|GCONV_PATH|BASH_ENV|SHELLOPTS|BASHOPTS|NODE_OPTIONS|NODE_PATH|BUN_OPTIONS|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|PERL5LIB|PERL5OPT|RUBYOPT|RUBYLIB|LUA_PATH|LUA_CPATH|CLASSPATH|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS)$/.test(name)
    && !/^(?:LD_|DYLD_|GIT_)/.test(name)
    && !/(?:DOCKER|SSH|PROXY|SOCKET|TOKEN|SECRET|PASS|AUTH|CREDENTIAL|KEY)/.test(name);
}
/** The fixed shell wrapper uses exec with positional arguments. A leading-dash first argument
 * is shell option syntax, not an executable (notably exec -- may succeed without running one).
 * A real file with such a basename remains addressable as ./-name or an absolute path. */
function commandArgv(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && typeof value[0] === "string" && value[0].length > 0
    && !value[0].startsWith("-") && value.every(arg => typeof arg === "string" && !arg.includes("\0"));
}
function positive(value: number): boolean { return Number.isSafeInteger(value) && value > 0; }
function timeout(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Default fact adapter reads metadata only. No file, Git config, environment secret or socket is
 * opened. The policy names every worker-writable root; Unix ownership alone is not containment. */
export function makeExecutorPathReader(policy: {
  workerWritableRoots: readonly string[];
  trustedUids: ReadonlySet<number>;
  trustedGids: ReadonlySet<number>;
}): ExecutorPathReader {
  async function emptyDirectory(path: string): Promise<boolean> {
    const directory = await opendir(path);
    try { return await directory.read() === null; }
    finally { await directory.close(); }
  }
  return async path => {
    try {
      const info = await lstat(path);
      const actual = await realpath(path);
      const ownerTrusted = policy.trustedUids.has(info.uid);
      const writableOther = (info.mode & 0o002) !== 0;
      const writableUntrustedGroup = (info.mode & 0o020) !== 0 && !policy.trustedGids.has(info.gid);
      const workerWritable = writableOther || writableUntrustedGroup
        || policy.workerWritableRoots.some(root => within(resolve(root), actual));
      const kind = info.isSymbolicLink() ? "symlink" : info.isSocket() ? "socket"
        : info.isDirectory() ? "directory" : info.isFile() ? "file" : "other";
      return {
        realPath: actual, kind, ownerTrusted, workerWritable,
        ...(kind === "directory" ? { empty: await emptyDirectory(path) } : {}),
        links: info.nlink, size: info.size, executable: (info.mode & 0o111) !== 0,
      };
    } catch { return undefined; }
  };
}

/** Pure URI parsing is shared with configuration. Validation proves real, locally owned socket
 * facts through the engine adapter; an unavailable/mutable/foreign socket is never accepted. */
export async function validateLocalDockerEndpoint(
  raw: unknown,
  forbiddenRoots: readonly string[],
  facts: ExecutorPathReader,
): Promise<ValidatedLocalDockerEndpoint | { error: string }> {
  if (!isLocalDockerHost(raw)) return { error: "explicit local Docker endpoint required" };
  const socket = raw.slice("unix://".length);
  const observed = await facts(socket);
  if (!observed || observed.kind !== "socket" || !observed.ownerTrusted || observed.workerWritable
    || !safeAbsolute(observed.realPath) || forbiddenRoots.some(root => within(resolve(root), observed.realPath))) {
    return { error: "local Docker endpoint ownership unavailable" };
  }
  return { uri: `unix://${observed.realPath}`, socket: observed.realPath, [endpointBrand]: true };
}

function validateConsumerOperation(purpose: ConsumerExecutorPurpose, revision: string, operation: MainContainerOperation, baselineRevision?: string): void {
  if (!operation || typeof operation !== "object") throw new Error("invalid consumer operation");
  const sourceRead = purpose.kind === "source-read";
  const allowedRevision = (value: string) => value === revision || (!sourceRead && value === baselineRevision);
  if (operation.kind === "commit" || (!sourceRead && operation.kind === "export")) throw new Error("consumer publication refused");
  if (sourceRead && !(operation.kind === "export" || (operation.kind === "git" && operation.request
    && !["prepareTree", "removeTree", "applyPatch", "stageIntent"].includes(operation.request.kind)
    && (!("treeKey" in operation.request) || operation.request.treeKey === undefined)))) throw new Error("source reader operation refused");
  if (operation.kind === "check" && !allowedRevision(operation.revision)) throw new Error("consumer check revision changed");
  if (operation.kind === "bootstrap" && operation.baseSha !== revision) throw new Error("consumer bootstrap revision changed");
  if (operation.kind === "export" && operation.expectedSha !== revision) throw new Error("consumer export revision changed");
  if (operation.kind === "git" && operation.request.kind === "prepareTree" && !allowedRevision(operation.request.revision)) throw new Error("consumer tree revision changed");
  if (operation.kind === "git" && operation.request.kind === "stageIntent") throw new Error("consumer staging refused");
}
interface PreparedCommand { argv: string[]; timeoutMs?: number; signal?: AbortSignal; maxOutputChars?: number }
function internalOptionsSnapshot(input: InternalExecutorOptions): InternalExecutorOptions {
  if (input.hookPlan && freezeWorkspaceHookPlan(input.hookPlan).digest !== input.hookPlan.digest) throw new Error("frozen hook plan identity changed");
  const owner: ExecutorOwner = input.owner.kind === "workspace" ? { kind: "workspace", attempt: { ...input.owner.attempt } }
    : { kind: "consumer", token: { ...input.owner.token }, purpose: { ...input.owner.purpose }, baselineRevision: input.owner.baselineRevision };
  const sourceRead = owner.kind === "consumer" && owner.purpose.kind === "source-read";
  const o = { ...input, owner, resources: { ...input.resources }, ports: [...input.ports], checkEnvNames: new Set(input.checkEnvNames),
    ...(input.commitIdentity ? { commitIdentity: { ...input.commitIdentity } } : {}),
    ...(input.hookPlan ? { hookPlan: freezeWorkspaceHookPlan(input.hookPlan) } : {}),
    ...(input.containerIdentity ? { containerIdentity: { ...input.containerIdentity } } : {}) };
  if (![o.dockerBinary, o.dockerConfigDir, o.projectFolder, o.ownedRoot, o.checkout, o.scratch].every(safeAbsolute)
    || !isLocalDockerHost(o.endpoint?.uri) || o.endpoint.socket !== o.endpoint.uri.slice("unix://".length)
    || (!sourceRead && !within(o.ownedRoot, o.checkout)) || !within(o.ownedRoot, o.scratch)
    || (sourceRead && (within(o.ownedRoot, o.checkout) || within(o.checkout, o.ownedRoot)))
    || o.checkout === o.ownedRoot || o.scratch === o.ownedRoot
    || within(o.checkout, o.scratch) || within(o.scratch, o.checkout)
    || within(o.projectFolder, o.checkout) || within(o.checkout, o.projectFolder)
    || within(o.projectFolder, o.scratch) || within(o.scratch, o.projectFolder)
    || within(o.ownedRoot, o.dockerConfigDir) || within(o.projectFolder, o.dockerConfigDir)
    || (o.commitIdentity !== undefined && (typeof o.commitIdentity.name !== "string" || !o.commitIdentity.name.trim()
      || /[\0\r\n<>]/.test(o.commitIdentity.name) || typeof o.commitIdentity.email !== "string"
      || !/^[^\s<>@]+@[^\s<>@]+$/.test(o.commitIdentity.email)))
    || (o.containerIdentity !== undefined && !isContainerIdentity(o.containerIdentity))
    || !sha(o.revision) || !positive(o.maxBundleBytes) || !positive(o.maxOutputChars) || !timeout(o.controlTimeoutMs)
    || !positive(o.resources.memoryMb) || !positive(o.resources.pids) || !positive(o.resources.tmpMb)
    || !Number.isFinite(o.resources.cpus) || o.resources.cpus <= 0 || o.resources.cpus > Number.MAX_SAFE_INTEGER
    || o.ports.length === 0 || o.ports.some((port, i) => !Number.isInteger(port) || port < 1024 || port > 65535 || port !== o.ports[0]! + i)
    || (owner.kind === "workspace" ? ![owner.attempt.rootTodoId, owner.attempt.currentTodoId, owner.attempt.generation].every(positive)
      || !(owner.attempt.expectedOrderId === null || (typeof owner.attempt.expectedOrderId === "string" && owner.attempt.expectedOrderId.length > 0))
      : !validConsumerToken(owner.token) || (owner.purpose.kind !== "source-read" && owner.purpose.kind !== "checkout"))
    || readParallelCfg({ checkImages: { workspace: o.image } }, () => {}).checkImages.workspace !== o.image) {
    throw new Error("invalid main executor configuration");
  }
  return o;
}

function optionsSnapshot(input: MainCheckExecutorOptions): MainCheckExecutorOptions {
  const { owner, ...common } = internalOptionsSnapshot({ ...input, owner: { kind: "workspace", attempt: input.attempt } });
  if (owner.kind !== "workspace") throw new Error("invalid workspace owner");
  return { ...common, attempt: owner.attempt };
}
function consumerOptionsSnapshot(input: ConsumerCheckExecutorOptions): InternalExecutorOptions {
  if (!input.purpose || (input.purpose.kind !== "source-read" && input.purpose.kind !== "checkout")) throw new Error("invalid consumer purpose");
  if (input.baselineRevision !== undefined && (input.purpose.kind !== "checkout" || !sha(input.baselineRevision))) throw new Error("invalid consumer baseline revision");
  exactKeys(input.purpose, input.purpose.kind === "source-read" ? ["kind", "sourcePath"] : ["kind", "checkoutPath"]);
  if ("attempt" in input || "checkout" in input || "commitIdentity" in input) throw new Error("invalid consumer owner options");
  return internalOptionsSnapshot({ ...input, checkout: input.purpose.kind === "source-read" ? input.purpose.sourcePath : input.purpose.checkoutPath,
    owner: { kind: "consumer", token: input.consumer, purpose: input.purpose, baselineRevision: input.baselineRevision } });
}
/** The one local image a `docker image inspect -- <image>` output names, when it carries exactly that digest
 *  reference; else undefined. Shared by the executor and the launch probe (never a pull). */
export function localImageInspection(stdout: string, image: string): unknown[] | undefined {
  let images: unknown;
  try { images = JSON.parse(stdout); } catch { return undefined; }
  return Array.isArray(images) && images.length === 1 && (images[0] as { RepoDigests?: unknown[] } | null)?.RepoDigests?.includes(image) ? images : undefined;
}
export function makeMainContainerController(options: MainCheckExecutorOptions, deps: MainContainerDeps): WorkspaceContainerController<MainContainerOperation, ContainerResult> {
  return makeOwnedContainerController({ ...options, owner: { kind: "workspace", attempt: options.attempt } }, deps);
}
export function makeConsumerContainerController(options: ConsumerCheckExecutorOptions, deps: MainContainerDeps): WorkspaceContainerController<MainContainerOperation, ContainerResult, ConsumerContainerIdentity> {
  return makeOwnedContainerController(consumerOptionsSnapshot(options), deps);
}
function makeOwnedContainerController<Identity extends ExecutorContainerIdentity>(options: InternalExecutorOptions, deps: MainContainerDeps): WorkspaceContainerController<MainContainerOperation, ContainerResult, Identity> {
  const o = internalOptionsSnapshot(options);
  const rootTodoId = ownerRoot(o.owner);
  const sourceRead = o.owner.kind === "consumer" && o.owner.purpose.kind === "source-read";
  const defaultIdentity = deps.engineIdentity ?? (typeof process.getuid === "function" && typeof process.getgid === "function"
    ? { uid: process.getuid(), gid: process.getgid() } : undefined);
  if (!isContainerIdentity(defaultIdentity)) throw new Error("engine uid/gid unavailable");
  const executionIdentity = { ...(o.containerIdentity ?? defaultIdentity) };
  const execute = deps.run ?? runCommand;
  const running = new Map<string, PreparedCommand>();
  const prefix = [o.dockerBinary, "--host", o.endpoint.uri, "--config", o.dockerConfigDir];
  const hostEnv = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: o.dockerConfigDir, DOCKER_CONFIG: o.dockerConfigDir };

  function validateIdentity(identity: ExecutorContainerIdentity): void {
    if (!identifier(identity.opId) || identity.opId.length > 64) throw new Error("container operation identity mismatch");
    if (o.owner.kind === "consumer") {
      if (!("scope" in identity) || identity.scope !== "workspace-consumer" || !sameConsumerToken(identity.consumer, o.owner.token)
        || identity.name !== consumerContainerIdentity(o.owner.token, identity.opId).name) throw new Error("consumer container identity mismatch");
    } else {
      const attempt = o.owner.attempt;
      if ("scope" in identity || identity.rootTodoId !== attempt.rootTodoId || identity.currentTodoId !== attempt.currentTodoId
        || identity.generation !== attempt.generation || identity.expectedOrderId !== attempt.expectedOrderId
        || identity.name !== `neo-main-${identity.rootTodoId}-${identity.generation}-${identity.opId}`) throw new Error("workspace container identity mismatch");
    }
  }
  async function trustedControlPlane(): Promise<void> {
    const endpoint = await validateLocalDockerEndpoint(o.endpoint.uri, [o.projectFolder, o.ownedRoot], deps.pathFacts);
    if ("error" in endpoint || endpoint.uri !== o.endpoint.uri) throw new Error("local Docker endpoint unavailable");
    for (const [path, kind] of [[o.dockerConfigDir, "directory"], [o.dockerBinary, "file"]] as const) {
      const fact = await deps.pathFacts(path);
      if (!fact || fact.realPath !== path || fact.kind !== kind || !fact.ownerTrusted
        || ((path === o.dockerConfigDir || path === o.dockerBinary) && fact.workerWritable)
        || (path === o.dockerConfigDir && fact.empty !== true)
        || (path === o.dockerBinary && (fact.links !== 1 || fact.executable !== true))) {
        throw new Error("workspace executor path ownership unavailable");
      }
    }
  }
  async function trustedMounts(): Promise<void> {
    for (const path of [o.checkout, o.scratch]) {
      const fact = await deps.pathFacts(path);
      if (!fact || fact.realPath !== path || fact.kind !== "directory" || !fact.ownerTrusted) throw new Error("workspace mount ownership unavailable");
    }
    // A prepared main checkout must have independent metadata. Bootstrap's empty target is allowed;
    // a linked .git file, alternates or a common-dir indirection is never silently reused.
    const metadata = await deps.pathFacts(`${o.checkout}/.git`);
    if (metadata && (metadata.kind !== "directory" || metadata.realPath !== `${o.checkout}/.git` || !metadata.ownerTrusted)) {
      throw new Error("workspace checkout metadata is not independent");
    }
    if (await deps.pathFacts(`${o.checkout}/.git/commondir`) || await deps.pathFacts(`${o.checkout}/.git/objects/info/alternates`)) {
      throw new Error("workspace checkout metadata is shared");
    }
  }
  async function trustedHooks(): Promise<string[]> {
    const plan = o.hookPlan;
    if (!plan || within(o.ownedRoot, plan.snapshotRoot) || within(o.projectFolder, plan.snapshotRoot)
      || within(o.dockerConfigDir, plan.snapshotRoot)) throw new Error("trusted frozen hook snapshot required");
    const root = await deps.pathFacts(plan.snapshotRoot);
    if (!root || root.kind !== "directory" || root.realPath !== plan.snapshotRoot || !root.ownerTrusted || root.workerWritable) throw new Error("hook snapshot ownership unavailable");
    const mounts: string[] = [];
    let bytes = 0;
    for (const file of plan.files) {
      const path = `${plan.snapshotRoot}/${file.path}`;
      const fact = await deps.pathFacts(path);
      bytes += Buffer.byteLength(file.content);
      if (bytes > o.maxBundleBytes || !fact || fact.kind !== "file" || fact.realPath !== path || !fact.ownerTrusted || fact.workerWritable
        || fact.links !== 1 || fact.size !== Buffer.byteLength(file.content) || fact.executable !== file.executable) throw new Error("frozen hook file ownership unavailable");
      const actual = await (deps.readTrustedHookFile ?? readFile)(path);
      if (actual.byteLength !== fact.size || digest(actual) !== digest(file.content)) throw new Error("frozen hook content changed");
      mounts.push("--mount", `type=bind,src=${path},dst=/neo-hook-source/${file.path},readonly`);
    }
    for (const binding of Object.values(plan.bindings)) {
      const path = `${plan.snapshotRoot}/${binding.path}`;
      const fact = await deps.pathFacts(path);
      if (!fact || fact.realPath !== path || fact.kind !== binding.kind || !fact.ownerTrusted || fact.workerWritable) throw new Error("frozen dependency binding ownership unavailable");
    }
    return mounts;
  }
  async function cli(args: string[], opts: Partial<RunCommandOpts> = {}): Promise<RunCommandResult> {
    await trustedControlPlane();
    return execute([...prefix, ...args], {
      cwd: o.dockerConfigDir, timeoutMs: o.controlTimeoutMs, maxOutputChars: o.maxOutputChars,
      ...opts, env: { ...hostEnv }, replaceEnv: true,
    });
  }
  function owned(observation: ContainerObservation, identity: ExecutorContainerIdentity, expected?: string): observation is Extract<ContainerObservation, { kind: "present" }> {
    return observation.kind === "present" && containerId(observation.id)
      && (expected === undefined || observation.id === expected) && observation.name === identity.name
      && Object.entries(identityLabels(identity)).every(([key, value]) => observation.labels[key] === value);
  }
  async function inspect(identity: ExecutorContainerIdentity, id?: string): Promise<ContainerObservation> {
    try {
      validateIdentity(identity);
      if (id !== undefined && !containerId(id)) return { kind: "unknown" };
      const filter = id ? `id=${id}` : `name=^/${identity.name}$`;
      const listed = await cli(["container", "ls", "--all", "--no-trunc", "--filter", filter, "--format", "{{.ID}}"]);
      if (listed.exit !== 0 || listed.truncated || listed.timedOut) return { kind: "unknown" };
      const ids = listed.stdout.trim().split(/\s+/).filter(Boolean);
      if (ids.length === 0) return { kind: "absent" };
      if (ids.length !== 1 || !containerId(ids[0]) || (id !== undefined && ids[0] !== id)) return { kind: "unknown" };
      const read = await cli(["container", "inspect", ids[0]]);
      if (read.exit !== 0 || read.truncated || read.timedOut) return { kind: "unknown" };
      const rows: unknown = JSON.parse(read.stdout);
      if (!Array.isArray(rows) || rows.length !== 1) return { kind: "unknown" };
      const row = rows[0] as { Id?: unknown; Name?: unknown; Config?: { Labels?: unknown }; State?: { Status?: unknown } };
      const state = row.State?.Status;
      const labels = row.Config?.Labels;
      if (!containerId(row.Id) || row.Id !== ids[0] || typeof row.Name !== "string"
        || !labels || typeof labels !== "object" || Array.isArray(labels)
        || !Object.values(labels).every(value => typeof value === "string")
        || !["created", "running", "exited", "dead"].includes(String(state))) return { kind: "unknown" };
      return { kind: "present", id: row.Id, name: row.Name.replace(/^\//, ""), labels: labels as Record<string, string>, state: state as "created" | "running" | "exited" | "dead" };
    } catch { return { kind: "unknown" }; }
  }
  async function assertOwned(id: string, identity: ExecutorContainerIdentity): Promise<Extract<ContainerObservation, { kind: "present" }>> {
    validateIdentity(identity);
    const observed = await inspect(identity, id);
    if (!owned(observed, identity, id)) throw new Error("workspace container ownership unavailable");
    return observed;
  }
  function treePath(key?: string): string {
    if (key === undefined) return "/workspace";
    if (!identifier(key)) throw new Error("invalid workspace scratch key");
    return `/scratch/trees/${key}`;
  }
  function scratchPath(path: string): string {
    if (!safeAbsolute(path) || !within(o.scratch, path) || path === o.scratch) throw new Error("unowned workspace scratch path");
    return `/scratch/${relative(o.scratch, path).split(sep).join("/")}`;
  }
  async function inputFile(path: string, limit = o.maxBundleBytes): Promise<string> {
    const mapped = scratchPath(path);
    const fact = await deps.pathFacts(path);
    if (!fact || fact.kind !== "file" || fact.realPath !== path || !fact.ownerTrusted || fact.links !== 1
      || !Number.isSafeInteger(fact.size) || fact.size! < 0 || fact.size! > limit) throw new Error("workspace operation input unavailable");
    return mapped;
  }
  // Facts must not run repository-chosen helpers or refresh the index. Mutating operations keep
  // their ordinary Git calls (including real hooks); only explicit engine reads use this helper.
  const readGit = 'neo_git_read() { GIT_NO_LAZY_FETCH=1 command git --no-optional-locks --no-pager -c core.fsmonitor=false -c core.untrackedCache=false -c diff.autoRefreshIndex=false "$@"; }; ';
  // Config lookup is data-only and runs in the exact target cwd. Never print driver values or
  // parser diagnostics, and never reinterpret commands: any clean/process entry is unsupported
  // for facts, including empty entries. Actual stage/commit operations keep their real filters.
  const filterGuard = String.raw`neo_git_filter_guard() {
    if neo_git_read config --get-regexp '^filter\..*\.(clean|process)$' >/dev/null 2>&1; then
      printf '%s\n' 'workspace_git_filters_unsupported' >&2
      return 1
    else
      result="$?"
      if test "$result" -eq 1; then return 0; fi
      printf '%s\n' 'workspace_git_configuration_unavailable' >&2
      return 1
    fi
  }; `;
  // Compare complete index endpoints against literal requested names. Disabling rename
  // folding includes both source and destination; NUL records preserve every Git filename.
  // The fixed executor image must supply sort/comm with NUL support; absence fails closed.
  const indexGuard = String.raw`neo_git_index_guard() (
    guard_dir="$(mktemp -d /tmp/neo-index-intent.XXXXXXXX)" || exit 1
    trap 'rm -rf -- "$guard_dir"' EXIT HUP INT TERM
    neo_git_read -C /workspace diff --cached --name-only --no-renames --no-ext-diff --no-textconv --ignore-submodules=none -z > "$guard_dir/index" || exit 1
    printf '%s\0' "$@" > "$guard_dir/requested" || exit 1
    LC_ALL=C sort -z -u "$guard_dir/index" > "$guard_dir/index-sorted" || exit 1
    LC_ALL=C sort -z -u "$guard_dir/requested" > "$guard_dir/requested-sorted" || exit 1
    LC_ALL=C comm -z -23 "$guard_dir/index-sorted" "$guard_dir/requested-sorted" > "$guard_dir/extra" || exit 1
    if test -s "$guard_dir/extra"; then
      printf '%s\n' 'workspace_unrequested_index_changes' >&2
      exit 1
    fi
  ); `;
  // Deleted index entries have already been staged and cannot be passed back to `git add`.
  // Prove such an absent endpoint belonged to HEAD; truly missing requests still refuse.
  const stagePaths = String.raw`neo_git_stage_paths() {
    for path do
      if ! test -e "/workspace/$path" && ! test -L "/workspace/$path"; then
        entry="$(neo_git_read --literal-pathspecs -C /workspace ls-files --stage -- "$path")" || return 1
        if test -z "$entry"; then
          neo_git_read -C /workspace cat-file -e "HEAD:$path" || return 1
          continue
        fi
      fi
      git --literal-pathspecs -C /workspace add -- "$path" || return 1
    done
  }; `;
  const shell = (script: string, args: string[]): string[] => ["-eu", "-c", readGit + filterGuard + (script.includes('neo_git_stage_paths "$@"') ? indexGuard + stagePaths : "") + script, "neo-workspace", ...args];
  async function prepare(operation: MainContainerOperation): Promise<PreparedCommand> {
    if (!operation || typeof operation !== "object" || Array.isArray(operation)) throw new Error("invalid workspace operation");
    if (o.owner.kind === "consumer") validateConsumerOperation(o.owner.purpose, o.revision, operation, o.owner.kind === "consumer" ? o.owner.baselineRevision : undefined);
    switch (operation.kind) {
      case "bootstrap": {
        exactKeys(operation, ["kind", "sourceBundle", "baseSha", "branch"]);
        if (!sha(operation.baseSha) || operation.branch !== `neo/todo-${rootTodoId}`) throw new Error("invalid bootstrap identity");
        const bundle = await inputFile(operation.sourceBundle);
        const target = await deps.pathFacts(o.checkout);
        if (target?.empty !== true) throw new Error("bootstrap target must be empty");
        return { argv: shell('mkdir -p /tmp/neo-home /tmp/neo-template; git clone --no-checkout --no-hardlinks --template=/tmp/neo-template -- "$1" /workspace; git -C /workspace remote remove origin; test "$(neo_git_read -C /workspace rev-parse HEAD)" = "$2"; git -C /workspace checkout --detach "$2"; git -C /workspace switch -c "$3"; git -C /workspace config core.hooksPath "$4"', [bundle, operation.baseSha, operation.branch, `/neo-hook-source/${o.hookPlan!.hooksPath}`]) };
      }
      case "check": {
        exactKeys(operation, ["kind", "frozenCheck", "revision", "treeKey", "env"]);
        const check = operation.frozenCheck;
        if (!check || typeof check !== "object") throw new Error("missing frozen check");
        exactKeys(check, ["name", "argv", "timeoutMs", "alias", "side", "apis"]);
        if (!sha(operation.revision) || typeof check.name !== "string" || !check.name
          || !commandArgv(check.argv)
          || (check.timeoutMs !== undefined && !timeout(check.timeoutMs))) throw new Error("invalid frozen workspace check");
        const cwd = treePath(operation.treeKey);
        return { argv: shell('test "$(neo_git_read -C "$1" rev-parse HEAD)" = "$2"; cd "$1"; shift 2; exec "$@"', [cwd, operation.revision, ...check.argv]), timeoutMs: check.timeoutMs };
      }
      case "commit": {
        exactKeys(operation, ["kind", "message", "paths", "expectedTree"]);
        if (typeof operation.message !== "string" || !operation.message.trim() || operation.message.includes("\0")
          || !Array.isArray(operation.paths) || operation.paths.length === 0 || operation.paths.some(path => !ownedPath(path))
          || !sha(operation.expectedTree)) throw new Error("invalid workspace commit intent");
        if (!o.commitIdentity) throw new Error("explicit workspace Git identity required");
        if (!o.hookPlan) throw new Error("frozen workspace hook plan required");
        const gate = await deps.authorizeCommit?.({ attempt: o.owner.kind === "workspace" ? o.owner.attempt : (() => { throw new Error("consumer cannot commit"); })(), expectedTree: operation.expectedTree, paths: operation.paths, hookPlanDigest: o.hookPlan.digest, policyHash: o.hookPlan.policyHash });
        const clearance = gate?.ok === true ? gate.clearance : undefined;
        const signals = clearance?.signals;
        if (!clearance || clearance.treeSha !== operation.expectedTree || clearance.hookPlanDigest !== o.hookPlan.digest
          || clearance.policyHash !== o.hookPlan.policyHash || signals?.available !== true || signals.incomplete !== false
          || !Array.isArray(signals.findings) || signals.findings.some(finding => !finding || typeof finding.severity !== "string"
            || typeof finding.text !== "string" || ["HIGH", "CRITICAL"].includes(finding.severity.trim().toUpperCase()))) {
          throw new Error("required workspace commit gates unavailable");
        }
        return { argv: shell('message="$1"; expected="$2"; branch="$3"; hooks="$4"; shift 4; test "$(neo_git_read -C /workspace symbolic-ref --short HEAD)" = "$branch"; neo_git_index_guard "$@"; neo_git_stage_paths "$@"; neo_git_index_guard "$@"; test "$(git -C /workspace write-tree)" = "$expected"; test "$(neo_git_read -C /workspace symbolic-ref --short HEAD)" = "$branch"; git -C /workspace -c core.hooksPath="$hooks" commit -m "$message"; test "$(neo_git_read -C /workspace symbolic-ref --short HEAD)" = "$branch"; test "$(neo_git_read -C /workspace rev-parse HEAD^{tree})" = "$expected"', [operation.message, operation.expectedTree, `neo/todo-${rootTodoId}`, `/neo-hook-source/${o.hookPlan.hooksPath}`, ...operation.paths]) };
      }
      case "export": {
        exactKeys(operation, ["kind", "branch", "expectedSha", "outputBundle"]);
        if (operation.branch !== `neo/todo-${rootTodoId}` || !sha(operation.expectedSha)) throw new Error("invalid workspace export identity");
        const output = scratchPath(operation.outputBundle);
        if (await deps.pathFacts(operation.outputBundle)) throw new Error("workspace export target exists");
        return { argv: shell('test "$(neo_git_read -C /workspace rev-parse --verify "refs/heads/$1")" = "$2"; git -C /workspace bundle create "$3" "refs/heads/$1"; test "$(wc -c < "$3")" -le "$4"', [operation.branch, operation.expectedSha, output, String(o.maxBundleBytes)]) };
      }
      case "git": {
        exactKeys(operation, ["kind", "request"]);
        return { argv: await gitCommand(operation.request) };
      }
      default: throw new Error("unsupported workspace operation");
    }
  }
  async function gitCommand(request: WorkspaceGitRequest): Promise<string[]> {
    if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("invalid workspace Git request");
    const cwd = "treeKey" in request ? treePath(request.treeKey) : "/workspace";
    const git = (args: string[]) => shell('cd "$1"; shift; neo_git_filter_guard; neo_git_read "$@"', [cwd, ...args]);
    switch (request.kind) {
      case "head": exactKeys(request, ["kind", "treeKey"]); return git(["rev-parse", "--verify", "HEAD"]);
      case "changedPaths":
        exactKeys(request, ["kind", "base"]);
        if (!sha(request.base)) throw new Error("invalid changed paths revision");
        return git(["diff", "--name-only", "-z", "--relative", "--diff-filter=d", `${request.base}..HEAD`]);
      case "commitLog":
        exactKeys(request, ["kind", "start", "end", "notPushed"]);
        if (!sha(request.start) || !sha(request.end) || (request.notPushed !== undefined && typeof request.notPushed !== "boolean")) throw new Error("invalid commit log range");
        return git(["log", "--no-merges", "--name-only", "--no-ext-diff", "--no-textconv", "--no-show-signature", "--no-color", `--format=${COMMIT_LOG_FORMAT}`, `${request.start}..${request.end}`, ...(request.notPushed ? ["--not", "--remotes"] : []), "--"]);
      case "dirty": exactKeys(request, ["kind", "treeKey"]); return git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
      case "fileInventory":
        exactKeys(request, ["kind", "mode", "treeKey"]);
        if (request.mode !== undefined && request.mode !== "all" && request.mode !== "untracked") throw new Error("invalid file inventory mode");
        return git(["ls-files", ...(request.mode === "untracked" ? [] : ["--cached"]), "--others", "--exclude-standard", "-z"]);
      case "numstat":
        exactKeys(request, ["kind", "base", "treeKey"]);
        if (!sha(request.base)) throw new Error("invalid numstat revision");
        return git(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--numstat", "--summary", "-z", "--relative", request.base]);
      case "branch": exactKeys(request, ["kind", "treeKey"]); return git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
      case "ancestor":
        exactKeys(request, ["kind", "base", "head", "treeKey"]);
        if (!sha(request.base) || !sha(request.head)) throw new Error("invalid ancestry revisions");
        return git(["merge-base", "--is-ancestor", request.base, request.head]);
      case "diff": {
        exactKeys(request, ["kind", "base", "head", "paths", "full", "treeKey"]);
        if (!sha(request.base) || !sha(request.head) || (request.full !== undefined && typeof request.full !== "boolean")
          || (request.paths !== undefined && (!Array.isArray(request.paths) || request.paths.some(path => typeof path !== "string" || path.includes("\0") || path.startsWith("/") || path.split("/").includes(".."))))) throw new Error("invalid private diff");
        return git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...(request.full ? [] : ["-U0"]), "--binary", ...(request.full ? [request.base, request.head] : [`${request.base}...${request.head}`]), "--", ...(request.paths ?? [])]);
      }
      case "treeEntries":
        exactKeys(request, ["kind", "revision", "treeKey"]);
        if (!sha(request.revision)) throw new Error("invalid private tree revision");
        return git(["ls-tree", "-r", "-z", "--full-tree", request.revision]);
      case "blob":
        exactKeys(request, ["kind", "revision", "path", "treeKey"]);
        if (!sha(request.revision) || !ownedPath(request.path)) throw new Error("invalid private blob");
        // ls-tree must succeed before an empty result means absent. A failed/truncated read
        // never supplies absence evidence; callers additionally reject truncated results.
        return shell('cd "$1"; neo_git_filter_guard; blob_dir="$(mktemp -d /tmp/neo-blob.XXXXXXXX)"; trap \'rm -rf -- "$blob_dir"\' EXIT HUP INT TERM; neo_git_read --literal-pathspecs ls-tree -z "$2" -- "$3" > "$blob_dir/entry"; if ! test -s "$blob_dir/entry"; then printf "absent\\0"; exit 0; fi; test "$(neo_git_read cat-file -t "$2:$3")" = blob; printf "present\\0"; neo_git_read cat-file blob "$2:$3"', [cwd, request.revision, request.path]);
      case "show":
        exactKeys(request, ["kind", "revision", "path", "treeKey"]);
        if (!sha(request.revision) || !ownedPath(request.path)) throw new Error("invalid private show");
        return git(["show", "--no-ext-diff", "--no-textconv", "--no-show-signature", `${request.revision}:${request.path}`]);
      case "prepareTree": {
        exactKeys(request, ["kind", "revision", "key"]);
        if (!sha(request.revision)) throw new Error("invalid verification revision");
        const target = treePath(request.key);
        return shell('mkdir -p /scratch/trees; git -C /workspace worktree add --detach -- "$1" "$2"', [target, request.revision]);
      }
      case "removeTree":
        exactKeys(request, ["kind", "key"]);
        return shell('git -C /workspace worktree remove --force -- "$1"', [treePath(request.key)]);
      case "applyPatch": {
        exactKeys(request, ["kind", "key", "patchFile"]);
        const patch = await inputFile(request.patchFile);
        return shell('git -C "$1" apply --binary -- "$2"', [treePath(request.key), patch]);
      }
      case "stageIntent":
        exactKeys(request, ["kind", "paths"]);
        if (!Array.isArray(request.paths) || request.paths.length === 0 || request.paths.some(path => !ownedPath(path))) throw new Error("invalid staged paths");
        return shell('branch="$1"; shift; test "$(neo_git_read -C /workspace symbolic-ref --short HEAD)" = "$branch"; neo_git_index_guard "$@"; neo_git_stage_paths "$@"; neo_git_index_guard "$@"; git -C /workspace write-tree', [`neo/todo-${rootTodoId}`, ...request.paths]);
      case "facts":
        exactKeys(request, ["kind", "treeKey", "paths"]);
        if (request.paths !== undefined && (!Array.isArray(request.paths) || request.paths.some(path => !ownedPath(path)))) throw new Error("invalid fact paths");
        // Framing is NUL-delimited, never inferred from prose. Fingerprints are Git object hashes
        // over explicit paths; callers refresh them after every mutation, not lazy host reads.
        return shell('cd "$1"; shift; neo_git_filter_guard; root="$(neo_git_read rev-parse --show-toplevel)"; head="$(neo_git_read rev-parse HEAD)"; subject="$(neo_git_read log --no-show-signature -1 --format=\'%h %s\')"; printf "%s\\0" "$root" "$head" "$subject"; neo_git_read status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none; printf "\\0"; ignored=0; neo_git_read check-ignore -q . || ignored="$?"; test "$ignored" -le 1; printf "%s\\0" "$ignored"; for path do printf "%s\\0" "$path"; if test -f "$path"; then hash="$(neo_git_read hash-object --no-filters -- "$path")"; printf "%s\\0" "$hash"; else printf "missing\\0"; fi; done', [cwd, ...[...new Set(request.paths ?? [])].sort()]);
      default: throw new Error("unsupported workspace Git request");
    }
  }
  function containerEnv(operation: MainContainerOperation, inheritedNames: readonly string[]): string[] {
    const values: Record<string, string> = {
      PATH: operation.kind === "check" ? `${treePath(operation.treeKey)}/node_modules/.bin:${CONTAINER_PATH}` : CONTAINER_PATH, LANG: "C.UTF-8",
      HOME: "/tmp/neo-home", TMPDIR: "/tmp", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: `/neo-hook-source/${o.hookPlan?.hooksPath ?? ".git/hooks"}`,
      PORT: String(o.ports[0]), NEO_PORTS: JSON.stringify(o.ports), NEO_TODO_ID: String(ownerTodo(o.owner)),
      NEO_WORKSPACE_ID: String(rootTodoId), COMPOSE_PROJECT_NAME: `neo-todo-${rootTodoId}`,
    };
    for (const [name, binding] of Object.entries(o.hookPlan?.bindings ?? {})) {
      if (!safeHookBindingName(name) || Object.hasOwn(values, name)) throw new Error("hook dependency cannot override engine environment");
      values[name] = `/neo-hook-source/${binding.path}`;
    }
    if (operation.kind === "commit" && o.commitIdentity) {
      values.GIT_AUTHOR_NAME = o.commitIdentity.name;
      values.GIT_COMMITTER_NAME = o.commitIdentity.name;
      values.GIT_AUTHOR_EMAIL = o.commitIdentity.email;
      values.GIT_COMMITTER_EMAIL = o.commitIdentity.email;
    }
    if (operation.kind === "check" && operation.env !== undefined) {
      if (!operation.env || typeof operation.env !== "object" || Array.isArray(operation.env)) throw new Error("invalid frozen check environment");
      for (const [key, value] of Object.entries(operation.env)) {
        if (key === "PATH" && value === values.PATH) continue;
        if ((key === "CI" || key === "NEO_VERIFY") && value === "1") { values[key] = value; continue; }
        if (!o.checkEnvNames?.has(key) || key in values || /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|KEY|DOCKER|SSH|PROXY|LD_|DYLD_|NODE_OPTIONS|BUN_OPTIONS)/i.test(key)
          || !/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== "string" || value.includes("\0")) throw new Error("unsafe frozen check environment");
        values[key] = value;
      }
    }
    for (const key of inheritedNames) {
      if (!(key in values)) values[key] = "";
    }
    return Object.entries(values).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
  }
  return {
    async create(operation, identity) {
      validateIdentity(identity);
      await trustedMounts();
      const hookMounts = sourceRead ? [] : await trustedHooks();
      const prepared = { ...await prepare(operation), ...deps.controlFor?.(operation) };
      if ((prepared.maxOutputChars !== undefined && !positive(prepared.maxOutputChars))
        || (prepared.signal !== undefined && !(prepared.signal instanceof AbortSignal))) throw new Error("invalid workspace operation control");
      // Validate check variables before any image/daemon I/O.
      containerEnv(operation, []);
      const available = await cli(["image", "inspect", "--", o.image]);
      if (available.exit !== 0 || available.truncated) throw new Error("required local check image unavailable");
      const images = localImageInspection(available.stdout, o.image);
      if (!images) throw new Error("local image digest mismatch");
      const volumes: unknown = (images[0] as { Config?: { Volumes?: unknown } }).Config?.Volumes;
      if (volumes !== undefined && volumes !== null && (typeof volumes !== "object" || Array.isArray(volumes) || Object.keys(volumes).length > 0)) throw new Error("image-declared volumes are not permitted");
      const imageEnv: unknown = (images[0] as { Config?: { Env?: unknown } }).Config?.Env ?? [];
      if (!Array.isArray(imageEnv) || imageEnv.some(item => typeof item !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(item))) throw new Error("image environment identity unavailable");
      const env = containerEnv(operation, imageEnv.map(item => (item as string).split("=", 1)[0]!));
      const created = await cli([
        "create", "--name", identity.name, `--user=${executionIdentity.uid}:${executionIdentity.gid}`,
        ...Object.entries(identityLabels(identity)).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
        "--pull=never", "--network=none", "--no-healthcheck", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--read-only",
        `--memory=${o.resources.memoryMb}m`, `--memory-swap=${o.resources.memoryMb}m`, `--cpus=${o.resources.cpus}`, `--pids-limit=${o.resources.pids}`,
        "--ipc=private", `--tmpfs=/tmp:rw,nosuid,nodev,size=${o.resources.tmpMb}m`,
        "--mount", `type=bind,src=${o.checkout},dst=/workspace${sourceRead ? ",readonly" : ""}`, "--mount", `type=bind,src=${o.scratch},dst=/scratch`,
        "--workdir=/workspace", ...hookMounts, ...env, "--entrypoint=/bin/sh", o.image, ...prepared.argv,
      ]);
      const id = created.stdout.trim();
      if (created.exit !== 0 || created.truncated || !containerId(id)) throw new Error("workspace container create unavailable");
      running.set(id, prepared);
      return inspect(identity, id);
    },
    async start(id, identity) {
      const observed = await assertOwned(id, identity);
      if (observed.state !== "created") throw new Error("workspace container already started");
      const started = await cli(["start", "--", id]);
      if (started.exit !== 0) throw new Error("workspace container start unavailable");
      return inspect(identity, id);
    },
    async wait(id, identity) {
      await assertOwned(id, identity);
      const prepared = running.get(id);
      if (!prepared) throw new Error("workspace operation context unavailable");
      const waited = await cli(["wait", "--", id], { timeoutMs: prepared.timeoutMs ?? 0, signal: prepared.signal });
      const logs = await cli(["logs", "--", id], { maxOutputChars: Math.min(o.maxOutputChars, prepared.maxOutputChars ?? o.maxOutputChars) });
      const code = waited.stdout.trim();
      return {
        exit: waited.exit === 0 && logs.exit === 0 && /^\d+$/.test(code) && Number(code) <= 255 ? Number(code) : null,
        stdout: logs.stdout, stderr: logs.stderr,
        timedOut: waited.timedOut, truncated: waited.truncated || logs.truncated,
        ...(waited.spawnError || logs.spawnError || waited.exit !== 0 || logs.exit !== 0 || !/^\d+$/.test(code) || Number(code) > 255 ? { spawnError: "workspace container result unavailable" } : {}),
        durationMs: waited.durationMs + logs.durationMs, containerId: id, image: o.image,
      };
    },
    inspect,
    async remove(id, identity) {
      const observed = await inspect(identity, id);
      if (observed.kind === "absent") return;
      if (!owned(observed, identity, id)) throw new Error("workspace container removal ownership unavailable");
      const removed = await cli(["rm", "--force", "--", id]);
      if (removed.exit !== 0) throw new Error("workspace container removal unavailable");
      running.delete(id);
    },
  };
}

export interface ConsumerExecutorDeps extends MainContainerDeps {
  lifetime?: (operation: MainContainerOperation, lease?: WorkspaceOperationLease) => Promise<WorkspaceContainerRun<ContainerResult>>;
  resourceDeps?: Omit<ConsumerResourceDeps<MainContainerOperation, ContainerResult>, "controller">;
}
export function makeMainCheckExecutor(options: MainCheckExecutorOptions, deps: MainExecutorDeps) {
  const o = optionsSnapshot(options);
  return makeExecutorFacade(o, controlFor => {
    const controller = makeMainContainerController(o, { ...deps, controlFor });
    return async (operation, lease) => deps.lifetime ? deps.lifetime(operation, lease) : deps.resourceDeps
      ? withWorkspaceContainer(o.attempt, operation, { ...deps.resourceDeps, controller }, lease) : undefined;
  });
}
export function makeConsumerCheckExecutor(options: ConsumerCheckExecutorOptions, deps: ConsumerExecutorDeps) {
  const o = consumerOptionsSnapshot(options);
  const frozenOptions: ConsumerCheckExecutorOptions = { ...options, consumer: o.owner.kind === "consumer" ? o.owner.token : options.consumer,
    purpose: o.owner.kind === "consumer" ? o.owner.purpose : options.purpose };
  return makeExecutorFacade(o, controlFor => {
    const controller = makeConsumerContainerController(frozenOptions, { ...deps, controlFor });
    return async (operation, lease) => {
      // Apply the same closed purpose gate before even a test lifetime can admit the operation.
      validateConsumerOperation(frozenOptions.purpose, o.revision, operation, o.owner.kind === "consumer" ? o.owner.baselineRevision : undefined);
      if (operation.kind === "check" && deps.resourceDeps) {
        const current = deps.resourceDeps.ledger.workspaceConsumer(frozenOptions.consumer.id);
        if (!current || !sameConsumerToken(current, frozenOptions.consumer) || current.state !== "active" || current.revision !== o.revision) {
          throw new Error("active consumer revision required for checks");
        }
      }
      return deps.lifetime ? deps.lifetime(operation, lease) : deps.resourceDeps
        ? withConsumerContainer(frozenOptions.consumer, operation, { ...deps.resourceDeps, controller }, lease) : undefined;
    };
  });
}
function makeExecutorFacade(o: Pick<MainCheckExecutorOptions, "checkout" | "scratch" | "revision">,
  bind: (controlFor: NonNullable<MainContainerDeps["controlFor"]>) => (operation: MainContainerOperation, lease?: WorkspaceOperationLease) => Promise<WorkspaceContainerRun<ContainerResult> | undefined>): {
  run: typeof runCommand;
  runOperation(operation: MainContainerOperation, lease?: WorkspaceOperationLease): Promise<ContainerResult>;
} {
  const treeRevisions = new Map<string, string>();
  const controls = new WeakMap<MainContainerOperation, { signal?: AbortSignal; maxOutputChars?: number }>();
  const lifetime = bind(operation => controls.get(operation));
  const unavailable = (): RunCommandResult => ({ exit: null, stdout: "", stderr: "", timedOut: false, truncated: false, spawnError: "workspace executor unavailable", durationMs: 0 });
  async function runOperation(operation: MainContainerOperation, lease?: WorkspaceOperationLease): Promise<ContainerResult> {
    const outcome = await lifetime(operation, lease);
    if (!outcome?.ok) throw new Error("workspace executor lifetime unavailable");
    if (operation.kind === "git" && outcome.value.exit === 0 && !outcome.value.spawnError) {
      if (operation.request.kind === "prepareTree") treeRevisions.set(operation.request.key, operation.request.revision);
      if (operation.request.kind === "removeTree") treeRevisions.delete(operation.request.key);
    }
    return outcome.value;
  }
  return {
    runOperation,
    async run(argv, opts) {
      try {
        if (!commandArgv(argv) || opts.signal?.aborted) return unavailable();
        let treeKey: string | undefined;
        if (opts.cwd !== o.checkout) {
          const trees = `${o.scratch}/trees/`;
          if (!opts.cwd.startsWith(trees)) return unavailable();
          treeKey = opts.cwd.slice(trees.length);
          if (!identifier(treeKey)) return unavailable();
        }
        const revision = treeKey === undefined ? o.revision : treeRevisions.get(treeKey);
        if (!revision) return unavailable();
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(opts.env ?? {})) {
          if (key === "PATH") {
            if (value.split(":", 1)[0] !== `${opts.cwd}/node_modules/.bin`) return unavailable();
            env.PATH = `${treeKey === undefined ? "/workspace" : `/scratch/trees/${treeKey}`}/node_modules/.bin:${CONTAINER_PATH}`;
          } else {
            env[key] = safeAbsolute(value) && within(o.checkout, value) ? `/workspace${value.slice(o.checkout.length)}`
              : safeAbsolute(value) && within(o.scratch, value) ? `/scratch${value.slice(o.scratch.length)}` : value;
          }
        }
        const operation: MainContainerOperation = { kind: "check", revision, frozenCheck: { name: "verification", argv: [...argv], ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) },
          ...(treeKey === undefined ? {} : { treeKey }), ...(opts.env === undefined ? {} : { env }) };
        controls.set(operation, { signal: opts.signal, maxOutputChars: opts.maxOutputChars });
        return await runOperation(operation);
      } catch { return unavailable(); }
    },
  };
}
