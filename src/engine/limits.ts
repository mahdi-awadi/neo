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

/** A config reader: a finite number >= 0 (floored) is kept, 0 meaning no limit; anything else is the default. */
export function nonNegMs(v: unknown, dflt: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : dflt;
}

/** Config `engineTimeouts` (ms). The first seven are engine-internal guards that keep the daemon from blocking
 *  on a stuck call; `worktreeGitMs` bounds the git calls of verification worktrees, so it defaults to no limit. */
export interface EngineTimeoutsCfg {
  gitReadMs: number;
  revParseMs: number;
  worktreeRemoveMs: number;
  dockerApiMs: number;
  codexMcpListMs: number;
  diskKitMs: number;
  stopFrontendsMs: number;
  worktreeGitMs: number;
}

export const DEFAULT_ENGINE_TIMEOUTS: EngineTimeoutsCfg = {
  gitReadMs: 5_000, revParseMs: 5_000, worktreeRemoveMs: 30_000, dockerApiMs: 5_000,
  codexMcpListMs: 10_000, diskKitMs: 15_000, stopFrontendsMs: 5_000, worktreeGitMs: 0,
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
    stopFrontendsMs: nonNegMs(r.stopFrontendsMs, d.stopFrontendsMs),
    worktreeGitMs: nonNegMs(r.worktreeGitMs, d.worktreeGitMs),
  };
}
