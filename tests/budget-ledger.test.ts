import { describe, expect, test } from "bun:test";
import { createLedgerMeter, createMeter, heldByReserve, holdMessage, budgetHoldMessage, type Hold } from "../src/engine/budget";
import type { RateLimitInfo } from "../src/engine/usage";
import { ltrIsolate } from "../src/engine/bidi";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000; // ms
const FUTURE_S = NOW / 1000 + 3600;
const PAST_S = NOW / 1000 - 3600;

type Row = { at: number; usd: number };
function journal(rows: Row[]) {
  return (since: number, until: number) => rows.filter((r) => r.at >= since && r.at <= until).reduce((s, r) => s + r.usd, 0);
}
function make(over: Partial<Parameters<typeof createLedgerMeter>[0]> = {}) {
  return createLedgerMeter({
    costUsdIn: journal([]),
    windowBudgetUsd: 10,
    reservePct: 0.2,
    windowMs: HOUR,
    guard: () => "off",
    limits: () => [],
    ...over,
  });
}

describe("interactive reserve boundaries", () => {
  test("both $100 meters hold exactly at every whole-percent cutoff", () => {
    for (let pct = 1; pct < 100; pct++) {
      const cutoff = 100 - pct;
      const opts = { windowBudgetUsd: 100, reservePct: pct / 100 };
      let spent = cutoff - 0.01;
      const memory = createMeter(opts);
      const ledger = make({ ...opts, costUsdIn: () => spent });
      memory.note({ costUsd: spent }, NOW);
      for (const meter of [memory, ledger]) {
        expect(meter.allowance()).toBe(cutoff);
        expect(meter.shouldThrottleBackground(NOW)).toBe(false);
      }
      memory.note({ costUsd: cutoff - spent }, NOW);
      spent = cutoff;
      for (const meter of [memory, ledger]) {
        expect(meter.remaining(NOW)).toBe(0);
        expect(meter.shouldThrottleBackground(NOW)).toBe(true);
        expect(heldByReserve("interactive", meter, NOW)).toBe(false);
      }
    }
  });

  for (const solo of [false, true]) {
    test(`${solo ? "Solo" : "enforced"} windows hold exactly at every whole-percent cutoff`, () => {
      let reserve = 0;
      let utilization = 0;
      const meter = make({
        reservePct: () => reserve,
        guard: () => solo ? "off" : "enforce",
        solo: () => solo ? { provider: "subscription", maxSampleAgeMs: HOUR } : undefined,
        limits: () => ["five_hour", "seven_day"].map((rateLimitType) => ({
          rateLimitType, utilization, resetsAt: FUTURE_S, sampledAt: NOW,
        })),
      });
      for (let pct = 1; pct < 100; pct++) {
        reserve = pct / 100;
        const cutoff = (100 - pct) / 100;
        utilization = cutoff - Number.EPSILON;
        expect(meter.hold(NOW)).toBeUndefined();
        utilization = cutoff;
        expect(meter.hold(NOW)).toMatchObject({ kind: "window", share: cutoff });
      }
    });
  }

  test("fractional percentages keep their original precision", () => {
    const opts = { windowBudgetUsd: 100, reservePct: 0.7045 };
    const share = 1 - opts.reservePct;
    const ledger = make({ ...opts, guard: () => "enforce", limits: () => [
      { rateLimitType: "five_hour", utilization: share, resetsAt: FUTURE_S },
    ] });
    expect(createMeter(opts).allowance()).toBe(100 * share);
    expect(ledger.allowance()).toBe(100 * share);
    expect(ledger.hold(NOW)?.kind).toBe("window");
  });
});

