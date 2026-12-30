// Budget guard. Background SDK work shares your Claude subscription pool, so the
// engine must reserve interactive headroom and not drain the plan you use yourself.
// No credit accounting — the monthly-credit feature is paused (YAGNI until it returns).
//
// MVP model: a per-window USD budget; background work may spend up to (1 - reservePct)
// of it, leaving the reserve as your interactive headroom. Cost comes from the SDK's
// `total_cost_usd` (verified in the Phase 0 spike).
//
// The window charges TOTAL spend — interactive turns, dispatches and ingress all book here — and
// background work is what gets measured against the allowance. So a heavy interactive day also
// stops background work: correct, because only the reserve would be left and that is yours. The
// converse never holds; see shouldThrottleBackground and ADR 0001.
//
// The engine's meter is the journal meter (createLedgerMeter): it reads the spend journal, so a restart loses
// nothing. The in-memory meter below is the test double and the bot's default parameter; only it has `note`.

import { ltrIsolate } from "./bidi";
import { dayKey } from "./local-day";
import { overPace, type Pace } from "./pace";
import { translator, type Translate } from "./card-text";
import EN from "../frontends/web/locales/en/console.json";
import { reportsOverage, utilizationShare, type RateLimitInfo } from "./usage";

const tEn = translator(EN);

export interface Meter {
  /** True when BACKGROUND work (dispatches, loop fires, scheduled jobs) must pause because the
   *  window is spent down to the interactive reserve.
   *
   *  There is deliberately no interactive counterpart. The reserve is a ceiling ON background work,
   *  held FOR the operator's own turns — gating an interactive turn with it is the exact failure it
   *  exists to prevent (see docs/adr/0001-interactive-reserve-gates-background-work-only.md). The
   *  name carries the work class so no call site can gate the operator by accident. */
  shouldThrottleBackground(now?: number, work?: WorkTarget): boolean;
  /** USD spent within the current window (for `/status`). */
  spent(now?: number): number;
  /** The background allowance: `windowBudgetUsd × (1 - reservePct)`. The rest of the window is the
   *  operator's reserve. Exposed so a hold can report the real numbers instead of an opaque refusal. */
  allowance(): number;
  /** USD of non-reserved budget still available within the window (for `/status`). */
  remaining(now?: number): number;
  /** Why background work is held right now, or undefined. The budget hold comes first. Only a ledger
   *  meter has a window hold. */
  hold?(now?: number, work?: WorkTarget): Hold | undefined;
}

/** What the held work runs on. A model-scoped window (`model:fable`, `seven_day_opus`) holds only work on that model;
 *  work with no known model is never held by one (P0 fix 1). */
export interface WorkTarget {
  model?: string;
}

/** The model name a model-scoped window type names (lower case), or undefined for an all-model window. */
export function windowModel(type: string): string | undefined {
  if (type.startsWith("model:")) return type.slice(6).toLowerCase();
  if (type === "seven_day_opus") return "opus";
  if (type === "seven_day_sonnet") return "sonnet";
  return undefined;
}

/** True when a window of this type applies to the work: all-model windows always, model-scoped ones only on a match. */
export function windowAppliesTo(type: string, work?: WorkTarget): boolean {
  const m = windowModel(type);
  if (m === undefined) return true;
  return !!work?.model && work.model.toLowerCase().includes(m);
}

/** The in-memory meter (it counts what `note` records): tests and the bot's default parameter. The engine's meter
 *  reads the spend journal and has no `note`. */
export type NotedMeter = Meter & { note(usage: { costUsd?: number; turns?: number }, now?: number): void };
/** The journal meter (ADR-0090): no `note` (the journal is the record), and it can name its hold. */
export type LedgerMeter = Meter & { hold(now?: number, work?: WorkTarget): Hold | undefined };

/** Subtract whole percentage points before scaling so 70% leaves exactly 0.30 or $30 of $100.
 * Round-trip the percentage to avoid rounding fractional settings. */
function backgroundAllowance(reserve: number, total = 1): number {
  const pct = Math.round(reserve * 100);
  return pct / 100 === reserve ? (total * (100 - pct)) / 100 : total * (1 - reserve);
}

/**
 * `windowMs` omitted → charges accumulate forever (single ever-growing window).
 * `windowMs` set → a rolling window: charges older than `now - windowMs` roll off, so a
 * burst of background spend throttles for a while but never permanently.
 */
