/**
 * The plan-usage adapter (ADR-0113 §4, spec §3.3, §5 0.2). The ONLY file that names the SDK's unstable usage method.
 * It reads the claude.ai plan windows (5-hour, 7-day, per-model 7-day, extra usage) on a Claude subscription session
 * that has just finished a turn, at most once per `usage.plan.everyMs` for the whole engine. The percent becomes a
 * fraction, the ISO reset becomes epoch seconds (rounded: the reset jitters by under a second, docs/sdk-notes.md P0
 * probes), and money fields are dropped. Any failure — no method, a throw, a timeout, a shape that does not fit — is
 * "no reading", never an error for the run. Probe P1 showed the call makes no model call (`skipBehaviors: true`).
 */
export const PLAN_USAGE_METHOD = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";

/** The optional method on a query object, by name (the runner's query type spreads this in). */
export type PlanUsageQuery = { [PLAN_USAGE_METHOD]?: (opts?: { skipBehaviors?: boolean }) => Promise<unknown> };

export interface PlanWindow {
  /** The SDK's window key (`seven_day`), `model:<display name, lower case>`, or `extra_usage`. */
  type: string;
  /** A fraction 0 to 1; null when the plan gave no number. */
  utilization: number | null;
  /** Epoch seconds; null when the plan gave none. */
  resetsAt: number | null;
  /** Only retained for strict solo checks on the in-memory reading. */
  overageEnabled?: boolean;
}

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const has = (o: Raw, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** A percent 0..100 as a fraction; null stays null; anything else is a bad value (undefined). */
function fraction(v: unknown): number | null | undefined {
  if (v === null) return null;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v / 100 : undefined;
}
/** An ISO time as epoch seconds, rounded; null stays null; anything else is a bad value (undefined). */
function epochSeconds(v: unknown): number | null | undefined {
  if (v === null) return null;
  if (typeof v !== "string") return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? Math.round(ms / 1000) : undefined;
}
function windowOf(type: string, v: Raw): PlanWindow | undefined {
  const utilization = fraction(v.utilization);
  const resetsAt = epochSeconds(v.resets_at);
  if (utilization === undefined || resetsAt === undefined) return undefined;
  if (utilization === null && resetsAt === null) return undefined;
  return { type, utilization, resetsAt };
}

/** The answer's windows; undefined for a shape that does not fit. Unknown window keys with the window shape are kept. */
export function parsePlanUsage(raw: unknown, solo = false): { available: boolean; subscriptionType: string | null; windows: PlanWindow[] } | undefined {
  if (!isObj(raw) || typeof raw.rate_limits_available !== "boolean") return undefined;
  const subscriptionType = typeof raw.subscription_type === "string" ? raw.subscription_type : null;
  const rl = raw.rate_limits;
  if (rl === null || rl === undefined) return { available: false, subscriptionType, windows: [] };
  if (!isObj(rl)) return undefined;
  const windows: PlanWindow[] = [];
  for (const [k, v] of Object.entries(rl)) {
    if (k === "model_scoped") {
      if (!Array.isArray(v)) continue;
      for (const m of v) {
        if (!isObj(m) || typeof m.display_name !== "string" || !m.display_name.trim()) continue;
        const w = windowOf(`model:${m.display_name.trim().toLowerCase()}`, m);
        if (w) windows.push(w);
      }
      continue;
    }
    if (k === "extra_usage") {
      // Keep the explicit switch in solo mode. Money fields never leave this function.
      if (!isObj(v)) continue;
      const u = fraction(v.utilization);
      if (solo && typeof v.is_enabled === "boolean") {
        windows.push({ type: k, utilization: u ?? null, resetsAt: null, overageEnabled: v.is_enabled });
      } else if (typeof u === "number") windows.push({ type: k, utilization: u, resetsAt: null });
      continue;
    }
    if (!isObj(v) || !has(v, "utilization") || !has(v, "resets_at")) continue;
    const w = windowOf(k, v);
    if (w) windows.push(w);
  }
  return { available: raw.rate_limits_available, subscriptionType, windows };
}

/** One reading: the windows, or undefined (no method, a throw, a timeout, a bad shape, not available). Never throws. */
export async function readPlanUsage(q: unknown, timeoutMs: number): Promise<PlanWindow[] | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fn = isObj(q) || typeof q === "function" ? (q as Raw)[PLAN_USAGE_METHOD] : undefined;
    if (typeof fn !== "function") return undefined;
    const call = Promise.resolve().then(() => (fn as (o: { skipBehaviors: boolean }) => Promise<unknown>).call(q, { skipBehaviors: true }));
    call.catch(() => undefined); // a late rejection after the timeout is not an unhandled one
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
    const p = parsePlanUsage(await Promise.race([call, timeout]), cfg.solo);
    return p?.available ? p.windows : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let cfg: { read: boolean; everyMs: number; timeoutMs: number; solo?: boolean } = { read: false, everyMs: 3_600_000, timeoutMs: 5000 };
let lastClaim: number | undefined;

/** Set at boot from `usage.plan` (off by default). A new configuration resets the claim. */
export function configurePlanUsage(c: typeof cfg): void {
  cfg = { ...c };
  lastClaim = undefined;
}
/** The configured read timeout. */
export function planUsageTimeoutMs(): number {
  return cfg.timeoutMs;
}
/** True at most once per `everyMs`, engine-wide; always false while reading is off. */
export function claimPlanUsage(now: number): boolean {
  if (!cfg.read) return false;
  if (lastClaim !== undefined && now - lastClaim < cfg.everyMs) return false;
  lastClaim = now;
  return true;
}
