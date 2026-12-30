// Engine-owned Codex development policy. The launch seam, not a project prompt or ambient
// SDK config, selects operator authority for each Codex turn (ADR-0172).
import { isAbsolute } from "node:path";
import type { Order } from "../types";
import type { RunDeps } from "./session-runner";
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

export type CodexOwnWorkPolicy =
  | { fullAccess: false }
  | { fullAccess: true; dockerSocket: string; optionalDockerSocket: boolean };

const WRITABLE_PATHS = new Set(["dispatch", "project", "company", "loop", "handoff", "secretary"]);

/** Codex runs unsandboxed or does not start. Never upgrade restricted work to satisfy a launch.
 * A legacy workspace-write option is obsolete for authorized writable work. Read-only intent
 * is still used for provider selection. Solo admission, login and billing checks are separate. */
export function codexOwnWorkPolicy(order: Pick<Order, "source">, deps: RunDeps): CodexOwnWorkPolicy {
  const override = deps.codexDockerSocket;
  if (!configured.enabled || order.source !== "neo" || deps.codexOwnWorkDenied || deps.mainWorkspace || deps.lane ||
      deps.blockOutsideWrites || deps.sandbox?.enabled === true ||
      (deps.workerPath !== undefined && !WRITABLE_PATHS.has(deps.workerPath)) ||
      effectiveWorkerNetwork(order, deps) !== "public" || requiresReadOnlyWorker(deps) ||
      (deps.codexSandboxMode !== undefined && deps.codexSandboxMode !== "workspace-write" && deps.codexSandboxMode !== "danger-full-access") ||
      (override !== undefined && !isLocalDockerSocketPath(override))) {
    return { fullAccess: false };
  }
  return { fullAccess: true, dockerSocket: override ?? configured.dockerSocket, optionalDockerSocket: override === undefined };
}