describe("ledger meter: spent and allowance (A.9)", () => {
  const rows = [
    { at: NOW - 2 * HOUR, usd: 5 }, // rolled off
    { at: NOW - 30 * 60_000, usd: 3 },
    { at: NOW - 10 * 60_000, usd: 2.5 },
  ];
  test("spent is the journal USD over the window; allowance as before", () => {
    const m = make({ costUsdIn: journal(rows) });
    expect(m.spent(NOW)).toBe(5.5);
    expect(m.allowance()).toBeCloseTo(8);
    expect(m.remaining(NOW)).toBeCloseTo(2.5);
    expect("note" in m).toBe(false);
  });
  test("a second meter on the same journal agrees", () => {
    const a = make({ costUsdIn: journal(rows) });
    const b = make({ costUsdIn: journal(rows) });
    expect(b.spent(NOW)).toBe(a.spent(NOW));
    expect(b.shouldThrottleBackground(NOW)).toBe(a.shouldThrottleBackground(NOW));
  });
  test("throttles at the allowance and not below; heldByReserve spares interactive work", () => {
    const under = make({ costUsdIn: journal([{ at: NOW - 1, usd: 7.99 }]) });
    const over = make({ costUsdIn: journal([{ at: NOW - 1, usd: 8 }]) });
    expect(under.shouldThrottleBackground(NOW)).toBe(false);
    expect(over.shouldThrottleBackground(NOW)).toBe(true);
    expect(heldByReserve("background", over, NOW)).toBe(true);
    expect(heldByReserve("interactive", over, NOW)).toBe(false);
    expect(heldByReserve("background", under, NOW)).toBe(false);
  });
  test("now defaults to the injected clock", () => {
    const m = make({ costUsdIn: journal([{ at: NOW - 1, usd: 9 }]), now: () => NOW });
    expect(m.shouldThrottleBackground()).toBe(true);
    expect(m.hold()).toEqual({ kind: "budget", spentUsd: 9, allowanceUsd: 8 } satisfies Hold);
  });
  test("a thrown read holds background work once-reported, never interactive", () => {
    const errs: unknown[] = [];
    const m = make({
      costUsdIn: () => {
        throw new Error("db gone");
      },
      onError: (e) => errs.push(e),
    });
    expect(m.shouldThrottleBackground(NOW)).toBe(true);
    expect(m.hold(NOW)).toEqual({ kind: "journal", failure: "read" } satisfies Hold);
    expect(m.spent(NOW)).toBeCloseTo(8);
    expect(errs.length).toBe(1);
    expect(heldByReserve("background", m, NOW)).toBe(true);
    expect(heldByReserve("interactive", m, NOW)).toBe(false);
  });
});

describe("ledger meter: live interactive reserve", () => {
  test("changing the reserve updates allowance, remaining and dollar holds immediately", () => {
    let reserve = 0.2;
    const m = make({ reservePct: () => reserve, costUsdIn: () => 6 });
    expect(m.allowance()).toBe(8);
    expect(m.remaining(NOW)).toBe(2);
    expect(m.hold(NOW)).toBeUndefined();
    reserve = 0.5;
    expect(m.allowance()).toBe(5);
    expect(m.remaining(NOW)).toBe(0);
    expect(m.hold(NOW)).toEqual({ kind: "budget", spentUsd: 6, allowanceUsd: 5 });
    reserve = 0;
    expect(m.remaining(NOW)).toBe(4);
    expect(m.shouldThrottleBackground(NOW)).toBe(false);
  });

  for (const solo of [false, true]) {
    test(`${solo ? "Solo" : "enforced"} windows use one current reserve per check`, () => {
      let reserve = 0.2;
      let calls = 0;
      const m = make({
        reservePct: () => { calls++; return reserve; },
        guard: () => solo ? "off" : "enforce",
        solo: () => solo ? { provider: "subscription", maxSampleAgeMs: HOUR } : undefined,
        limits: () => ["five_hour", "seven_day"].map((rateLimitType) => ({
          rateLimitType, utilization: 0.75, resetsAt: FUTURE_S, sampledAt: NOW,
        })),
      });
      expect(m.hold(NOW)).toBeUndefined();
      reserve = 0.25;
      expect(m.hold(NOW)).toMatchObject({ kind: "window", share: 0.75 });
      reserve = 0.2;
      expect(m.shouldThrottleBackground(NOW)).toBe(false);
      expect(calls).toBe(3);
    });
  }

  test("invalid or throwing getters reserve everything until recovery", () => {
    let reserve: number | undefined;
    const m = make({ reservePct: () => {
      if (reserve === undefined) throw new Error("config unavailable");
      return reserve;
    } });
    for (reserve of [undefined, NaN, Infinity, -0.1, 1.1, 1]) {
      expect(m.allowance()).toBe(0);
      expect(m.remaining(NOW)).toBe(0);
      expect(m.shouldThrottleBackground(NOW)).toBe(true);
      expect(heldByReserve("interactive", m, NOW)).toBe(false);
    }
    reserve = 0.2;
    expect(m.shouldThrottleBackground(NOW)).toBe(false);
  });

  test("a failed journal read falls back to the current allowance", () => {
    let reserve = 0.2;
    const m = make({ reservePct: () => reserve, costUsdIn: () => { throw new Error("offline"); } });
    expect(m.spent(NOW)).toBe(8);
    reserve = 0.5;
    expect(m.spent(NOW)).toBe(5);
    expect(m.remaining(NOW)).toBe(0);
    expect(m.hold(NOW)).toEqual({ kind: "journal", failure: "read" });
  });
});

