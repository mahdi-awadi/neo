// P0 config reader (ADR-0113, spec §6): the `usage` section — the direct-session meter, the plan reading, the pace
// line, the alerts and the optional direct guard. Pure, key by key like `readSpendCfg`: a value of the right type and
// range is kept, anything else is its default. Every default keeps today's behaviour (reads, alerts and guard off).
// `usage.meter.*`, `usage.statusLine.*` and `usage.directGuard.*` are read per run by their scripts; the rest is restart-gated.
import { MAX_COUNT, MAX_TIMER_MS } from "./limits";
import type { RateLimitInfo } from "./usage";

type Raw = Record<string, unknown>;

const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
/** A whole number at least 1 (capped), else the default. */
const posInt = (v: unknown, d: number, cap = MAX_COUNT): number => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? Math.min(v, cap) : d);
/** A share from 0 to 1, else the default. */
const share = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? v : d);
/** A non-empty list of non-empty strings; one bad item refuses the whole list (the default). */
const strings = (v: unknown, d: readonly string[]): string[] =>
  Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s.trim() !== "") ? [...(v as string[])] : [...d];

export interface UsageCfg {
  meter: {
    /** Entry points the meter books (`cli` = a direct session). */
    entrypoints: string[];
    /** First pass: how far back `since` starts. */
    backfillDays: number;
    /** Files changed this long before the last pass are read again. */
    rescanSlackMs: number;
    /** Transcript root; "" = `~/.claude/projects`. */
    projectsDir: string;
  };
  plan: { read: boolean; everyMs: number; timeoutMs: number };
  pace: { windows: string[]; maxSampleAgeMs: number };
  alerts: {
    enabled: boolean;
    projectedShare: number;
    modelWeekShare: number;
    helperStartTokens: number;
    sessionTokensPerHour: number;
    findingHours: number;
    /** Plan P2 2.12: alert when a run's cache writes pass this share of its input-side tokens (0 = off). */
    cacheWriteShare: number;
    /** Plan P2 2.12: the input-side tokens a run needs before its share counts (the first call is nearly all writes). */
    cacheWriteMinTokens: number;
  };
  directGuard: { enabled: boolean; forkContextTokens: number };
  /** Plan T13 (probe P5): the JSON file an operator-installed status line writer drops; "" = off. */
  statusLine: { path: string };
}

export const USAGE_DEFAULTS: Readonly<UsageCfg> = Object.freeze({
  meter: { entrypoints: ["cli"], backfillDays: 7, rescanSlackMs: 7_200_000, projectsDir: "" },
  plan: { read: false, everyMs: 3_600_000, timeoutMs: 5000 },
  pace: { windows: ["seven_day"], maxSampleAgeMs: 10_800_000 },
  alerts: { enabled: false, projectedShare: 1.0, modelWeekShare: 0.7, helperStartTokens: 200_000, sessionTokensPerHour: 200_000_000, findingHours: 24, cacheWriteShare: 0, cacheWriteMinTokens: 2_000_000 },
  directGuard: { enabled: false, forkContextTokens: 200_000 },
  statusLine: { path: "" },
});

/** The time a share was sampled is separate from the time a view is requested. */
export function readingAge(r: RateLimitInfo, now: number, maxAgeMs = USAGE_DEFAULTS.pace.maxSampleAgeMs): "stale" | "ageUnknown" | undefined {
  if (r.resetsAt !== undefined && r.resetsAt * 1000 <= now) return "stale";
  if (r.sampledAt === undefined || !Number.isFinite(r.sampledAt) || r.sampledAt > now) return "ageUnknown";
  return now - r.sampledAt > maxAgeMs ? "stale" : undefined;
}

export function readUsageCfg(raw: unknown): UsageCfg {
  const r = obj(raw);
  const m = obj(r.meter), p = obj(r.plan), pc = obj(r.pace), a = obj(r.alerts), g = obj(r.directGuard), sl = obj(r.statusLine);
  const d = USAGE_DEFAULTS;
  return {
    meter: {
      entrypoints: strings(m.entrypoints, d.meter.entrypoints),
      backfillDays: posInt(m.backfillDays, d.meter.backfillDays),
      rescanSlackMs: posInt(m.rescanSlackMs, d.meter.rescanSlackMs, MAX_TIMER_MS),
      projectsDir: typeof m.projectsDir === "string" ? m.projectsDir.trim() : d.meter.projectsDir,
    },
    plan: {
      read: bool(p.read, d.plan.read),
      everyMs: posInt(p.everyMs, d.plan.everyMs, MAX_TIMER_MS),
      timeoutMs: posInt(p.timeoutMs, d.plan.timeoutMs, MAX_TIMER_MS),
    },
    pace: {
      windows: strings(pc.windows, d.pace.windows),
      maxSampleAgeMs: posInt(pc.maxSampleAgeMs, d.pace.maxSampleAgeMs, MAX_TIMER_MS),
    },
    alerts: {
      enabled: bool(a.enabled, d.alerts.enabled),
      projectedShare: share(a.projectedShare, d.alerts.projectedShare),
      modelWeekShare: share(a.modelWeekShare, d.alerts.modelWeekShare),
      helperStartTokens: posInt(a.helperStartTokens, d.alerts.helperStartTokens),
      sessionTokensPerHour: posInt(a.sessionTokensPerHour, d.alerts.sessionTokensPerHour),
      findingHours: posInt(a.findingHours, d.alerts.findingHours),
      cacheWriteShare: share(a.cacheWriteShare, d.alerts.cacheWriteShare),
      cacheWriteMinTokens: posInt(a.cacheWriteMinTokens, d.alerts.cacheWriteMinTokens),
    },
    directGuard: {
      enabled: bool(g.enabled, d.directGuard.enabled),
      forkContextTokens: posInt(g.forkContextTokens, d.directGuard.forkContextTokens),
    },
    statusLine: { path: typeof sl.path === "string" ? sl.path.trim() : d.statusLine.path },
  };
}
