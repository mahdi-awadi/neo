// P0 T7 (ADR-0113 §6, spec §4, A9): pace arithmetic on reported shares. Pure.
import { expect, test } from "bun:test";
import type { EngineEvent } from "../src/engine/ledger";
import { currentPace, overPace, paceOf, shareSamples, WINDOW_LENGTH_MS, type ShareSample } from "../src/engine/pace";
import { USAGE_DEFAULTS } from "../src/engine/usage-cfg";

const H = 3_600_000;
const DAY = 24 * H;
const WEEK = WINDOW_LENGTH_MS.seven_day;
const NOW = Date.parse("2026-11-17T12:00:00Z");
/** A reset 2.4 days after NOW (epoch s). */
const R = (NOW + 2.4 * DAY) / 1000;
const s = (share: number, at: number, resetsAt = R, type = "seven_day"): ShareSample => ({ type, share, resetsAt, at });
const MAX_AGE = 3 * H;

test("elapsed part from reset and window length", () => {
  const p = paceOf([s(0.5, NOW - H)], "seven_day", NOW, MAX_AGE)!;
  expect(p.elapsed).toBeCloseTo(1 - 2.4 / 7);
  expect(WINDOW_LENGTH_MS.five_hour).toBe(5 * H);
  const five = paceOf([s(0.2, NOW, NOW / 1000 + 3600, "five_hour")], "five_hour", NOW, MAX_AGE)!;
  expect(five.elapsed).toBeCloseTo(0.8);
});

test("gain over 24 hours from the sample nearest 24 hours ago", () => {
  const p = paceOf([s(0.30, NOW - 30 * H), s(0.40, NOW - DAY), s(0.50, NOW - 10 * H), s(0.58, NOW - H)], "seven_day", NOW, MAX_AGE)!;
  expect(p.share).toBe(0.58);
  expect(p.sampledAt).toBe(NOW - H);
  expect(p.gained24h).toBeCloseTo(0.18 * DAY / (DAY - H)); // the rate over the span from that sample to the newest
});

test("young window uses zero at the window start", () => {
  const reset = (NOW + WEEK - 10 * H) / 1000; // the window started 10 h ago
  const p = paceOf([s(0.10, NOW, reset)], "seven_day", NOW, MAX_AGE)!;
  expect(p.gained24h).toBeCloseTo(0.10 * DAY / (10 * H));
  expect(p.projected).toBeCloseTo(0.10 + (0.10 / (10 * H)) * (WEEK - 10 * H));
});

test("projection 0.40 → 0.58 with 2.4 days left is 1.012 (A9)", () => {
  const p = paceOf([s(0.40, NOW - DAY), s(0.58, NOW)], "seven_day", NOW, MAX_AGE)!;
  expect(p.gained24h).toBeCloseTo(0.18);
  expect(p.projected).toBeCloseTo(1.012);
  expect(overPace(p, 0.05)).toBe(false); // 0.58 against 0.657 elapsed
  expect(overPace({ ...p, share: 0.71 }, 0.05)).toBe(true);
});

test("stale share gives undefined", () => {
  expect(paceOf([s(0.5, NOW - 4 * H)], "seven_day", NOW, MAX_AGE)).toBeUndefined();
  expect(paceOf([], "seven_day", NOW, MAX_AGE)).toBeUndefined();
  expect(paceOf([s(0.5, NOW, NOW / 1000 - 1)], "seven_day", NOW, MAX_AGE)).toBeUndefined(); // the window has reset
  expect(paceOf([s(0.5, NOW, R, "extra_usage")], "extra_usage", NOW, MAX_AGE)).toBeUndefined(); // not a timed window
});

test("samples of another reset are ignored", () => {
  const p = paceOf([s(0.95, NOW - DAY, R - 7 * 86_400), s(0.58, NOW)], "seven_day", NOW, MAX_AGE)!;
  // The old window's sample is not the base: the young-window rule cannot apply (the window is 4.6 days old), so no gain.
  expect(p.gained24h).toBeUndefined();
  expect(p.projected).toBeUndefined();
  expect(p.share).toBe(0.58);
});

test("days left rounds down to one decimal", () => {
  const p = paceOf([s(0.5, NOW)], "seven_day", NOW + 0.09 * DAY, MAX_AGE)!;
  expect(p.daysLeft).toBe(2.3);
});

test("shareSamples reads numbered rate-limit samples and currentPace covers the pace windows and model windows", () => {
  const ev = (at: number, data: Record<string, unknown>): EngineEvent => ({ kind: "rate_limit_sample", at, data });
  const events = [
    ev(NOW - DAY, { type: "seven_day", utilization: 0.4, resetsAt: R, status: "allowed_warning" }),
    ev(NOW - H, { type: "seven_day", utilization: 58, resetsAt: R, status: null, via: "usage" }), // a percent is normalised
    ev(NOW - H, { type: "seven_day", utilization: null, resetsAt: R, status: "allowed" }),
    ev(NOW - H, { type: "model:fable", utilization: 0.39, resetsAt: R, status: null, via: "usage" }),
    { kind: "other", at: NOW, data: { type: "seven_day", utilization: 0.9, resetsAt: R } },
  ];
  expect(shareSamples(events).map((x) => [x.type, x.share])).toEqual([["seven_day", 0.4], ["seven_day", 0.58], ["model:fable", 0.39]]);
  const got = currentPace({ ledger: { listEvents: () => events }, limits: () => [], cfg: () => USAGE_DEFAULTS, now: NOW });
  expect(got.map((p) => p.type)).toEqual(["seven_day", "model:fable"]);
  expect(got[0].projected).toBeGreaterThan(1);
});