describe("ledger meter: booking failures (review 18)", () => {
  test("a journal that cannot be booked holds background work, never interactive; a recovery lifts it", () => {
    let failing = true;
    const m = make({ bookingFailing: () => failing });
    expect(m.hold(NOW)).toEqual({ kind: "journal", failure: "write" } satisfies Hold);
    expect(m.shouldThrottleBackground(NOW)).toBe(true);
    expect(heldByReserve("background", m, NOW)).toBe(true);
    expect(heldByReserve("interactive", m, NOW)).toBe(false);
    failing = false;
    expect(m.hold(NOW)).toBeUndefined();
    expect(m.shouldThrottleBackground(NOW)).toBe(false);
  });
});

describe("ledger meter: window guard (A.10)", () => {
  const limits = (u: number, resetsAt = FUTURE_S, type = "five_hour"): RateLimitInfo[] => [{ rateLimitType: type, utilization: u, resetsAt }];

  test("off never holds", () => {
    const m = make({ limits: () => limits(0.99) });
    expect(m.shouldThrottleBackground(NOW)).toBe(false);
    expect(m.hold(NOW)).toBeUndefined();
  });
  test("enforce holds at or over 1 - reservePct, not below", () => {
    const at = make({ guard: () => "enforce", limits: () => limits(0.8) });
    const below = make({ guard: () => "enforce", limits: () => limits(0.79) });
    expect(at.shouldThrottleBackground(NOW)).toBe(true);
    expect(at.hold(NOW)).toEqual({ kind: "window", type: "five_hour", share: 0.8, resetsAt: FUTURE_S });
    expect(below.shouldThrottleBackground(NOW)).toBe(false);
    expect(heldByReserve("interactive", at, NOW)).toBe(false);
    expect(heldByReserve("background", at, NOW)).toBe(true);
  });
  test("the budget hold comes first", () => {
    const m = make({ guard: () => "enforce", limits: () => limits(0.95), costUsdIn: journal([{ at: NOW - 1, usd: 9 }]) });
    expect(m.hold(NOW)?.kind).toBe("budget");
  });
  test("a stale window is ignored", () => {
    const m = make({ guard: () => "enforce", limits: () => limits(0.99, PAST_S) });
    expect(m.hold(NOW)).toBeUndefined();
  });
  test("a percent value is divided by 100", () => {
    const m = make({ guard: () => "enforce", limits: () => limits(85) });
    expect(m.hold(NOW)).toMatchObject({ kind: "window", share: 0.85 });
    const low = make({ guard: () => "enforce", limits: () => limits(50) });
    expect(low.hold(NOW)).toBeUndefined();
  });
  test("a window without utilization or reset is ignored; the fullest window is named", () => {
    const m = make({
      guard: () => "enforce",
      limits: () => [{ rateLimitType: "five_hour" }, { rateLimitType: "seven_day", utilization: 0.9, resetsAt: FUTURE_S + 1 }, { rateLimitType: "seven_day_opus", utilization: 0.95, resetsAt: FUTURE_S + 2 }],
    });
    expect(m.hold(NOW, { model: "claude-opus-4-7" })).toMatchObject({ type: "seven_day_opus", share: 0.95 });
  });
  test("observe never holds and reports once per (type, reset)", () => {
    const seen: Array<Extract<Hold, { kind: "window" | "pace" }>> = [];
    let reset = FUTURE_S;
    const m = make({ guard: () => "observe", limits: () => limits(0.9, reset), onWouldHold: (h) => seen.push(h) });
    expect(m.shouldThrottleBackground(NOW)).toBe(false);
    expect(m.hold(NOW)).toBeUndefined();
    m.hold(NOW);
    expect(seen.length).toBe(1);
    reset = FUTURE_S + 5000;
    m.hold(NOW);
    expect(seen.length).toBe(2);
  });
  test("the guard mode is read at each call", () => {
    let mode: "off" | "enforce" = "off";
    const m = make({ guard: () => mode, limits: () => limits(0.9) });
    expect(m.shouldThrottleBackground(NOW)).toBe(false);
    mode = "enforce";
    expect(m.shouldThrottleBackground(NOW)).toBe(true);
  });
});

