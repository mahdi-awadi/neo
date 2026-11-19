// P0 T7 (ADR-0113 §7, spec §5 0.5, A8): the weekly pace rule of the journal meter, its boot wiring and the PaceSignal.
import { afterEach, describe, expect, test } from "bun:test";
import { createLedgerMeter, heldByReserve, holdMessage, type Hold } from "../src/engine/budget";
import { ltrIsolate } from "../src/engine/bidi";
import { SPEND_DEFAULTS, type SpendCfg } from "../src/engine/efficiency-cfg";
import { bootSpend } from "../src/engine/efficiency-boot";
import type { PaceSignal } from "../src/engine/golden-loop";
import { openLedger } from "../src/engine/ledger";
import { createPaceSignal, type Pace } from "../src/engine/pace";
import { claimPlanUsage, configurePlanUsage } from "../src/engine/plan-usage";
import { configureRateLimitSamples, configureSpend } from "../src/engine/spend-book";
import { USAGE_DEFAULTS, type UsageCfg } from "../src/engine/usage-cfg";
import { createUsageMeter, type RateLimitInfo } from "../src/engine/usage";

const H = 3_600_000;
const DAY = 24 * H;
const NOW = Date.parse("2026-11-17T12:00:00Z");
const R = (NOW + 2.4 * DAY) / 1000;
/** Elapsed part with 2.4 days left of 7: 0.657. */
const pace = (share: number, type = "seven_day"): Pace => ({ type, share, resetsAt: R, sampledAt: NOW, elapsed: 1 - 2.4 / 7, daysLeft: 2.4 });

afterEach(() => {
  configureSpend(undefined);
  configureRateLimitSamples(undefined);
  configurePlanUsage({ read: false, everyMs: 3_600_000, timeoutMs: 5000 });
});

function make(o: { mode: "off" | "observe" | "enforce"; facts: (type: string) => Pace | undefined; usd?: number; window?: RateLimitInfo[] }) {
  const would: Hold[] = [];
  const unknown: string[] = [];
  const m = createLedgerMeter({
    costUsdIn: () => o.usd ?? 0, windowBudgetUsd: 10, reservePct: 0.2, windowMs: H,
    guard: () => (o.window ? "enforce" : "off"), limits: () => o.window ?? [],
    pace: () => ({ mode: o.mode, slack: 0.05, windows: ["seven_day"], facts: (type) => o.facts(type) }),
    onWouldHold: (h) => void would.push(h),
    onPaceUnknown: (type) => void unknown.push(type),
    now: () => NOW,
  });
  return { m, would, unknown };
}

describe("pace rule", () => {
  test("enforce holds background work over pace (A8)", () => {
    const { m } = make({ mode: "enforce", facts: () => pace(0.75) });
    const h = m.hold(NOW)!;
    expect(h).toEqual({ kind: "pace", type: "seven_day", share: 0.75, elapsed: 1 - 2.4 / 7, resetsAt: R });
    expect(heldByReserve("background", m, NOW)).toBe(true);
    const text = holdMessage(h);
    expect(text).toContain(ltrIsolate("75%"));
    expect(text).toContain(ltrIsolate("66%"));
    expect(text).toContain("NOT queued");
    // On pace: nothing held.
    expect(make({ mode: "enforce", facts: () => pace(0.70) }).m.hold(NOW)).toBeUndefined();
  });

  test("observe records once per day and holds nothing", () => {
    const { m, would } = make({ mode: "observe", facts: () => pace(0.75) });
    expect(m.hold(NOW)).toBeUndefined();
    expect(m.hold(NOW + H)).toBeUndefined();
    expect(would).toEqual([{ kind: "pace", type: "seven_day", share: 0.75, elapsed: 1 - 2.4 / 7, resetsAt: R }]);
    m.hold(NOW + DAY); // the next local day records again
    expect(would).toHaveLength(2);
  });

  test("interactive work is never held over pace", () => {
    const { m } = make({ mode: "enforce", facts: () => pace(0.99) });
    expect(heldByReserve("interactive", m, NOW)).toBe(false);
  });

  test("missing share holds nothing and reports once", () => {
    let known: Pace | undefined;
    const { m, unknown } = make({ mode: "enforce", facts: () => known });
    expect(m.hold(NOW)).toBeUndefined();
    expect(m.hold(NOW + H)).toBeUndefined();
    expect(unknown).toEqual(["seven_day"]);
    known = pace(0.5);
    m.hold(NOW + 2 * H);
    known = undefined;
    m.hold(NOW + 3 * H); // a new outage reports again
    expect(unknown).toEqual(["seven_day", "seven_day"]);
  });

  test("off ignores pace", () => {
    const { m, would, unknown } = make({ mode: "off", facts: () => pace(0.99) });
    expect(m.hold(NOW)).toBeUndefined();
    expect(would).toEqual([]);
    expect(unknown).toEqual([]);
  });

  test("the reserve-line rule still wins first", () => {
    const window: RateLimitInfo[] = [{ rateLimitType: "five_hour", utilization: 0.9, resetsAt: NOW / 1000 + 3600 }];
    expect(make({ mode: "enforce", facts: () => pace(0.99), window }).m.hold(NOW)?.kind).toBe("window");
    expect(make({ mode: "enforce", facts: () => pace(0.99), usd: 9 }).m.hold(NOW)?.kind).toBe("budget");
  });
});

