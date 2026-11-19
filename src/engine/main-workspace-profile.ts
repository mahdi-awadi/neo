// W8 sealed SDK transport. Project bytes are exposed only through the separately governed facade;
// neither native SDK tools nor ambient MCP/settings/plugins are part of this profile (ADR-0109).
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Order } from "../types";
import type { MainWorkspaceExecution } from "./main-workspace-types";
import { realSnapshotFs } from "./instruction-files";
import type { RunDeps } from "./session-runner";
import { createWorkspaceOutputArtifacts, isWorkspaceOutputArtifacts, type WorkspaceOutputArtifacts, type WorkerToolOutputHookOptions } from "./worker-tool-output";

export const MAIN_WORKSPACE_SERVER = "neo_workspace";
export type MainWorkspaceRole = "lead" | "planner" | "reviewer" | "implementer";
export interface MainWorkspaceRunBinding extends MainWorkspaceExecution {
  /** Unique engine-owned empty session directory. Never the project or private checkout. */
  sdkCwd: string;
  role: MainWorkspaceRole;
  /** Shared with the facade read handler; engine-issued handles only, scoped to this launch. */
  outputArtifacts?: WorkspaceOutputArtifacts;
}
export interface SealedReviewRunBinding {
  kind: "sealed-review"; role: "reviewer"; source: "neo"; orderId: string;
  path: string; projectFolder: string; sdkCwd: string;
  captureSession?:import("./review-captures").ReviewCaptureSession;
  view: WorkspaceReadView; outputArtifacts?: WorkspaceOutputArtifacts;
}
export type WorkspaceTransportBinding = MainWorkspaceRunBinding | SealedReviewRunBinding;
export type MainWorkspaceRunContext = WorkspaceTransportBinding & {
  outputArtifacts: WorkspaceOutputArtifacts;
  /** The engine-created in-process SDK server; never accepted from tool JSON. */
  server: unknown;
}

import { assertWorkspaceReadView, type WorkspaceReadView } from "./main-workspace-read-view";

const ROLE_TOOLS: Record<MainWorkspaceRole, readonly string[]> = {
  lead: ["workspace_read", "workspace_search", "workspace_edit", "workspace_check", "workspace_commit", "workspace_fetch", "workspace_consult", "workspace_handoff", "report", "cause", "ask_operator", "plan", "acceptance"],
  planner: ["workspace_read", "workspace_search", "workspace_fetch", "report"],
  reviewer: ["workspace_read", "workspace_search", "workspace_fetch", "report"],
  implementer: ["workspace_read", "workspace_search", "workspace_edit", "workspace_check", "report"],
};

export function workspaceToolNames(binding: Pick<MainWorkspaceRunBinding, "role"> & {kind?: "sealed-review";captureSession?:import("./review-captures").ReviewCaptureSession}): string[] {
  if (binding.kind === "sealed-review") return ["workspace_read", "workspace_search", "workspace_fetch", "review",...(binding.captureSession?["workspace_capture"]:[])].map(name => `mcp__${MAIN_WORKSPACE_SERVER}__${name}`);
  return (Object.hasOwn(ROLE_TOOLS, binding.role) ? ROLE_TOOLS[binding.role] : []).map((name) => `mcp__${MAIN_WORKSPACE_SERVER}__${name}`);
}
export function workspaceToolAllowed(tool: string, binding: WorkspaceTransportBinding, source?: string): boolean {
  if ("kind" in binding) {
    try {
      const facts=assertWorkspaceReadView(binding.view);binding.captureSession?.assertCurrent();
      if(binding.kind!=="sealed-review"||facts.path!==binding.path||facts.projectFolder!==binding.projectFolder)return false;
    } catch {return false;}
  }
  return (source === undefined || source === "sdk") && workspaceToolNames(binding).includes(tool);
}

/** Pure construction. Filesystem/attempt ownership and the confined instruction snapshot are
 * validated by the launch boundary, and each tool independently enforces its bound attempt. */
export function mainWorkspaceRunProfile(binding: WorkspaceTransportBinding, server: unknown): Pick<RunDeps,
  "mainWorkspace" | "tools" | "settingSources" | "skills" | "plugins" | "strictMcpConfig" | "mcpServers" | "agents"
> {
  const context = Object.freeze({ ...binding, ...("env" in binding ? {env: { ...binding.env }} : {}), server,
    outputArtifacts: binding.outputArtifacts ?? createWorkspaceOutputArtifacts(binding.sdkCwd) });
  return {
    mainWorkspace: context,
    tools: [], settingSources: [], skills: [], plugins: [], strictMcpConfig: true,
    mcpServers: { [MAIN_WORKSPACE_SERVER]: server }, agents: undefined,
  };
}

/** Reapply the sealed surface last: a caller combining a standard worker profile cannot restore
 * native tools, plugins, helpers or ambient servers accidentally. Ordinary callers are unchanged. */
export function sealMainWorkspaceDeps(deps: RunDeps): RunDeps {
  if (!deps.mainWorkspace) return deps;
  const { mainWorkspace } = deps;
  return { ...deps, ...mainWorkspaceRunProfile(mainWorkspace, mainWorkspace.server) };
}