export function createMeter(opts: {
  windowBudgetUsd: number;
  reservePct: number;
  windowMs?: number;
}): NotedMeter {
  const available = backgroundAllowance(opts.reservePct, opts.windowBudgetUsd);
  const { windowMs } = opts;
  const charges: Array<{ at: number; usd: number }> = [];

  function spent(now: number = Date.now()): number {
    if (windowMs !== undefined) {
      const cutoff = now - windowMs;
      while (charges.length > 0 && charges[0].at < cutoff) charges.shift();
    }
    return charges.reduce((sum, c) => sum + c.usd, 0);
  }

  return {
    spent,
    allowance: () => available,
    remaining: (now = Date.now()) => Math.max(0, available - spent(now)),
    shouldThrottleBackground: (now = Date.now()) => spent(now) >= available,
    note: (usage, now = Date.now()) => {
      charges.push({ at: now, usd: usage.costUsd ?? 0 });
    },
  };
}

/** Which trigger a piece of work traces back to. `interactive` = the operator asked for it and is
 *  waiting (a message/command, and anything the engine does one hop from it on their behalf, like a
 *  dispatch the company makes while servicing that message). `background` = the engine started it
 *  while they were elsewhere (a loop fire, a scheduler tick, the secretary, the dream sweep, a
 *  customer-brief ingress run). It follows the ORIGINATING TRIGGER, never the mechanism — see
 *  docs/adr/0001-interactive-reserve-gates-background-work-only.md. */
export type WorkClass = "interactive" | "background";

/** The class for a launch that does not state one. Unclassified work is BACKGROUND on purpose: a
 *  missed wiring can then only over-protect the reserve — a visible hold that names its numbers and
 *  that the operator can bypass with `/open` — and can never silently switch the guard off. */
export const DEFAULT_WORK_CLASS: WorkClass = "background";

/** The ONE answer to "does the interactive reserve apply to this work?": true only when the work is
 *  BACKGROUND and the window is spent down to the reserve. Interactive work is never held, however
 *  far over the allowance the window is — that is what the reserve is being held for (ADR 0001). */
export function heldByReserve(
  workClass: WorkClass,
  meter: Pick<Meter, "shouldThrottleBackground">,
  now?: number,
  work?: WorkTarget,
): boolean {
  return workClass === "background" && meter.shouldThrottleBackground(now, work);
}

/** What a held background dispatch reports back. Names the real numbers so a hold diagnoses itself
 *  instead of looking like the engine being down, and says plainly that the work was DROPPED — the
 *  engine queues nothing and will not re-issue it. */
export function budgetHoldMessage(spentUsd: number, allowanceUsd: number): string {
  return (
    `⏸ Background work is on hold — $${spentUsd.toFixed(2)} of the $${allowanceUsd.toFixed(2)} background ` +
    `allowance is spent this window, and the rest is reserved for your own turns. This dispatch was ` +
    `NOT queued; re-send it after the window rolls off, or open the project yourself with /open — ` +
    `your own turns are never held. Raise \`budgetWindowUsd\` if this fires too often.`
  );
}

export type Hold =
  | { kind: "budget"; spentUsd: number; allowanceUsd: number }
  | { kind: "window"; type: string; share: number; /** epoch SECONDS, as the SDK reports it */ resetsAt: number }
  | { kind: "solo"; reason: "unknown" | "exhausted" | "overage" }
  /** The spend journal cannot be trusted, so the window's spend is unknown: it could not be read, or bookings keep failing. */
  | { kind: "journal"; failure: "read" | "write" }
  /** ADR-0113 §7: a window is over pace — its share is above the elapsed part plus the slack. */
  | { kind: "pace"; type: string; share: number; elapsed: number; /** epoch SECONDS */ resetsAt: number };

export type WindowHold = Extract<Hold, { kind: "window" }>;
export type PaceHold = Extract<Hold, { kind: "pace" }>;
export type WindowGuardSetting = "off" | "observe" | "enforce";

interface SoloPolicy {
  provider: string | undefined;
  maxSampleAgeMs: number;
}

/** Run only after the solo profile has separately checked the subscription path. Claude
 * readings cannot vouch for Codex. An interactive order can use reserved headroom, but a
 * known denial or evidence of extra billing still prevents launching on that account. */
