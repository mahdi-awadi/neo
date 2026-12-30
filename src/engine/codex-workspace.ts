// Neo workers use only the native full-access profile (ADR-0172).
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import type { CodexOptions } from "@openai/codex-sdk";

export interface CodexWorkspace {
  /** The SDK adapter independently pins this profile when constructing the client. */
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
  sandboxMode: "danger-full-access";
  network: "public";
  /** Authorized ordinary development access; independent of whether Docker is installed. */
  directNetwork?: boolean;
  /** A missing automatic candidate must not prevent non-Docker work. Explicit overrides stay strict. */
  optionalDockerSocket?: boolean;
}

const DEFAULT_WORKSPACE_OPTIONS: CodexWorkspaceOptions = { sandboxMode: "danger-full-access", network: "public" };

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
    // URL parsing detects noncanonical IPv4 forms such as 0x7f.0x1 without resolving DNS.
    try {
      if (new URL(`http://${host}`).hostname !== host) return undefined;
    } catch { return undefined; }
    hosts.push(host);
  }
  return [...new Set(hosts)];
}

/** Resolve the canonical local socket and the daemon's actual operating-system access. */
export function checkedDockerSocket(path: string): string {
  const socket = realpathSync(path);
  if (!statSync(socket).isSocket()) throw Object.assign(new Error("not a Unix socket"), { code: "ENOTSOCK" });
  // A native policy cannot override the daemon's operating-system credentials.
  accessSync(socket, constants.R_OK | constants.W_OK);
  return socket;
}

/** Prepare local Docker routing without granting or constructing a scoped native profile. */
export async function prepareCodexWorkspace(_folder: string, dockerSocket?: string, _networkDomains?: readonly string[], options: CodexWorkspaceOptions = DEFAULT_WORKSPACE_OPTIONS, inspectSocket: (path: string) => string = checkedDockerSocket): Promise<CodexWorkspace> {
  if (options.sandboxMode !== "danger-full-access" || options.network !== "public" || options.directNetwork === false) {
    throw new Error("A Neo Codex worker requires full access and direct networking");
  }
  let socket: string | undefined;
  const diagnostics: CodexWorkspaceDiagnostic[] = [];
  if (dockerSocket) {
    try {
      socket = inspectSocket(dockerSocket);
    } catch (error) {
      if (!options.optionalDockerSocket) throw new Error(`Configured Codex Docker socket is inaccessible or not a Unix socket (${dockerSocket})`);
      const code = (error as NodeJS.ErrnoException)?.code;
      diagnostics.push(code === "EACCES" || code === "EPERM" ? "docker_socket_inaccessible" : code === "ENOTSOCK" ? "docker_socket_not_socket" : "docker_socket_unavailable");
    }
  }
  // Retain unavailable automatic LOCAL intent too: an ambient Docker context may target production.
  const routedSocket = socket ?? dockerSocket;
  return { config: codexFullAccessConfig(), env: routedSocket ? { DOCKER_HOST: `unix://${routedSocket}`, DOCKER_CONTEXT: "" } : {}, ...(diagnostics.length ? { diagnostics } : {}) };
}

/** The sole native profile for Neo SDK turns. The CLI must never also receive a legacy sandbox flag. */
export function codexFullAccessConfig(): NonNullable<CodexOptions["config"]> {
  return { default_permissions: ":danger-full-access", features: { network_proxy: false } };
}

/** The SDK version in Neo cannot pass `codex exec --ignore-user-config`. A tiny per-turn launcher
 * adds that supported flag before the SDK's arguments, so ambient legacy `sandbox_mode` cannot
 * override this profile. Each turn owns and removes its private launcher. */
export function createCodexIgnoreUserConfigWrapper(binary: string): CodexLaunchWrapper {
  // Keep the executable under the daemon's private cache, separate from the project checkout.
  const parent = process.env.NEO_CODEX_LAUNCHER_DIR?.trim() || join(homedir(), ".cache", "neo", "codex-launchers");
  if (!isAbsolute(parent)) throw new Error("NEO_CODEX_LAUNCHER_DIR must be an absolute daemon-private path");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  chmodSync(parent, 0o700);
  if (!statSync(parent).isDirectory()) throw new Error("Codex launcher directory is not a directory");
  const directory = mkdtempSync(join(realpathSync(parent), "turn-"));
  const path = join(directory, "codex");
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  writeFileSync(path, `#!/bin/sh\nset -eu\n[ \"${"$"}1\" = exec ] || exit 64\nshift\nexec ${quote(binary)} exec --ignore-user-config \"${"$"}@\"\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return { path, close: async () => rmSync(directory, { recursive: true, force: true }) };
}
