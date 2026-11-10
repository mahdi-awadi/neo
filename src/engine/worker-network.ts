// The operator's network policy for own-work workers. Restrictions are selected by the engine,
// never by order text, and take precedence over this process-wide boot configuration.
import type { Provider } from "../types";
import { readOnlySandboxRequested } from "./model-resolver";

export interface WorkerNetworkCfg {
  ownWork: "public" | "disabled";
}

export type WorkerNetworkMode = WorkerNetworkCfg["ownWork"] | "restricted";

export const DEFAULT_WORKER_NETWORK_CFG: Readonly<WorkerNetworkCfg> = Object.freeze({ ownWork: "public" });

export function readWorkerNetworkCfg(raw: unknown, warn: (message: string) => void = () => {}): WorkerNetworkCfg {
  if (raw === undefined) return { ...DEFAULT_WORKER_NETWORK_CFG };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const ownWork = (raw as Record<string, unknown>).ownWork;
    if (ownWork === "public" || ownWork === "disabled") return { ownWork };
  }
  warn("config: workerNetwork invalid; own-work networking disabled (expected ownWork public or disabled)");
  return { ownWork: "disabled" };
}

let ownWork: WorkerNetworkCfg["ownWork"] = DEFAULT_WORKER_NETWORK_CFG.ownWork;

/** Installed at daemon boot, so direct runOrder callers share the policy without config plumbing. */
export function configureWorkerNetwork(cfg: WorkerNetworkCfg | undefined): void {
  ownWork = readWorkerNetworkCfg(cfg).ownWork;
}

interface NetworkRun {
  restrictedWorkerNetwork?: boolean;
  workerPath?: string;
  lane?: { customer?: boolean; kind?: string };
  sandbox?: Record<string, unknown>;
}

/** Explicit sandbox restrictions survive copying and take precedence over the public default. */
function restrictiveSandbox(sandbox: Record<string, unknown> | undefined): boolean {
  const value = sandbox?.network;
  if (value === undefined) return false;
  if (!value || typeof value !== "object" || Array.isArray(value)) return true;
  const network = value as Record<string, unknown>;
  const allowed = Array.isArray(network.allowedDomains) ? network.allowedDomains : [];
  const denied = Array.isArray(network.deniedDomains) ? network.deniedDomains : [];
  return denied.includes("*") || (network.strictAllowlist === true && !allowed.includes("*"));
}

/** Minimal structural inputs avoid a runtime dependency on the SDK adapter or daemon config. */
export function effectiveWorkerNetwork(
  order: { source?: string },
  deps: NetworkRun,
): WorkerNetworkMode {
  if (order.source !== "neo" || deps.lane?.customer || deps.workerPath === "ingress" || deps.restrictedWorkerNetwork) return "restricted";
  if (ownWork === "disabled") return "disabled";
  return restrictiveSandbox(deps.sandbox) ? "restricted" : "public";
}


interface ProviderRun extends NetworkRun {
  provider?: Provider;
  requestedProvider?: Provider;
  codexSandboxMode?: string;
  disallowedTools?: readonly string[];
}

/** Read-only authority is independent of the SDK or whether it arrived through a side lane. */
export function requiresReadOnlyWorker(deps: ProviderRun): boolean {
  return deps.lane?.kind === "read-only" || deps.codexSandboxMode === "read-only" || readOnlySandboxRequested(deps.disallowedTools);
}

/** The pinned Codex SDK cannot govern shell commands; networked read-only work needs Claude's governor. */
export function effectiveWorkerProvider(order: { source?: string }, deps: ProviderRun): Provider {
  const requested = deps.requestedProvider ?? deps.provider ?? "subscription";
  return requested === "codex" && effectiveWorkerNetwork(order, deps) === "public" && requiresReadOnlyWorker(deps)
    ? "subscription" : requested;
}