export function soloWindowHold(o: SoloPolicy & WorkTarget & {
  workClass: WorkClass; now: number; limits: readonly RateLimitInfo[]; reservePct: number;
}): Hold | undefined {
  const unknown = { kind: "solo", reason: "unknown" } as const;
  const interactive = o.workClass === "interactive";
  if (o.provider === "codex") return interactive ? undefined : unknown;
  if (o.provider !== "subscription" || !Array.isArray(o.limits) || !Number.isFinite(o.now)) return unknown;
  if (!interactive && (!(o.reservePct >= 0 && o.reservePct <= 1) || !Number.isFinite(o.reservePct)
    || !Number.isSafeInteger(o.maxSampleAgeMs) || o.maxSampleAgeMs <= 0)) return unknown;

  const required = new Set(["five_hour", "seven_day"]);
  let worst: WindowHold | undefined;
  for (const l of o.limits) {
    if (!l || typeof l !== "object") return unknown;
    const { rateLimitType: type, sampledAt, resetsAt, utilization, status } = l;
    // An expired window cannot satisfy either required reading or hold a later one.
    if (typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt * 1000 <= o.now) continue;
    if (reportsOverage(l)) return { kind: "solo", reason: "overage" };
    if (type === "extra_usage" || (typeof type === "string" && !windowAppliesTo(type, o))) continue;
    const share = typeof utilization === "number" ? utilizationShare(utilization) : NaN;
    if (status === "rejected" || share >= 1) return { kind: "solo", reason: "exhausted" };
    if (interactive) continue;
    if (typeof type !== "string" || !type || typeof resetsAt !== "number" || !Number.isFinite(new Date(resetsAt * 1000).getTime())
      || typeof sampledAt !== "number" || !Number.isFinite(sampledAt) || sampledAt > o.now || o.now - sampledAt > o.maxSampleAgeMs
      || !Number.isFinite(share) || share < 0 || (status !== undefined && status !== "allowed" && status !== "allowed_warning")) return unknown;
    required.delete(type);
    if (share >= backgroundAllowance(o.reservePct) && (!worst || share > worst.share)) worst = { kind: "window", type, share, resetsAt };
  }
  return !interactive && required.size ? unknown : worst;
}

/**
 * The meter on the spend journal (ADR-0090). `spent` is the journal's USD over `windowMs`, so every
 * meter on one ledger agrees and a restart loses nothing. Background work is held when the window is
 * spent to the allowance (ADR-0001) or, with the guard on `enforce`, when a live limit window is at
 * or over `1 - reservePct`. A journal read that throws holds background work (fail closed) and is
 * reported once per outage; `heldByReserve` still keeps interactive work free.
 */
