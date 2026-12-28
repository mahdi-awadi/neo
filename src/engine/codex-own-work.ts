// Engine-owned Codex development policy. The launch seam, not a project prompt or ambient
// SDK config, selects ordinary own-work authority (ADRs 0169/0170).
import { isAbsolute } from "node:path";
import type { Order } from "../types";
import type { RunDeps } from "./session-runner";
import { soloEnabled } from "./solo-worker";
import { effectiveWorkerNetwork, requiresReadOnlyWorker } from "./worker-network";

export interface CodexOwnWorkCfg { enabled: boolean; dockerSocket: string }
export const DEFAULT_CODEX_OWN_WORK_CFG: Readonly<CodexOwnWorkCfg> = Object.freeze({ enabled: true, dockerSocket: "/var/run/docker.sock" });

export function isLocalDockerSocketPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value);
}

/** Invalid supplied policy never restores a permissive default or echoes its untrusted value. */
export function readCodexOwnWorkCfg(raw: unknown, warn: (message: string) => void = () => {}): CodexOwnWorkCfg {
  if (raw === undefined) return { ...DEFAULT_CODEX_OWN_WORK_CFG };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const value = raw as Record<string, unknown>;
    if (typeof value.enabled === "boolean" && (value.dockerSocket === undefined || isLocalDockerSocketPath(value.dockerSocket))) {
      return { enabled: value.enabled, dockerSocket: value.dockerSocket ?? DEFAULT_CODEX_OWN_WORK_CFG.dockerSocket };
    }
  }
  warn("config: codexOwnWork invalid; ordinary Codex development permissions disabled");
  return { ...DEFAULT_CODEX_OWN_WORK_CFG, enabled: false };
}

let configured: CodexOwnWorkCfg = { ...DEFAULT_CODEX_OWN_WORK_CFG };
/** Copy at daemon boot, so mutating a caller's config cannot silently alter an accepted policy. */
export function configureCodexOwnWork(cfg: CodexOwnWorkCfg | undefined): void { configured = readCodexOwnWorkCfg(cfg); }

export interface CodexOwnWorkPolicy {
  enabled: boolean;
  fullAccess: boolean;
  directNetwork: boolean;
  dockerSocket?: string;
  /** Always a local endpoint; pins the Docker client away from inherited remote contexts. */
  dockerRoutingSocket?: string;
  optionalDockerSocket: boolean;
  approvalPolicy?: "never";
}
const CODING_PATHS = new Set(["dispatch", "project", "company", "loop"]);

/** Resolve intent only. Existing workspace preparation performs filesystem/socket/DAC checks. */
export function codexOwnWorkPolicy(order: Pick<Order, "source">, deps: RunDeps): CodexOwnWorkPolicy {
  if (!configured.enabled || order.source !== "neo" || deps.codexOwnWorkDenied || deps.mainWorkspace || deps.lane || soloEnabled() ||
      (deps.workerPath !== undefined && !CODING_PATHS.has(deps.workerPath)) || effectiveWorkerNetwork(order, deps) !== "public" ||
      requiresReadOnlyWorker(deps) || (deps.codexSandboxMode !== undefined && deps.codexSandboxMode !== "workspace-write" && deps.codexSandboxMode !== "danger-full-access")) {
    return { enabled: false, fullAccess: false, directNetwork: false, optionalDockerSocket: false };
  }
  const override = deps.codexDockerSocket;
  // A malformed engine-supplied override is also a deny, never an automatic fallback.
  const dockerDenied = override === false || (override !== undefined && !isLocalDockerSocketPath(override));
  const candidate = typeof override === "string" && !dockerDenied ? override : configured.dockerSocket;
  return {
    enabled: true, fullAccess: !dockerDenied && deps.codexSandboxMode !== "workspace-write", directNetwork: !dockerDenied, approvalPolicy: "never",
    ...(dockerDenied ? {} : { dockerSocket: candidate }), dockerRoutingSocket: candidate,
    optionalDockerSocket: override === undefined,
  };
}
