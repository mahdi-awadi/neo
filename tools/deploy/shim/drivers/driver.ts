/** The driver seam (spec §3.16): how a host project runs. compose (T15) and coolify (T16) implement it. */
import type { ExecFn } from "../exec";
import type { HostProjectCfg } from "../host-config";

export interface RunningService {
  name: string; repo: string; image?: string; revision?: string; state: string; health?: string; restarts: number;
}
/** What a job runner gets: where state lives, how to run commands, which op it is. */
export interface JobCtx { opId: string; stateDir: string; exec: ExecFn; now: () => number }
export interface JobOutcome { ok: boolean; exit: number; result?: unknown; tail?: string }

/** What a driver needs from the shim: the process seam, where state lives, and the clock. `ShimDeps` satisfies it. */
export interface DriverEnv { exec: ExecFn; stateDir: string; now: () => number }

export interface Driver {
  running(p: HostProjectCfg): Promise<RunningService[]>;
  apply(p: HostProjectCfg, images: Record<string, string>, services: string[], job: JobCtx): Promise<JobOutcome>;
  busy(p: HostProjectCfg): Promise<boolean>;
}
