/** "0 = no limit" for every timer and cap the operator can configure (plan remove-fixed-task-limits).
 *  One place, reused by every reader. A timer delay above 2147483647 ms fires at once, so "no limit" for a
 *  timer API that needs a number is that value (about 24.8 days). */

export const MAX_TIMER_MS = 2_147_483_647;

/** The delay for an API that needs a number: 0, absent or junk = no limit (the largest delay); a value is
 *  floored and clamped to the largest delay. */
export function timerMs(ms: number | undefined): number {
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 1 ? Math.min(Math.floor(ms), MAX_TIMER_MS) : MAX_TIMER_MS;
}

/** The limit for an API where "undefined" means none (spawnSync, execFile, AbortSignal): undefined for 0, absent or junk. */
export function limitMs(ms: number | undefined): number | undefined {
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 1 ? Math.min(Math.floor(ms), MAX_TIMER_MS) : undefined;
}

/** `setTimeout` that starts nothing when there is no limit. The caller clears the result with `clearTimeout`. */
export function startLimitTimer(ms: number | undefined, fn: () => void): ReturnType<typeof setTimeout> | undefined {
  const l = limitMs(ms);
  return l === undefined ? undefined : setTimeout(fn, l);
}

/** A config reader: a finite number >= 0 (floored, capped at the largest timer delay) is kept, 0 meaning no limit;
 *  anything else is the default. */
export function nonNegMs(v: unknown, dflt: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), MAX_TIMER_MS) : dflt;
}

/** "No limit" for a count an API needs as a number (the largest 32-bit integer). */
export const MAX_COUNT = 2_147_483_647;

/** A config reader for a count: a whole number >= 0 (capped at `MAX_COUNT`) is kept, 0 meaning none; anything else is the default. */
export function nonNegCount(v: unknown, dflt: number): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? Math.min(v, MAX_COUNT) : dflt;
}

/** Config `engineTimeouts` (ms). The first seven (and the two W4 ones) are engine-internal guards that keep the daemon from blocking
 *  on a stuck call. `worktreeGitMs` is one of them: it bounds a synchronous git call on the daemon thread (a hang
 *  would freeze the whole engine), so it keeps 60 s; 0 still means no bound if the operator sets it. */
export interface EngineTimeoutsCfg {
  gitReadMs: number;
  revParseMs: number;
  worktreeRemoveMs: number;
  dockerApiMs: number;
  codexMcpListMs: number;
  diskKitMs: number;
  stopFrontendsMs: number;
  worktreeGitMs: number;
  /** W4: the daemon never waits on a stuck `getContextUsage` control call (kept guard; 0 = none). */
  contextUsageMs: number;
  /** W4: a worker never waits on a stuck transcript-archive copy in the PreCompact hook (kept guard; 0 = none). */
  archiveHookMs: number;
}

export const DEFAULT_ENGINE_TIMEOUTS: EngineTimeoutsCfg = {
  gitReadMs: 5_000, revParseMs: 5_000, worktreeRemoveMs: 30_000, dockerApiMs: 5_000,
  codexMcpListMs: 10_000, diskKitMs: 15_000, stopFrontendsMs: 5_000, worktreeGitMs: 60_000,
  contextUsageMs: 5_000, archiveHookMs: 60_000,
};

let engineNow: EngineTimeoutsCfg = DEFAULT_ENGINE_TIMEOUTS;

/** The daemon sets the config once at start (like `setRunCommandCfg`); the helpers whose callers cannot all carry
 *  the config (a sync git read used from many modules) take their default from here. */
export function setEngineTimeouts(c: EngineTimeoutsCfg): void {
  engineNow = c;
}

export function engineTimeouts(): EngineTimeoutsCfg {
  return engineNow;
}

/** Seconds for a Claude Code hook timeout that has to outlast a verification run: the total budget plus a 60 s
 *  margin; no budget (0 or absent) = the largest timer delay in seconds, never 60 s. */
export function stopHookTimeoutS(totalTimeoutMs: number | undefined): number {
  if (typeof totalTimeoutMs !== "number" || !Number.isFinite(totalTimeoutMs) || totalTimeoutMs < 1) return Math.floor(MAX_TIMER_MS / 1000);
  return Math.min(Math.ceil(totalTimeoutMs / 1000) + 60, Math.floor(MAX_TIMER_MS / 1000));
}

export function readEngineTimeoutsCfg(raw: unknown): EngineTimeoutsCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_ENGINE_TIMEOUTS;
  return {
    gitReadMs: nonNegMs(r.gitReadMs, d.gitReadMs),
    revParseMs: nonNegMs(r.revParseMs, d.revParseMs),
    worktreeRemoveMs: nonNegMs(r.worktreeRemoveMs, d.worktreeRemoveMs),
    dockerApiMs: nonNegMs(r.dockerApiMs, d.dockerApiMs),
    codexMcpListMs: nonNegMs(r.codexMcpListMs, d.codexMcpListMs),
    diskKitMs: nonNegMs(r.diskKitMs, d.diskKitMs),
    // >= 1: the shutdown failsafe is built from it, so 0 must not let the process exit before the drain.
    stopFrontendsMs: typeof r.stopFrontendsMs === "number" && Number.isFinite(r.stopFrontendsMs) && r.stopFrontendsMs >= 1 ? Math.floor(r.stopFrontendsMs) : d.stopFrontendsMs,
    worktreeGitMs: nonNegMs(r.worktreeGitMs, d.worktreeGitMs),
    contextUsageMs: nonNegMs(r.contextUsageMs, d.contextUsageMs),
    archiveHookMs: nonNegMs(r.archiveHookMs, d.archiveHookMs),
  };
}

/** Config `updates.timeouts` (ms): the updater's bounds on its own git, install, build, test, probe and download
 *  calls. They are engine guards (a stuck update must not hold the updater), so they keep their values; `0` = no bound. */
export interface UpdateTimeoutsCfg {
  gitMs: number; installMs: number; tscMs: number; testMs: number;
  mcpQueryMs: number; mcpInstallMs: number; mcpPullMs: number;
  pluginListMs: number; pluginMarketplaceMs: number; pluginUpdateMs: number; pluginVerifyMs: number;
  execMs: number; fetchMs: number; downloadMs: number;
}

export const DEFAULT_UPDATE_TIMEOUTS: UpdateTimeoutsCfg = {
  gitMs: 2 * 60_000, installMs: 5 * 60_000, tscMs: 10 * 60_000, testMs: 20 * 60_000,
  mcpQueryMs: 60_000, mcpInstallMs: 5 * 60_000, mcpPullMs: 10 * 60_000,
  pluginListMs: 60_000, pluginMarketplaceMs: 5 * 60_000, pluginUpdateMs: 5 * 60_000, pluginVerifyMs: 2 * 60_000,
  execMs: 60_000, fetchMs: 30_000, downloadMs: 10 * 60_000,
};

let updateNow: UpdateTimeoutsCfg = DEFAULT_UPDATE_TIMEOUTS;

/** The daemon sets it once at start; the updater modules read it at call time. */
export function setUpdateTimeouts(c: UpdateTimeoutsCfg): void {
  updateNow = c;
}

export function updateTimeouts(): UpdateTimeoutsCfg {
  return updateNow;
}

export function readUpdateTimeoutsCfg(raw: unknown): UpdateTimeoutsCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_UPDATE_TIMEOUTS };
  for (const k of Object.keys(out) as Array<keyof UpdateTimeoutsCfg>) out[k] = nonNegMs(r[k], DEFAULT_UPDATE_TIMEOUTS[k]);
  return out;
}
