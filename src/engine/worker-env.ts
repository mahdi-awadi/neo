// Neo engine — scrub the environment a worker inherits (ADR-0050 §7, P1.5).
// Pure: no I/O, no process.env read. Names only — a value is never copied, listed or logged.
//   relay keys  = every tool card's `relay.envKey`. The engine holds them for the API relay, so
//                 a worker never gets them (both modes).
//   engine keys = the names Neo's own env file set at start. `report` keeps them and lists their
//                 names; `strip` removes them, except the `inherit` names (the SDK auth keys).
import { MAX_COUNT, MAX_TIMER_MS } from "./limits";

export type WorkerEnvMode = "report" | "strip";

export interface EnvScrubOptions {
  engineKeys: ReadonlySet<string>;
  relayKeys: ReadonlySet<string>;
  inherit: ReadonlySet<string>;
  mode: WorkerEnvMode;
}

export interface EnvScrubResult {
  env: Record<string, string>;
  /** Names removed from the env. */
  stripped: string[];
  /** Engine-key names left in the env (report mode only). */
  reported: string[];
}

export function scrubWorkerEnv(env: Record<string, string>, o: EnvScrubOptions): EnvScrubResult {
  const out: Record<string, string> = {};
  const stripped: string[] = [];
  const reported: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (o.relayKeys.has(key)) { stripped.push(key); continue; }
    if (o.engineKeys.has(key) && !o.inherit.has(key)) {
      if (o.mode === "strip") { stripped.push(key); continue; }
      reported.push(key);
    }
    out[key] = value;
  }
  return { env: out, stripped, reported };
}

/** The names a worker never gets, in both modes: the tool-card relay keys plus the image-registry
 *  credential names of `deploy.imageAuth` (ADR-0095). One list for the scrub; pass it as `relayKeys`. Names only. */
export function alwaysStripped(cfg: {
  relayKeys: Iterable<string>;
  /** Include disabled settings until their credential names have been retired from the host. */
  connections?: Iterable<{ credentialRef: string }>;
  deploy?: { imageAuth?: Record<string, { usernameEnv: string; tokenEnv: string }> };
  /** The telemetry backend variable name and the tracker variable names of the incident sources (ADR-0087). */
  observability?: { adapter?: { tokenEnv?: string } };
  incidents?: { sources?: Array<{ tokenEnv?: string }> };
}): Set<string> {
  const out = new Set<string>(cfg.relayKeys);
  for (const c of cfg.connections ?? []) out.add(c.credentialRef);
  for (const a of Object.values(cfg.deploy?.imageAuth ?? {})) { out.add(a.usernameEnv); out.add(a.tokenEnv); }
  const obs = cfg.observability?.adapter?.tokenEnv;
  if (obs) out.add(obs);
  for (const s of cfg.incidents?.sources ?? []) if (s.tokenEnv) out.add(s.tokenEnv);
  return out;
}

/** The env names the run's external MCP server configs reference as `${NAME}` (or `${NAME:-default}`)
 *  (ADR-0062). The Claude CLI expands them from the worker env, so the scrub must keep them; the in-process
 *  `sdk` servers are skipped. */
export function mcpEnvRefs(servers: Record<string, unknown> | undefined): string[] {
  const names = new Set<string>();
  for (const cfg of Object.values(servers ?? {})) {
    if (!cfg || typeof cfg !== "object" || (cfg as { type?: unknown }).type === "sdk") continue;
    for (const m of JSON.stringify(cfg).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g)) names.add(m[1]!);
  }
  return [...names];
}

/** The names `report` mode lists for a start: the engine keys a worker can still see. */
export function reportableEngineKeys(o: EnvScrubOptions): string[] {
  return [...o.engineKeys].filter((k) => !o.relayKeys.has(k) && !o.inherit.has(k)).sort();
}

/** The largest delay a Node timer accepts (ms); a larger one fires at once. Same value as `MAX_TIMER_MS`. */
export const MAX_SHELL_TIMEOUT_MS = MAX_TIMER_MS;

/** Claude Code's shell timeout env for a worker. 0 (or absent) = no limit, the largest allowed delay; any value
 *  is clamped to it. Pure. */
export function shellTimeoutEnv(cfg?: { defaultTimeoutMs: number; maxTimeoutMs: number; bgWaitCeilingMs?: number }): { BASH_DEFAULT_TIMEOUT_MS: string; BASH_MAX_TIMEOUT_MS: string; CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: string } {
  const ms = (v: number | undefined): string => String(v && v > 0 ? Math.min(Math.floor(v), MAX_SHELL_TIMEOUT_MS) : MAX_SHELL_TIMEOUT_MS);
  // The background-wait ceiling is the one setting where Claude Code's own "0" means "wait indefinitely".
  const bg = typeof cfg?.bgWaitCeilingMs === "number" && cfg.bgWaitCeilingMs > 0 ? String(Math.min(Math.floor(cfg.bgWaitCeilingMs), MAX_SHELL_TIMEOUT_MS)) : "0";
  return { BASH_DEFAULT_TIMEOUT_MS: ms(cfg?.defaultTimeoutMs), BASH_MAX_TIMEOUT_MS: ms(cfg?.maxTimeoutMs), CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: bg };
}

/** The CLI's env names for the helper-agent cap and the transcript trim (W4, ADR-0091). Fixed facts of the CLI. */
export const MAX_CONCURRENT_SUBAGENTS_ENV = "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS";
export const TRANSCRIPT_GC_ENV = "CLAUDE_CODE_TRANSCRIPT_LOCAL_GC";
/** Both names; the scrub keeps them, as it keeps the shell timeout names. */
export const EFFICIENCY_ENV_NAMES: readonly string[] = [MAX_CONCURRENT_SUBAGENTS_ENV, TRANSCRIPT_GC_ENV];

/** The efficiency env for a worker (spec §7.1, §6.4). Each name is set only when asked for: the cap when it is
 *  defined (0 = no limit = `MAX_COUNT`, N = N), the trim when `transcriptGc` is true. Pure. */
export function efficiencyEnv(deps: { maxConcurrentSubagents?: number; transcriptGc?: boolean }): Record<string, string> {
  const out: Record<string, string> = {};
  const cap = deps.maxConcurrentSubagents;
  if (typeof cap === "number" && Number.isFinite(cap) && cap >= 0) out[MAX_CONCURRENT_SUBAGENTS_ENV] = String(cap === 0 ? MAX_COUNT : Math.min(Math.floor(cap), MAX_COUNT));
  if (deps.transcriptGc === true) out[TRANSCRIPT_GC_ENV] = "1";
  return out;
}
