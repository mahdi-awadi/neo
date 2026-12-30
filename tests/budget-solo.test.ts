import { afterEach, expect, test } from "bun:test";
import { createLedgerMeter, heldByReserve, holdMessage, soloWindowHold, type WorkClass } from "../src/engine/budget";
import { translator } from "../src/engine/card-text";
import { bootSpend } from "../src/engine/efficiency-boot";
import { openLedger } from "../src/engine/ledger";
import { configurePlanUsage } from "../src/engine/plan-usage";
import { configureRateLimitSamples, configureSpend } from "../src/engine/spend-book";
import { createUsageMeter, type RateLimitInfo } from "../src/engine/usage";
import { USAGE_DEFAULTS } from "../src/engine/usage-cfg";
import AR from "../src/frontends/web/locales/ar/console.json";

const now = Date.parse("2026-11-17T12:00:00Z");
const maxSampleAgeMs = 60_000;
const reset = now / 1000 + 3600;
const five: RateLimitInfo = { rateLimitType: "five_hour", sampledAt: now, resetsAt: reset, utilization: 0.1 };
const seven: RateLimitInfo = { ...five, rateLimitType: "seven_day", utilization: 0.2 };
const policy = { provider: "subscription", maxSampleAgeMs };
const hold = (limits: RateLimitInfo[], workClass: WorkClass = "background", model?: string) =>
  soloWindowHold({ ...policy, reservePct: 0.2, limits, now, workClass, model });
const unknown = { kind: "solo", reason: "unknown" } as const;
const overage = { kind: "solo", reason: "overage" } as const;

afterEach(() => {
  configureSpend(undefined);
  configureRateLimitSamples(undefined);
  configurePlanUsage(USAGE_DEFAULTS.plan);
});

test("solo background needs two live, fresh Claude shares even with the ordinary guard off", () => {
  const meter = createLedgerMeter({
    costUsdIn: () => 0, windowBudgetUsd: 10, windowMs: 1000, reservePct: 0.2,
    guard: () => "off", limits: () => [five, seven], solo: () => policy,
  });
  expect(meter.hold(now)).toBeUndefined();
  expect(meter.hold(now + maxSampleAgeMs)).toBeUndefined();
  expect(meter.hold(now + maxSampleAgeMs + 1)).toEqual(unknown);
  expect(heldByReserve("interactive", meter, now + maxSampleAgeMs + 1)).toBe(false);
  expect(hold([])).toEqual(unknown);
  expect(hold([five])).toEqual(unknown);
  expect(hold([seven])).toEqual(unknown);
  expect(hold([five, { ...seven, utilization: 0 }])).toBeUndefined();
  for (const invalid of [
    { sampledAt: undefined }, { sampledAt: now + 1 }, { sampledAt: NaN }, { status: "unknown" },
    { resetsAt: undefined }, { resetsAt: now / 1000 }, { resetsAt: Infinity }, { resetsAt: Number.MAX_VALUE },
    { utilization: NaN }, { utilization: -0.01 }, { utilization: undefined },
  ]) expect(hold([five, { ...seven, ...invalid }])).toEqual(unknown);
});

test("solo reserve applies only to background work on the relevant model", () => {
  const opus = { ...five, rateLimitType: "seven_day_opus", utilization: 80 };
  const limits = [five, seven, opus];
  expect(hold(limits, "background", "claude-sonnet")).toBeUndefined();
  expect(hold(limits, "background", "claude-opus")).toMatchObject({ kind: "window", type: "seven_day_opus", share: 0.8 });
  expect(hold(limits, "interactive", "claude-opus")).toBeUndefined();
  expect(hold([five, { ...seven, utilization: 0.8 }])).toMatchObject({ kind: "window", type: "seven_day", share: 0.8 });
  expect(hold([five, seven, { ...opus, sampledAt: undefined }], "background", "claude-opus")).toEqual(unknown);
});

test("independently verified interactive launches can use the reserve but never a known exhausted window", () => {
  expect(hold([], "interactive")).toBeUndefined();
  for (const evidence of [{ utilization: 1 }, { utilization: 100 }, { status: "rejected", utilization: undefined }]) {
    const reached = { ...five, ...evidence };
    expect(hold([reached], "interactive")).toEqual({ kind: "solo", reason: "exhausted" });
    expect(hold([{ ...reached, resetsAt: now / 1000 }], "interactive")).toBeUndefined();
  }
});