export function createLedgerMeter(o: {
  costUsdIn: (since: number, until: number) => number;
  windowBudgetUsd: number;
  reservePct: number | (() => number);
  windowMs: number;
  guard: () => WindowGuardSetting;
  limits: () => RateLimitInfo[];
  /** A strict solo profile always enforces the reserve and requires fresh readings. */
  solo?: () => SoloPolicy | undefined;
  onWouldHold?: (h: WindowHold | PaceHold) => void;
  /** ADR-0113 §7: the weekly pace rule, checked after the budget and the window line. Absent = no pace rule. */
  pace?: () => { mode: WindowGuardSetting; slack: number; windows: readonly string[]; facts(type: string, now: number): Pace | undefined };
  /** A pace window's share is missing or stale: called once per outage (the rule then holds nothing). */
  onPaceUnknown?: (type: string) => void;
  onError?: (e: unknown) => void;
  /** True while bookings keep failing (the spend book's count of failures in a row is at its limit): the journal is
   *  then stale, so background work is held (fail closed). Absent = never. */
  bookingFailing?: () => boolean;
  now?: () => number;
}): LedgerMeter {
  const clock = o.now ?? Date.now;
  const reported = new Set<string>();
  let failing = false;

  /** Reserve the whole window if the live setting is unavailable or invalid. */
  function reservePct(): number {
    try {
      const value = typeof o.reservePct === "function" ? o.reservePct() : o.reservePct;
      return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 1;
    } catch {
      return 1;
    }
  }

  function allowance(reserve = reservePct()): number {
    return backgroundAllowance(reserve, o.windowBudgetUsd);
  }

  function read(now: number): number | undefined {
    try {
      const usd = o.costUsdIn(now - o.windowMs, now);
      failing = false;
      return usd;
    } catch (e) {
      if (!failing) {
        failing = true;
        try {
          o.onError?.(e);
        } catch {
          // reporting must never break the guard
        }
      }
      return undefined;
    }
  }

  /** A probe that throws counts as failing: the guard must not break, and it fails closed. */
  function safely(probe: (() => boolean) | undefined): boolean {
    if (!probe) return false;
    try {
      return probe();
    } catch {
      return true;
    }
  }

  function windowHold(now: number, reserve: number, work?: WorkTarget): Hold | undefined {
    if (o.solo) {
      try {
        const profile = o.solo();
        if (profile) return soloWindowHold({
          ...profile, model: work?.model, now, limits: o.limits(), reservePct: reserve, workClass: "background",
        });
      } catch {
        return { kind: "solo", reason: "unknown" };
      }
    }
    const mode = o.guard();
    if (mode === "off") return undefined;
    let worst: WindowHold | undefined;
    for (const l of o.limits()) {
      if (typeof l.utilization !== "number" || typeof l.resetsAt !== "number" || !l.rateLimitType) continue;
      if (l.resetsAt * 1000 <= now) continue;
      if (!windowAppliesTo(l.rateLimitType, work)) continue;
      const share = utilizationShare(l.utilization);
      if (share < backgroundAllowance(reserve)) continue;
      if (!worst || share > worst.share) worst = { kind: "window", type: l.rateLimitType, share, resetsAt: l.resetsAt };
    }
    if (!worst) return undefined;
    if (mode === "observe") {
      const key = `${worst.type}:${worst.resetsAt}`;
      if (!reported.has(key)) {
        reported.add(key);
        try {
          o.onWouldHold?.(worst);
        } catch {
          // observing must never break the guard
        }
      }
      return undefined;
    }
    return worst;
  }

  const paceReported = new Set<string>();
  const paceOutage = new Set<string>();
  const quietly = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // reporting must never break the guard
    }
  };

  /** The pace rule: `observe` records once per window, reset and local day; `enforce` holds. A missing or stale share
   *  holds nothing (fail open: the USD budget still bounds background work) and is reported once per outage. */
  function paceHold(now: number, work?: WorkTarget): PaceHold | undefined {
    let p: ReturnType<NonNullable<typeof o.pace>> | undefined;
    try {
      p = o.pace?.();
    } catch {
      return undefined;
    }
    if (!p || p.mode === "off") return undefined;
    let worst: PaceHold | undefined;
    for (const type of p.windows) {
      if (!windowAppliesTo(type, work)) continue;
      let f: Pace | undefined;
      try {
        f = p.facts(type, now);
      } catch {
        f = undefined;
      }
      if (!f) {
        if (!paceOutage.has(type)) {
          paceOutage.add(type);
          quietly(() => o.onPaceUnknown?.(type));
        }
        continue;
      }
      paceOutage.delete(type);
      if (!overPace(f, p.slack)) continue;
      const h: PaceHold = { kind: "pace", type, share: f.share, elapsed: f.elapsed, resetsAt: f.resetsAt };
      if (!worst || h.share - h.elapsed > worst.share - worst.elapsed) worst = h;
    }
    if (!worst) return undefined;
    if (p.mode === "observe") {
      const key = `${worst.type}:${worst.resetsAt}:${dayKey(now)}`;
      if (!paceReported.has(key)) {
        paceReported.add(key);
        const seen = worst;
        quietly(() => o.onWouldHold?.(seen));
      }
      return undefined;
    }
    return worst;
  }

  function hold(now: number = clock(), work?: WorkTarget): Hold | undefined {
    const usd = read(now);
    if (usd === undefined) return { kind: "journal", failure: "read" };
    if (safely(o.bookingFailing)) return { kind: "journal", failure: "write" };
    const reserve = reservePct();
    const available = allowance(reserve);
    if (reserve === 1 || usd >= available) return { kind: "budget", spentUsd: usd, allowanceUsd: available };
    return windowHold(now, reserve, work) ?? paceHold(now, work);
  }

  return {
    spent: (now = clock()) => read(now) ?? allowance(),
    allowance: () => allowance(),
    remaining: (now = clock()) => {
      const usd = read(now);
      return usd === undefined ? 0 : Math.max(0, allowance() - usd);
    },
    hold,
    shouldThrottleBackground: (now = clock(), work) => hold(now, work) !== undefined,
  };
}

/** The hold text for a refused background dispatch. Numbers and times are LTR isolates. */
export function holdMessage(h: Hold, t: Translate = tEn): string {
  if (h.kind === "solo") return t(`usage.soloHold.${h.reason}`);
  if (h.kind === "budget") return budgetHoldMessage(h.spentUsd, h.allowanceUsd);
  if (h.kind === "journal") {
    return (
      `⏸ Background work is on hold — the spend journal could not be ${h.failure === "read" ? "read" : "written"}, ` +
      `so the engine cannot tell how much of the window is spent. This dispatch was NOT queued; re-send it once ` +
      `the journal works again, or open the project yourself with /open — your own turns are never held.`
    );
  }
  if (h.kind === "pace") {
    // Worded by the console catalogue (usage.paceHold), so the same text exists in English and Arabic; every number stays an LTR run.
    return t("usage.paceHold", {
      type: h.type,
      share: ltrIsolate(`${Math.round(h.share * 100)}%`),
      elapsed: ltrIsolate(`${Math.round(h.elapsed * 100)}%`),
      resets: ltrIsolate(new Date(h.resetsAt * 1000).toISOString()),
    });
  }
  return (
    `⏸ Background work is on hold — the ${h.type} limit window is at ${ltrIsolate(`${Math.round(h.share * 100)}%`)}, ` +
    `and the rest is reserved for your own turns. It resets at ${ltrIsolate(new Date(h.resetsAt * 1000).toISOString())}. ` +
    `This dispatch was NOT queued; re-send it after the window resets, or open the project yourself with /open — ` +
    `your own turns are never held.`
  );
}
