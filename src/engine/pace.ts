/**
 * Pace arithmetic on reported window shares (ADR-0113 §6, §7). Pure, except `currentPace` (reads the ledger's samples).
 * WINDOW_LENGTH_MS holds the window definitions (5 hours, 7 days), never a window's size in tokens. The engine never
 * estimates a window's size and never reports dollars (ADR-0090 §6).
 */
import type { Hold } from "./budget";
import type { EngineEvent, Ledger } from "./ledger";
import { utilizationShare, type RateLimitInfo } from "./usage";
import type { UsageCfg } from "./usage-cfg";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The length of a limit window type: `five_hour` 5 h; `seven_day*` and `model:*` 7 days. */
export const WINDOW_LENGTH_MS = { five_hour: 5 * HOUR_MS, seven_day: 7 * DAY_MS } as const;

/** The length of a window type, or undefined for a type that is not a timed window (`extra_usage`, `overage`). */
export function windowLengthMs(type: string): number | undefined {
  if (type === "five_hour") return WINDOW_LENGTH_MS.five_hour;
  if (type.startsWith("seven_day") || type.startsWith("model:")) return WINDOW_LENGTH_MS.seven_day;
  return undefined;
}

// ---- shares and pace (ADR-0113 §6) --------------------------------------------------------------------------------

/** One reported share of one window (from a `rate_limit_sample` event, or a plan reading held in memory). */
export interface ShareSample { type: string; share: number; resetsAt: number; at: number }
export interface Pace {
  type: string;
  /** The newest reported share, a fraction. */
  share: number;
  /** Epoch seconds. */
  resetsAt: number;
  /** Epoch ms of the newest share. */
  sampledAt: number;
  /** The elapsed part of the window: 1 − (R − now) / L. */
  elapsed: number;
  /** Days to the reset, rounded down to one decimal. */
  daysLeft: number;
  /** The share gained per 24 hours, from the share near 24 hours ago (or 0 at the window start of a young window). */
  gained24h?: number;
  /** The share at reset if the last 24 hours repeat. */
  projected?: number;
}

/** Every `rate_limit_sample` event with a number and a reset, oldest first. A percent is normalised (`utilizationShare`). */
export function shareSamples(events: readonly EngineEvent[]): ShareSample[] {
  const out: ShareSample[] = [];
  for (const e of events) {
    if (e.kind !== "rate_limit_sample") continue;
    const d = e.data ?? {};
    if (typeof d.type !== "string" || typeof d.utilization !== "number" || !Number.isFinite(d.utilization) || typeof d.resetsAt !== "number") continue;
    out.push({ type: d.type, share: utilizationShare(d.utilization), resetsAt: d.resetsAt, at: e.at });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The pace of one window at `now` from its samples; undefined when the newest share of the live window is missing or
 *  older than `maxAgeMs`, or the type is not a timed window. */
export function paceOf(samples: readonly ShareSample[], type: string, now: number, maxAgeMs: number): Pace | undefined {
  const len = windowLengthMs(type);
  if (len === undefined) return undefined;
  let newest: ShareSample | undefined;
  for (const x of samples) if (x.type === type && x.resetsAt * 1000 > now && (!newest || x.at >= newest.at)) newest = x;
  if (!newest || now - newest.at > maxAgeMs) return undefined;
  const resetMs = newest.resetsAt * 1000;
  const left = resetMs - now;
  const start = resetMs - len;
  const elapsed = Math.min(1, Math.max(0, 1 - left / len));
  const daysLeft = Math.floor((left / DAY_MS) * 10 + 1e-9) / 10;
  const pace: Pace = { type, share: newest.share, resetsAt: newest.resetsAt, sampledAt: newest.at, elapsed, daysLeft };
  // The base: the newest share of the same reset at or before 24 hours ago; for a younger window, 0 at its start.
  let base: { share: number; at: number } | undefined;
  for (const x of samples) if (x.type === type && x.resetsAt === newest.resetsAt && x.at <= now - DAY_MS && (!base || x.at > base.at)) base = x;
  if (!base && start >= now - DAY_MS) base = { share: 0, at: start };
  if (base && newest.at > base.at) {
    const rate = (newest.share - base.share) / (newest.at - base.at);
    pace.gained24h = rate * DAY_MS;
    pace.projected = newest.share + rate * left;
  }
  return pace;
}

/** Over pace: the share is above the elapsed part plus the slack. */
export function overPace(p: Pace, slack: number): boolean {
  return p.share > p.elapsed + slack;
}

/** Bound on the samples read (a sample every 15 min per window type is far below it). */
const SAMPLE_READ_BOUND = 100_000;

/** The pace of each window in `usage.pace.windows`, then of every `model:*` window with a number. Samples are the
 *  ledger's `rate_limit_sample` events of the last 8 days plus the in-memory limits that carry `sampledAt`. */
export function currentPace(d: { ledger: Pick<Ledger, "listEvents">; limits: () => RateLimitInfo[]; cfg: () => UsageCfg; now: number }): Pace[] {
  const cfg = d.cfg();
  const samples = shareSamples(d.ledger.listEvents({ kind: "rate_limit_sample", since: d.now - WINDOW_LENGTH_MS.seven_day - DAY_MS, limit: SAMPLE_READ_BOUND }));
  for (const l of d.limits()) {
    if (l.rateLimitType && typeof l.utilization === "number" && typeof l.resetsAt === "number" && typeof l.sampledAt === "number") {
      samples.push({ type: l.rateLimitType, share: utilizationShare(l.utilization), resetsAt: l.resetsAt, at: l.sampledAt });
    }
  }
  const types = [...cfg.pace.windows];
  for (const x of samples) if (x.type.startsWith("model:") && !types.includes(x.type)) types.push(x.type);
  const out: Pace[] = [];
  for (const t of types) {
    const p = paceOf(samples, t, d.now, cfg.pace.maxSampleAgeMs);
    if (p) out.push(p);
  }
  return out;
}

/** The golden loop's `PaceSignal` (golden-loop.ts; ADR-0114 "only when the week is on pace"): yes only when the
 *  meter holds nothing and every pace window has a known share on pace. Unlike the guard, an unknown share says no. */
export function createPaceSignal(d: {
  meter: { hold(now?: number): Hold | undefined };
  windows: () => readonly string[];
  slack: () => number;
  facts: (type: string, now: number) => Pace | undefined;
}): { paceAllowsBackground(now: number): { ok: boolean; reason: string } } {
  return {
    paceAllowsBackground(now) {
      try {
        const h = d.meter.hold(now);
        if (h) return { ok: false, reason: `background work is held (${h.kind})` };
        const parts: string[] = [];
        for (const type of d.windows()) {
          const p = d.facts(type, now);
          if (!p) return { ok: false, reason: `the ${type} share is unknown or stale` };
          if (overPace(p, d.slack())) return { ok: false, reason: `${type} is over pace (${Math.round(p.share * 100)}% used, ${Math.round(p.elapsed * 100)}% of the window elapsed)` };
          parts.push(`${type} ${Math.round(p.share * 100)}% at ${Math.round(p.elapsed * 100)}% elapsed`);
        }
        return { ok: true, reason: `on pace (${parts.join(", ") || "no pace windows"})` };
      } catch (e) {
        return { ok: false, reason: `pace check failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  };
}