test("overage evidence blocks both classes and survives a same-reset plan read", () => {
  for (const risk of [
    { isUsingOverage: true }, { overageInUse: true }, { overageEnabled: true },
    { overageStatus: "allowed" }, { overageStatus: "allowed_warning" },
  ]) {
    const usage = createUsageMeter({ projectsDir: "/nonexistent-neo", solo: true });
    usage.noteRateLimit({ ...five, ...risk });
    usage.noteRateLimit(five);
    expect(hold(usage.rateLimits(), "interactive")).toEqual(overage);
    expect(hold([...usage.rateLimits(), seven])).toEqual(overage);
  }
  expect(hold([{ rateLimitType: "extra_usage", utilization: 0.01 }], "interactive")).toEqual(overage);
  expect(hold([{ rateLimitType: "overage" }], "interactive")).toEqual(overage);
  expect(hold([{ ...five, overageStatus: "rejected" }, seven])).toBeUndefined();
  expect(hold([five, seven, { rateLimitType: "overage", resetsAt: now / 1000 }])).toBeUndefined();
});

test("a type-less SDK overage cannot slip past solo checks or masquerade as a quota window", () => {
  const usage = createUsageMeter({ projectsDir: "/nonexistent-neo", solo: true });
  const legacy = createUsageMeter({ projectsDir: "/nonexistent-neo" });
  for (const meter of [usage, legacy]) {
    meter.noteRateLimit(five);
    meter.noteRateLimit(seven);
    meter.noteRateLimit({ status: "allowed", isUsingOverage: true });
    meter.noteRateLimit({ status: "allowed" });
  }
  expect(hold(usage.rateLimits(), "interactive")).toEqual(overage);
  expect(hold(usage.rateLimits(), "background")).toEqual(overage);
  expect(usage.snapshot(now).rateLimits).toEqual([five, seven]);
  expect(legacy.rateLimits()).toEqual([five, seven]);
  usage.noteRateLimit({ overageEnabled: false });
  expect(hold(usage.rateLimits(), "background")).toBeUndefined();
});

test("solo boot guards Codex independently and rechecks the current provider and sample age", () => {
  const ledger = openLedger(":memory:");
  const usage = createUsageMeter({ projectsDir: "/nonexistent-neo" });
  const cfg = {
    budgetWindowUsd: 10, subscriptionInteractiveReservePct: 0.2, budgetWindowMs: 3600_000,
    solo: { enabled: false }, providers: { ownWork: "subscription" },
    usage: { ...USAGE_DEFAULTS, pace: { ...USAGE_DEFAULTS.pace, maxSampleAgeMs } },
  };
  const { meter } = bootSpend({ ledger, usage, cfg: () => cfg, now: () => now });
  expect(meter.hold()).toBeUndefined();
  cfg.solo.enabled = true;
  expect(meter.hold()).toEqual(unknown);
  usage.noteRateLimit(five);
  usage.noteRateLimit(seven);
  expect(meter.hold()).toBeUndefined();
  expect(meter.hold(now + maxSampleAgeMs + 1)).toEqual(unknown);
  cfg.providers.ownWork = "codex";
  expect(meter.hold()).toEqual(unknown);
  expect(soloWindowHold({ ...policy, provider: "codex", limits: [{ ...five, status: "rejected" }], now, reservePct: 0.2, workClass: "interactive" })).toBeUndefined();
  cfg.solo.enabled = false;
  expect(meter.hold()).toBeUndefined();
});

test("solo holds fail closed on a broken reader or reserve and have EN and AR messages", () => {
  const meter = createLedgerMeter({
    costUsdIn: () => 0, windowBudgetUsd: 10, windowMs: 1000, reservePct: 0.2,
    guard: () => "enforce", limits: () => { throw Error("broken"); }, solo: () => policy,
  });
  expect(meter.hold(now)).toEqual(unknown);
  for (const reservePct of [NaN, -1, 1.1]) expect(soloWindowHold({
    ...policy, limits: [five, seven], now, reservePct, workClass: "background",
  })).toEqual(unknown);
  for (const reason of ["unknown", "exhausted", "overage"] as const) {
    expect(holdMessage({ kind: "solo", reason })).toContain("Solo");
    expect(holdMessage({ kind: "solo", reason }, translator(AR))).toMatch(/[؀-ۿ]/);
  }
});
