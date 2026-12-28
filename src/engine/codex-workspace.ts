// Native Codex full/scoped permissions for one worker turn. Supplied as SDK config overrides,
// never written into the operator's Codex config (ADRs 0074/0170).
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { discoverGit } from "./git-read";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import type { CodexOptions } from "@openai/codex-sdk";
import type { WorkerNetworkMode } from "./worker-network";

export interface CodexWorkspace {
  /** Per-process Codex permission profile overrides. Undefined means ordinary workspace-write. */
  config?: NonNullable<CodexOptions["config"]>;
  /** Local Docker routing intent; an unavailable automatic candidate must not select an ambient context. */
  env: Record<string, string>;
  /** Finite host-capability facts, never a secret-bearing endpoint or filesystem error. */
  diagnostics?: readonly CodexWorkspaceDiagnostic[];
}

export type CodexWorkspaceDiagnostic = "docker_socket_unavailable" | "docker_socket_inaccessible" | "docker_socket_not_socket";

export interface CodexLaunchWrapper {
  path: string;
  close(): Promise<void>;
}

export interface CodexWorkspaceOptions {
  sandboxMode: "read-only" | "workspace-write" | "danger-full-access";
  network: WorkerNetworkMode;
  /** Authorized ordinary development access; independent of whether Docker is installed. */
  directNetwork?: boolean;
  /** A missing automatic candidate must not prevent non-Docker work. Explicit overrides stay strict. */
  optionalDockerSocket?: boolean;
}

const DEFAULT_WORKSPACE_OPTIONS: CodexWorkspaceOptions = { sandboxMode: "workspace-write", network: "public" };

function checkedWorkspaceOptions(options: CodexWorkspaceOptions, dockerSocket?: string): CodexWorkspaceOptions {
  if (!["read-only", "workspace-write", "danger-full-access"].includes(options.sandboxMode) || !["public", "disabled", "restricted"].includes(options.network) ||
      (options.sandboxMode === "danger-full-access" && options.network !== "public")) {
    throw new Error("Invalid Codex workspace network or filesystem policy");
  }
  if (options.sandboxMode === "workspace-write" && options.network === "disabled" && dockerSocket) {
    throw new Error("codexDockerSocket cannot be enabled while own-work networking is disabled");
  }
  return options;
}

/** Exact DNS hostnames only: a project cannot turn a domain opt-in into a wildcard,
 * URL, IP literal or proxy configuration. Undefined means the entire input was malformed. */
export function normalizeCodexNetworkDomains(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const hosts: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || value.length > 253) return undefined;
    const host = value.toLowerCase();
    const labels = host.split(".");
    const suffix = labels.at(-1)!;
    if (labels.length < 2 || suffix === "localhost" || suffix === "local" || !/[a-z]/.test(suffix) || labels.some((label) =>
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return undefined;
    // URL parsing detects noncanonical IPv4 forms such as 0x7f.0x1. Do not resolve DNS here;
    // the managed proxy separately enforces its local/private destination restrictions.
    try {
      if (new URL(`http://${host}`).hostname !== host) return undefined;
    } catch { return undefined; }
    hosts.push(host);
  }
  return [...new Set(hosts)];
}

/** Resolve Git's mutable metadata directories. Codex makes `.git` read-only even within the
 * workspace, so ordinary checkouts need an explicit exact-path permission too. */
export async function gitMetadataDirectories(folder: string, timeoutMs?: number): Promise<string[]> {
  try {
    const root = realpathSync(folder);
    const out = await discoverGit(root, "metadata", timeoutMs);
    // Require both complete lines from one checkout. Preserve spaces in paths.
    if (!out?.endsWith("\n") || realpathSync(folder) !== root) return [];
    const paths = out.slice(0, -1).split("\n");
    if (paths.length !== 2 || !paths.every(isAbsolute)) return [];
    const dirs = paths.map(path => realpathSync(path));
    if (!dirs.every(dir => statSync(dir).isDirectory())) return [];
    return [...new Set(dirs)].sort();
  } catch {
    return [];
  }
}

/** Resolve the canonical local socket and the daemon's actual operating-system access. */
function checkedDockerSocket(path: string): string {
  const socket = realpathSync(path);
  if (!statSync(socket).isSocket()) throw Object.assign(new Error("not a Unix socket"), { code: "ENOTSOCK" });
  // A native policy cannot override the daemon's operating-system credentials.
  accessSync(socket, constants.R_OK | constants.W_OK);
  return socket;
}