describe("holdMessage", () => {
  test("the budget text is today's text", () => {
    expect(holdMessage({ kind: "budget", spentUsd: 8.5, allowanceUsd: 8 })).toBe(budgetHoldMessage(8.5, 8));
  });
  test("a journal hold says the journal could not be read or written, with no spent-of-spent figure", () => {
    const read = holdMessage({ kind: "journal", failure: "read" });
    expect(read).toContain("could not be read");
    expect(read).not.toMatch(/\$\d/);
    expect(read).toContain("NOT queued");
    expect(holdMessage({ kind: "journal", failure: "write" })).toContain("could not be written");
  });
  test("the window text names the window, share and reset as LTR isolates", () => {
    const t = holdMessage({ kind: "window", type: "five_hour", share: 0.85, resetsAt: FUTURE_S });
    expect(t).toContain("five_hour");
    expect(t).toContain(ltrIsolate("85%"));
    expect(t).toContain(new Date(FUTURE_S * 1000).toISOString());
    expect(t).toContain("NOT queued");
    expect(t).toContain("/open");
  });
});

describe("ledger meter: model-scoped windows hold only their own model (P0 fix 1)", () => {
  const lim = (type: string): RateLimitInfo[] => [{ rateLimitType: type, utilization: 0.9, resetsAt: FUTURE_S }];
  const mk = (type: string) => make({ guard: () => "enforce", limits: () => lim(type) });

  test("a model window at the reserve line holds no work when the model is unknown", () => {
    for (const t of ["model:fable", "seven_day_opus", "seven_day_sonnet"]) {
      const m = mk(t);
      expect(m.hold(NOW)).toBeUndefined();
      expect(m.shouldThrottleBackground(NOW)).toBe(false);
    }
  });
  test("a model window holds background work that runs on that model, and no other", () => {
    expect(mk("model:fable").hold(NOW, { model: "claude-fable-4" })).toMatchObject({ kind: "window", type: "model:fable" });
    expect(mk("model:fable").hold(NOW, { model: "claude-sonnet-5-5" })).toBeUndefined();
    expect(mk("seven_day_opus").shouldThrottleBackground(NOW, { model: "claude-opus-4-7" })).toBe(true);
    expect(heldByReserve("background", mk("seven_day_opus"), NOW, { model: "claude-sonnet-5-5" })).toBe(false);
    expect(heldByReserve("interactive", mk("model:fable"), NOW, { model: "fable" })).toBe(false);
  });
  test("an all-model window still holds everything", () => {
    expect(mk("seven_day").hold(NOW)).toMatchObject({ kind: "window", type: "seven_day" });
  });
});
