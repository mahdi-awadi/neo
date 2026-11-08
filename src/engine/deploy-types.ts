/**
 * Deploy domain types (W5, ADR-0095, ADR-0096; spec §3.1). A pure leaf: constants and types only, no imports, so
 * the compiled host shim can bundle it. Behaviour lives in the modules that use these shapes.
 */

export const ENVIRONMENTS = ["dev", "staging", "prod"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];
export type DeployOwner = "external" | "neo";
export type DeployKind = "deploy" | "rollback";
export type MigrationCompat = "none" | "backward" | "forward_only" | "unknown";

export const DEPLOY_STATES = [
  "checking", "proposed", "approved", "deploying", "verifying", "rolling_back", "live", "rolled_back", "failed",
  "rollback_failed", "needs_operator", "rejected", "expired", "superseded", "cancelled",
] as const;
export type DeployState = (typeof DEPLOY_STATES)[number];
/** States where a card waits for the operator or for the revision check. */
export const OPEN_STATES: readonly DeployState[] = ["checking", "proposed"];
/** States where a deploy holds the host (release concurrency, spec §8.7). */
export const ACTIVE_STATES: readonly DeployState[] =
  ["approved", "deploying", "verifying", "rolling_back", "needs_operator", "rollback_failed"];
export type DeployStep = "preflight" | "pull" | "backup" | "migrate" | "up" | "window1" | "window2" | "rb_up" | "rb_window";

export interface HostSsh { address: string; port: number; user: string; key: string; hostKey: string }
export interface HostEntry {
  name: string; env: Environment; local: boolean; ssh?: HostSsh; // ssh: remote hosts only
  addresses: string[]; aliases: string[]; dockerContexts: string[]; kubeContexts: string[]; platform: string;
}
export interface DeployTarget {
  project: string; folder: string; env: Environment; host: string; owner: DeployOwner; primary: boolean;
  fromBranch?: string; domains: string[]; deployedVersionUrl?: string; deployedVersionPath?: string; healthUrl?: string;
  imageTag: string; // template: "{sha}" | "{sha7}" | "<prefix>{sha7}" ...
  identity: "label" | "tag"; // "tag" = the operator accepted images without a revision label
  prodConfigGlobs: string[];
}
export interface ServiceHealth {
  service: string; state: string; health?: "healthy" | "unhealthy" | "starting" | "none";
  restarts: number; image?: string; revision?: string;
  http?: Array<{ url: string; status?: number; ok: boolean; ms: number }>;
}
export interface HealthSample {
  at: number; reached: boolean; services: ServiceHealth[];
  counters?: { requests: number; errors: number };
  publicHealth?: { ok: boolean; status?: number };
}
export type WindowVerdict = { kind: "ok" } | { kind: "soft"; reasons: string[] } | { kind: "severe"; reasons: string[] };
/** One compatibility cell of a proposal. `project` is the other party: the consumer when this project provides `api`,
 *  the provider when it consumes it. Only `pass` counts as a pass; the rest are listed as "not checked" or a failure. */
export type CompatCellResult = "pass" | "fail" | "unavailable" | "unchecked";
export interface CompatEntry { project: string; api: string; role: "provider" | "consumer"; env: Environment; result: CompatCellResult }
export interface DeployManifest {
  v: 1; kind: DeployKind; project: string; env: Environment; host: string;
  services: string[]; images: Record<string, string>; // service -> "repo@sha256:<64 hex>"
  sha: string; prevSha?: string; fromBranch?: string;
  migrations: string[]; compat: MigrationCompat; backup: boolean; autoRollback: boolean;
  evidence: { verificationId: number; policyHash: string } | { pending: "revision_check" };
  verify: { windows: number; windowMs: number; sampleMs: number };
  prodConfigChanged: string[]; firstNeoDeploy: boolean;
  breakGlass?: { reason: string; skips: string[] };
  /** W6 §7.8: the compatibility cells of the proposal. Written only when the step ran, so a manifest without it hashes as before. */
  compatibility?: CompatEntry[];
  reason: string; cause?: { incidentId?: number; todoId?: number; thread?: string };
}