/** Prepare local Docker routing and either the full built-in or exact scoped Git/socket permissions. */
export async function prepareCodexWorkspace(folder: string, dockerSocket?: string, _networkDomains?: readonly string[], options: CodexWorkspaceOptions = DEFAULT_WORKSPACE_OPTIONS, inspectSocket: (path: string) => string = checkedDockerSocket): Promise<CodexWorkspace> {
  const policy = checkedWorkspaceOptions(options, dockerSocket);
  const gitDirs = policy.sandboxMode === "workspace-write" ? await gitMetadataDirectories(folder) : [];
  let socket: string | undefined;
  const diagnostics: CodexWorkspaceDiagnostic[] = [];
  if (dockerSocket && policy.sandboxMode !== "read-only" && policy.network === "public") {
    try {
      socket = inspectSocket(dockerSocket);
    } catch (error) {
      if (!policy.optionalDockerSocket) throw new Error(`Configured Codex Docker socket is inaccessible or not a Unix socket (${dockerSocket})`);
      const code = (error as NodeJS.ErrnoException)?.code;
      diagnostics.push(code === "EACCES" || code === "EPERM" ? "docker_socket_inaccessible" : code === "ENOTSOCK" ? "docker_socket_not_socket" : "docker_socket_unavailable");
    }
  }
  // Retain unavailable automatic LOCAL intent too: an ambient Docker context may target production.
  const routedSocket = socket ?? (policy.optionalDockerSocket && policy.sandboxMode !== "read-only" && policy.network === "public" ? dockerSocket : undefined);
  return { config: codexPermissionProfile(gitDirs, socket, undefined, policy), env: routedSocket ? { DOCKER_HOST: `unix://${routedSocket}`, DOCKER_CONTEXT: "" } : {}, ...(diagnostics.length ? { diagnostics } : {}) };
}

/** Pure policy encoder: keeps all path serialization testable without a host Docker daemon. */
export function codexPermissionProfile(gitDirs: readonly string[], socket?: string, _networkDomains?: readonly string[], options: CodexWorkspaceOptions = DEFAULT_WORKSPACE_OPTIONS): NonNullable<CodexOptions["config"]> {
  const policy = checkedWorkspaceOptions(options, socket);
  // Select the native built-in itself: it cannot be extended or combined with a scoped profile.
  if (policy.sandboxMode === "danger-full-access") return { default_permissions: ":danger-full-access", features: { network_proxy: false } };
  const privilegedSocket = policy.sandboxMode === "workspace-write" && policy.network === "public" ? socket : undefined;
  const directNetwork = policy.sandboxMode === "workspace-write" && policy.network === "public" && policy.directNetwork === true;
  const profile = "neo-project";
  const config: NonNullable<CodexOptions["config"]> = {
    default_permissions: profile,
    // Linux's managed network proxy blocks direct Unix-socket connections, even for its socket
    // allowlist. A Docker grant or authorized ordinary development policy uses direct networking,
    // including other host-reachable sockets and network endpoints (ADR-0169).
    features: { network_proxy: !privilegedSocket && !directNetwork },
    [`permissions.${profile}.extends`]: policy.sandboxMode === "read-only" ? ":read-only" : ":workspace",
    [`permissions.${profile}.network.enabled`]: policy.network === "public",
  };
  if (policy.sandboxMode !== "read-only") {
    for (const dir of gitDirs) config[`permissions.${profile}.filesystem.${JSON.stringify(dir)}`] = "write";
  }
  if (privilegedSocket) {
    config[`permissions.${profile}.network.unix_sockets.${JSON.stringify(privilegedSocket)}`] = "allow";
  } else if (policy.network === "public" && !directNetwork) {
    // Git's smart HTTP fetch/push uses POST; limited mode permits only read-style methods.
    // Full here selects proxy HTTP methods, retaining the exact destination rules and sandbox.
    config[`permissions.${profile}.network.mode`] = "full";
    config[`permissions.${profile}.network.allow_local_binding`] = false;
    config[`permissions.${profile}.network.domains.${JSON.stringify("*")}`] = "allow";
  }
  return config;
}

/** The SDK version in Neo cannot pass `codex exec --ignore-user-config`. A tiny per-turn launcher
 * adds that supported flag before the SDK's arguments, so ambient legacy `sandbox_mode` cannot
 * override this profile. It is created outside the worker sandbox and removed after the turn. */
export function createCodexIgnoreUserConfigWrapper(binary: string, config?: NonNullable<CodexOptions["config"]>): CodexLaunchWrapper {
  // `:workspace` includes the system temp directory. Keep the executable beneath the daemon's
  // private cache instead, so another sandboxed worker cannot replace it before the SDK spawns.
  const parent = process.env.NEO_CODEX_LAUNCHER_DIR?.trim() || join(homedir(), ".cache", "neo", "codex-launchers");
  if (!isAbsolute(parent)) throw new Error("NEO_CODEX_LAUNCHER_DIR must be an absolute daemon-private path");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  chmodSync(parent, 0o700);
  if (!statSync(parent).isDirectory()) throw new Error("Codex launcher directory is not a directory");
  const directory = mkdtempSync(join(realpathSync(parent), "turn-"));
  const path = join(directory, "codex");
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  // The SDK flattens config keys at every dot, including dots inside quoted file names. Pass each
  // path map as a single TOML inline table so the CLI parses .git and .sock as literal keys.
  const tables = ["permissions.neo-project.filesystem", "permissions.neo-project.network.unix_sockets", "permissions.neo-project.network.domains"];
  const overrides = tables.flatMap((table) => {
    const entries = Object.entries(config ?? {}).filter(([key]) => key.startsWith(`${table}.`));
    if (!entries.length) return [];
    const value = entries.map(([key, entry]) => `${key.slice(table.length + 1)}=${JSON.stringify(entry)}`).join(",");
    return ["-c", `${table}={${value}}`];
  });
  writeFileSync(path, `#!/bin/sh\nset -eu\n[ \"${"$"}1\" = exec ] || exit 64\nshift\nexec ${quote(binary)} exec --ignore-user-config ${overrides.map(quote).join(" ")} \"${"$"}@\"\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return { path, close: async () => rmSync(directory, { recursive: true, force: true }) };
}
