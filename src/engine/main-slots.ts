// Pure W8 main placement (ADR-0109). The queue gathers/rechecks facts under its launch lock;
// workspace preparation and durable reservation happen after this decision, never in this module.
import type { Provider } from "../types";
import type { ParallelCfg } from "./parallel-cfg";

export type MainPlacementReason =
  | "queue_paused" | "writer_conflict" | "engine_draining" | "api_cooldown"
  | "interactive_reserve" | "handoff" | "commit_finish" | "unsupported_state"
  | "invalid_facts" | "fifo_head" | "exclusive_run" | "exclusive_drain"
  | "owned_retry_exclusive" | "canonical_session" | "project_capacity" | "host_capacity"
  | "unsupported_provider" | "git_unavailable" | "sealed_profile_unavailable" | "local_executor_unavailable"
  | "check_image_missing" | "check_image_unavailable" | "docker_unavailable"
  | "frozen_checks_unavailable" | "port_range_unavailable";

export type MainPlacement =
  | { kind: "wait"; reason: MainPlacementReason }
  | { kind: "canonical" }
  | { kind: "worktree" };

export interface MainPlacementFacts {
  /** Resolved canonical identity; aliases must be resolved by the caller. */
  project: string;
  projectFolder: string;
  /** Resolved parallelSlots value; missing project config is represented as 1. */
  configuredSlots: number;
  /** Disjoint, de-duplicated active and reserved main counts for the canonical project.
   * Include finalizing attempts and canonical/exclusive runs. Retained idle workspaces, including
   * this candidate's retained retry, consume no active slot and must not appear in either count. */
  activeProjectRuns: number;
  reservedProjectRuns: number;
  /** All providers and all main/side/customer/PR dispatches, de-duplicated by order/reservation.
   * A dispatch already counted as active must not also be counted as reserved. */
  activeHostRuns: number;
  reservedHostRuns: number;
  /** Existing lanes.maxDispatchesHost; its reader requires a positive integer. */
  hostCap: number;
  /** Idle canonical sessions may be reused serially; a pool requires their safe close first. */
  canonicalSession: "none" | "idle" | "active";
  /** Candidate is the first runnable queue item. Only dependency-held synthesis may be excluded
   * by the caller's runnable selection; an exclusive FIFO head may never be skipped. */
  isQueueHead: boolean;
  /** Explicit exclusive execution, change-set leg or main PR round. */
  exclusiveHead: boolean;
  exclusiveRunActive: boolean;
  /** Candidate already owns a worktree (retry or continuation), even after slots is reduced to 1. */
  ownedRetry: boolean;
  /** Immutable ancestry proves a canonical retry; slot reload cannot move its files. */
  canonicalRetry?: boolean;
  provider: Provider;
  gitAvailable: boolean;
  /** Native SDK tools are absent and only the engine-owned façade can be called. */
  sealedProfileAvailable: boolean;
  /** Explicit validated local endpoint and container execution policy are available. */
  localExecutorAvailable: boolean;
  /** Caller verified that cfg.checkImages[project] exists locally; never pull to satisfy this. */
  checkImageLocal: boolean;
  dockerAvailable: boolean;
  frozenChecksAvailable: boolean;
  paused: boolean;
  conflict: boolean;
  draining: boolean;
  cooldown: boolean;
  /** Already evaluated for the originating work class; placement creates no reserve bypass. */
  reserve: boolean;
  handoff: boolean;
  commitFinish: boolean;
  /** Unresolved ownership/preparation state, including quarantine; no replacement may start. */
  unsupported: boolean;
}

const wait = (reason: MainPlacementReason): MainPlacement => ({ kind: "wait", reason });
const count = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

export function decideMainPlacement(f: MainPlacementFacts, cfg: ParallelCfg): MainPlacement {
  // Existing governance holds apply to every path, including a retained retry.
  if (f.paused) return wait("queue_paused");
  if (f.conflict) return wait("writer_conflict");
  if (f.draining) return wait("engine_draining");
  if (f.cooldown) return wait("api_cooldown");
  if (f.reserve) return wait("interactive_reserve");
  if (f.handoff) return wait("handoff");
  if (f.commitFinish) return wait("commit_finish");
  if (f.unsupported) return wait("unsupported_state");

  if (!Number.isSafeInteger(f.configuredSlots) || f.configuredSlots < 1
    || f.configuredSlots > cfg.maxSlotsPerProject || !Number.isSafeInteger(f.hostCap) || f.hostCap < 1
    || ![f.activeProjectRuns, f.reservedProjectRuns, f.activeHostRuns, f.reservedHostRuns].every(count)) {
    return wait("invalid_facts");
  }
  if (!f.isQueueHead) return wait("fifo_head");
  if (f.exclusiveRunActive) return wait("exclusive_run");
  // A changed execution request cannot relocate an already-owned checkout, dirty or clean.
  if (f.ownedRetry && f.exclusiveHead) return wait("owned_retry_exclusive");
  if (f.canonicalSession === "active") return wait("canonical_session");

  const projectRuns = f.activeProjectRuns + f.reservedProjectRuns;
  const hostRuns = f.activeHostRuns + f.reservedHostRuns;
  if (f.exclusiveHead || f.canonicalRetry) {
    if (projectRuns > 0) return wait("exclusive_drain");
    if (f.configuredSlots > 1 && hostRuns >= f.hostCap) return wait("host_capacity");
    return { kind: "canonical" };
  }
  if (projectRuns >= f.configuredSlots) return wait("project_capacity");

  // The legacy ordinary one-slot path keeps provider, host-cap and idle-session behavior.
  // Retained retries are deliberately excluded: they must keep their owned execution folder.
  if (f.configuredSlots === 1 && !f.ownedRetry) return { kind: "canonical" };

  if (f.canonicalSession !== "none") return wait("canonical_session");
  if (hostRuns >= f.hostCap) return wait("host_capacity");
  if (f.provider !== "subscription") return wait("unsupported_provider");
  if (!f.gitAvailable) return wait("git_unavailable");
  if (!f.sealedProfileAvailable) return wait("sealed_profile_unavailable");
  if (!f.localExecutorAvailable) return wait("local_executor_unavailable");
  if (!Object.hasOwn(cfg.checkImages, f.project) || !cfg.checkImages[f.project]) return wait("check_image_missing");
  if (!f.dockerAvailable) return wait("docker_unavailable");
  if (!f.checkImageLocal) return wait("check_image_unavailable");
  if (!f.frozenChecksAvailable) return wait("frozen_checks_unavailable");
  if (cfg.portRange[1] - cfg.portRange[0] + 1 < cfg.portsPerSlot) return wait("port_range_unavailable");
  return { kind: "worktree" };
}