describe("boot and the pace signal", () => {
  const BASE = { budgetWindowUsd: 10, subscriptionInteractiveReservePct: 0.2, budgetWindowMs: H };

  test("bootSpend wires the pace guard from config, configures the plan read and seeds the shares", () => {
    const ledger = openLedger(":memory:");
    ledger.recordEvent("rate_limit_sample", { data: { type: "seven_day", utilization: 0.40, resetsAt: R, status: null, via: "usage" }, at: NOW - DAY });
    ledger.recordEvent("rate_limit_sample", { data: { type: "seven_day", utilization: 0.75, resetsAt: R, status: null, via: "usage" }, at: NOW - H });
    ledger.recordEvent("rate_limit_sample", { data: { type: "seven_day", utilization: null, resetsAt: R, status: "allowed" }, at: NOW - 1000 });
    const usage = createUsageMeter({ projectsDir: "/nonexistent-neo" });
    let spend: SpendCfg = { ...SPEND_DEFAULTS, paceGuard: "enforce" };
    const u: UsageCfg = { ...USAGE_DEFAULTS, plan: { read: true, everyMs: 1000, timeoutMs: 100 } };
    const out = bootSpend({ ledger, usage, cfg: () => ({ ...BASE, spend, usage: u }), now: () => NOW });
    expect(usage.rateLimits().find((l) => l.rateLimitType === "seven_day")?.utilization).toBe(0.75); // sample, then share
    expect(claimPlanUsage(NOW)).toBe(true);
    expect(out.meter.hold(NOW)?.kind).toBe("pace");
    spend = { ...SPEND_DEFAULTS, paceGuard: "observe" };
    expect(out.meter.hold(NOW)).toBeUndefined();
    expect(ledger.listEvents({ kind: "window_guard_would_hold" }).map((e) => e.data?.rule)).toEqual(["pace"]);
    // The golden loop's PaceSignal: over pace says no, whatever the guard mode.
    const signal: PaceSignal = out.paceSignal;
    expect(signal.paceAllowsBackground(NOW).ok).toBe(false);
  });

  test("the pace signal says yes only with a known share on pace and no hold", () => {
    const hold: { h?: Hold } = {};
    let facts: Pace | undefined = pace(0.5);
    const signal: PaceSignal = createPaceSignal({ meter: { hold: () => hold.h }, windows: () => ["seven_day"], slack: () => 0.05, facts: () => facts });
    expect(signal.paceAllowsBackground(NOW)).toEqual({ ok: true, reason: expect.stringContaining("on pace") });
    facts = undefined;
    expect(signal.paceAllowsBackground(NOW)).toEqual({ ok: false, reason: expect.stringContaining("unknown") });
    facts = pace(0.5);
    hold.h = { kind: "budget", spentUsd: 9, allowanceUsd: 8 };
    expect(signal.paceAllowsBackground(NOW).ok).toBe(false);
  });
});

describe("pace hold text (P0 fix 3)", () => {
  const h: Hold = { kind: "pace", type: "seven_day", share: 0.75, elapsed: 0.657, resetsAt: R };
  const iso = ltrIsolate(new Date(R * 1000).toISOString());

  test("the catalogue has the pace hold text in en and ar", async () => {
    const en = (await import("../src/frontends/web/locales/en/console.json")).default as unknown as { usage: Record<string, string> };
    const ar = (await import("../src/frontends/web/locales/ar/console.json")).default as unknown as { usage: Record<string, string> };
    expect(en.usage.paceHold).toContain("{{share}}");
    expect(ar.usage.paceHold).toMatch(/[؀-ۿ]/);
    for (const slot of ["{{type}}", "{{share}}", "{{elapsed}}", "{{resets}}"]) expect(ar.usage.paceHold).toContain(slot);
  });
  test("the Arabic text keeps every number in an LTR isolate", async () => {
    const { translator } = await import("../src/engine/card-text");
    const ar = (await import("../src/frontends/web/locales/ar/console.json")).default;
    const text = holdMessage(h, translator(ar));
    expect(text).toMatch(/[؀-ۿ]/);
    expect(text).toContain(ltrIsolate("75%"));
    expect(text).toContain(ltrIsolate("66%"));
    expect(text).toContain(iso);
    expect(text).toContain("`spend.paceGuard`");
  });
  test("the default is English and unchanged", () => {
    expect(holdMessage(h)).toContain("ahead of pace");
    expect(holdMessage(h)).toContain("NOT queued");
  });
});