function under(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}
function validAbsolute(path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path) && resolve(path) === path && !path.includes("\0");
}
function fail(): never { throw new Error("Main workspace launch requires a valid sealed engine binding and confined instruction facts"); }
function isBoundSdkServer(server: unknown): boolean {
  if (!server || typeof server !== "object") return false;
  const config = server as { type?: unknown; name?: unknown; instance?: { connect?: unknown } };
  return config.type === "sdk" && config.name === MAIN_WORKSPACE_SERVER
    && !!config.instance && typeof config.instance.connect === "function";
}


/** No Git subprocess is used to validate a transport directory. Its private parent protects it
 * from replacement. Git markers inside the owned boundary are forbidden; an explicit Git ceiling
 * prevents Git commands discovering repositories above it. This is not a claim about all SDK reads. */
function assertNeutralSdkCwd(binding: WorkspaceTransportBinding): void {
  const path = binding.sdkCwd;
  if (!validAbsolute(path) || path === sep || under(path, binding.path) || under(path, binding.projectFolder)) fail();
  const uid = process.getuid?.();
  if (uid === undefined) fail();
  try {
    const child = lstatSync(path), parentPath = dirname(path), parent = lstatSync(parentPath);
    if (!child.isDirectory() || child.isSymbolicLink() || child.uid !== uid || (child.mode & 0o777) !== 0o700
      || !parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700
      || realpathSync(path) !== path || readdirSync(path).length !== 0) fail();
    for (let ancestor = path; ; ancestor = dirname(ancestor)) {
      const stat = lstatSync(ancestor);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.uid !== uid && stat.uid !== 0)
        || ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) fail();
      if (ancestor === path || ancestor === parentPath) {
        try { lstatSync(join(ancestor, ".git")); fail(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      if (ancestor === sep) break;
    }
  } catch { fail(); }
}

/** Engine-only binding validation, before auth/instruction observers or either SDK adapter starts. */
export function assertMainWorkspaceLaunch(order: Order, deps: RunDeps): void {
  const binding = deps.mainWorkspace;
  if (!binding) return;
  if ("kind" in binding && binding.kind === "sealed-review") {
    const facts = assertWorkspaceReadView(binding.view);
    if (order.source !== "neo" || binding.source !== "neo" || order.id !== binding.orderId
      || order.folder !== facts.path || binding.path !== facts.path || binding.projectFolder !== facts.projectFolder
      || deps.lane || deps.restrictedWorkerNetwork || deps.resume || deps.forkSession
      || (deps.provider !== undefined && deps.provider !== "subscription")
      || (deps.requestedProvider !== undefined && deps.requestedProvider !== "subscription")
      || !isBoundSdkServer(binding.server) || !isWorkspaceOutputArtifacts(binding.outputArtifacts,binding.sdkCwd)
      || !deps.instructionFiles || !deps.instructionFs || deps.instructionFs === realSnapshotFs
      || deps.instructionMemoryDir !== false) fail();
    assertNeutralSdkCwd(binding); return;
  }
  if ("kind" in binding) fail();
  if (order.source !== "neo" || deps.lane || deps.restrictedWorkerNetwork || deps.resume || deps.forkSession
    || (deps.provider !== undefined && deps.provider !== "subscription")
    || (deps.requestedProvider !== undefined && deps.requestedProvider !== "subscription")
    || ![binding.rootTodoId, binding.currentTodoId, binding.generation].every((n) => Number.isSafeInteger(n) && n > 0)
    || !validAbsolute(binding.path) || !validAbsolute(binding.projectFolder) || binding.path === binding.projectFolder
    || order.folder !== binding.path || binding.branch !== `neo/todo-${binding.rootTodoId}`
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(binding.baseSha)
    || !Object.hasOwn(ROLE_TOOLS, binding.role) || !isBoundSdkServer(binding.server)
    || !isWorkspaceOutputArtifacts(binding.outputArtifacts, binding.sdkCwd)
    || !deps.instructionFiles || !deps.instructionFs || deps.instructionFs === realSnapshotFs || deps.instructionMemoryDir === undefined) fail();
  if (deps.instructionMemoryDir !== false && !validAbsolute(deps.instructionMemoryDir)) fail();
  assertNeutralSdkCwd(binding);
}

/** Repository overrides are meaningless for neutral transport and can redirect SDK startup Git.
 * Keep model/auth transport env intact; no ambient or per-run Git routing survives. */
export function workspaceSdkEnv(env: Record<string, string>, binding: WorkspaceTransportBinding): Record<string, string> {
  const directoryOverrides = new Set(["OLDPWD", "CDPATH", "INIT_CWD", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_PROJECT_DIR", "CLAUDE_CODE_CWD", "CLAUDE_CODE_WORKING_DIRECTORY", "CLAUDE_CODE_ADDITIONAL_DIRECTORIES"]);
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/i.test(key) && !directoryOverrides.has(key))),
    PWD: binding.sdkCwd,
    GIT_CEILING_DIRECTORIES: dirname(binding.sdkCwd),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}


/** The ordinary output hook is reused, with a no-Git engine-owned writer and registered read handles. */
export function mainWorkspaceOutputOptions(binding: MainWorkspaceRunContext): WorkerToolOutputHookOptions {
  return {
    cwd: binding.sdkCwd,
    writeArtifact: (_root, original) => binding.outputArtifacts.write(original),
    isArtifactRead: (toolName, input) => toolName === `mcp__${MAIN_WORKSPACE_SERVER}__workspace_read`
      && input !== null && typeof input === "object" && typeof (input as { path?: unknown }).path === "string"
      && binding.outputArtifacts.has((input as { path: string }).path),
  };
}
