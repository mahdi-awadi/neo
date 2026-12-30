// P0 T6 (ADR-0113 §4, spec §3.3, §5 0.2, A7): the plan-usage adapter and the runner's read after a result.
import { afterEach, expect, test } from "bun:test";
import { claimPlanUsage, configurePlanUsage, parsePlanUsage, PLAN_USAGE_METHOD, readPlanUsage } from "../src/engine/plan-usage";
import { runOrder, type RunHandlers } from "../src/engine/session-runner";
import { configureRateLimitSamples, type RateLimitSampleData } from "../src/engine/spend-sink";
import type { RateLimitInfo } from "../src/engine/usage";
import type { Order } from "../src/types";

afterEach(() => {
  configurePlanUsage({ read: false, everyMs: 3_600_000, timeoutMs: 5000 });
  configureRateLimitSamples(undefined);
});

/** The shape the live probe saw (docs/sdk-notes.md, P0 probes), money fields included. */
const ANSWER = {
  session: { total_cost_usd: 1.5 },
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: null,
    seven_day: { utilization: 61, resets_at: "2026-11-19T22:59:59.622828+00:00" },
    seven_day_opus: { utilization: null, resets_at: null },
    tangelo: null,
    limits: {},
    model_scoped: [{ display_name: "Fable", utilization: 39, resets_at: "2026-11-19T23:00:00.430673+00:00" }],
    extra_usage: { is_enabled: true, monthly_limit: 777, used_credits: 333, utilization: 12, currency: "USD" },
  },
  behaviors: null,
};
const RESET = Date.parse("2026-11-19T23:00:00Z") / 1000;

test("parse converts percent to a fraction and ISO to epoch seconds", () => {
  const p = parsePlanUsage(ANSWER)!;
  expect(p.available).toBe(true);
  expect(p.subscriptionType).toBe("max");
  const week = p.windows.find((w) => w.type === "seven_day")!;
  expect(week.utilization).toBeCloseTo(0.61);
  expect(week.resetsAt).toBe(RESET); // the sub-second jitter rounds to one reset
  expect(p.windows.find((w) => w.type === "five_hour")).toBeUndefined();
  expect(p.windows.find((w) => w.type === "seven_day_opus")).toBeUndefined();
});

test("model_scoped becomes model:<name>", () => {
  const w = parsePlanUsage(ANSWER)!.windows.find((x) => x.type === "model:fable")!;
  expect(w.utilization).toBeCloseTo(0.39);
  expect(w.resetsAt).toBe(RESET);
});

test("money fields are dropped", () => {
  const p = parsePlanUsage(ANSWER)!;
  const extra = p.windows.find((w) => w.type === "extra_usage")!;
  expect(extra).toEqual({ type: "extra_usage", utilization: 0.12, resetsAt: null });
  const text = JSON.stringify(p);
  for (const money of ["777", "333", "1.5", "monthly_limit", "used_credits", "currency", "total_cost"]) expect(text).not.toContain(money);
});

test("solo retains an explicit overage switch even without an extra usage figure", () => {
  const value = { rate_limits_available: true, rate_limits: { extra_usage: { is_enabled: true, used_credits: 123 } } };
  expect(parsePlanUsage(value)?.windows).toEqual([]);
  expect(parsePlanUsage(value, true)?.windows).toEqual([
    { type: "extra_usage", utilization: null, resetsAt: null, overageEnabled: true },
  ]);
});

test("rate_limits null gives available false and no windows", () => {
  expect(parsePlanUsage({ subscription_type: null, rate_limits_available: false, rate_limits: null })).toEqual({ available: false, subscriptionType: null, windows: [] });
});

test("wrong shape gives undefined", () => {
  for (const bad of [undefined, null, "x", 5, [], {}, { rate_limits_available: "yes", rate_limits: {} }, { rate_limits_available: true, rate_limits: 5 }, { rate_limits_available: true, rate_limits: [] }]) {
    expect(parsePlanUsage(bad)).toBeUndefined();
  }
  // One bad window is left out; the rest stay.
  const p = parsePlanUsage({ rate_limits_available: true, rate_limits: { seven_day: { utilization: "61", resets_at: "x" }, five_hour: { utilization: 10, resets_at: "2026-11-19T20:00:00Z" } } })!;
  expect(p.windows.map((w) => w.type)).toEqual(["five_hour"]);
});

const queryWith = (fn: unknown) => ({ [PLAN_USAGE_METHOD]: fn });

test("missing method gives undefined", async () => {
  expect(await readPlanUsage({}, 100)).toBeUndefined();
  expect(await readPlanUsage(undefined, 100)).toBeUndefined();
});

test("a throw gives undefined", async () => {
  expect(await readPlanUsage(queryWith(() => { throw new Error("boom"); }), 100)).toBeUndefined();
  expect(await readPlanUsage(queryWith(async () => { throw new Error("boom"); }), 100)).toBeUndefined();
});

test("a timeout gives undefined", async () => {
  const t = performance.now();
  expect(await readPlanUsage(queryWith(() => new Promise(() => {})), 30)).toBeUndefined();
  expect(performance.now() - t).toBeLessThan(1000);
  // A good answer: the windows, with skipBehaviors asked for.
  let asked: unknown;
  const ws = await readPlanUsage(queryWith(async (o: unknown) => { asked = o; return ANSWER; }), 100);
  expect(asked).toEqual({ skipBehaviors: true });
  expect(ws?.map((w) => w.type).sort()).toEqual(["extra_usage", "model:fable", "seven_day"]);
});

test("claim allows one read per everyMs across sessions", () => {
  configurePlanUsage({ read: true, everyMs: 1000, timeoutMs: 100 });
  expect(claimPlanUsage(10_000)).toBe(true);
  expect(claimPlanUsage(10_500)).toBe(false);
  expect(claimPlanUsage(11_000)).toBe(true);
  configurePlanUsage({ read: true, everyMs: 1000, timeoutMs: 100 }); // a new configuration resets the claim
  expect(claimPlanUsage(11_001)).toBe(true);
});

test("read off means no call", () => {
  configurePlanUsage({ read: false, everyMs: 1000, timeoutMs: 100 });
  expect(claimPlanUsage(10_000)).toBe(false);
});

// ---- the runner seam ---------------------------------------------------------------------------------------------
const order = (): Order => ({ id: "o1", source: "neo", folder: "/tmp", task: "do it", chatId: 1, createdAt: 1 });
const result = { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s1" };

function fakeQuery(calls: { n: number }) {
  return () => {
    const gen = (async function* () { yield result; })();
    return Object.assign(gen, { [PLAN_USAGE_METHOD]: async () => { calls.n++; return ANSWER; } });
  };
}

async function run(mode: "subscription" | "api", solo = false) {
  const calls = { n: 0 };
  const samples: RateLimitSampleData[] = [];
  const noted: RateLimitInfo[] = [];
  configureRateLimitSamples((s) => void samples.push(s));
  configurePlanUsage({ read: true, everyMs: 1, timeoutMs: 500, solo });
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onRateLimit: (i) => void noted.push(i) };
  await runOrder(order(), h, { query: fakeQuery(calls) as never, claudeAuth: { mode, apiKeyEnv: "NEO_TEST_KEY_NAME" }, env: { NEO_TEST_KEY_NAME: "x" } });
  await new Promise((r) => setTimeout(r, 50));
  return { calls, samples, noted };
}

test("runner reads after a result on subscription and never on API-key auth", async () => {
  const sub = await run("subscription");
  expect(sub.calls.n).toBe(1);
  const week = sub.samples.find((s) => s.type === "seven_day")!;
  expect(week).toEqual({ type: "seven_day", utilization: 0.61, resetsAt: RESET, status: null, via: "usage" });
  expect(sub.noted.find((n) => n.rateLimitType === "model:fable")?.utilization).toBeCloseTo(0.39);
  const api = await run("api");
  expect(api.calls.n).toBe(0);
  expect(api.samples).toEqual([]);
});

test("the subscription read passes the opt-in overage signal to the guard only", async () => {
  const { noted, samples } = await run("subscription", true);
  expect(noted.find((n) => n.rateLimitType === "extra_usage")).toMatchObject({ overageEnabled: true });
  expect(samples.find((s) => s.type === "extra_usage")).toEqual({
    type: "extra_usage", utilization: 0.12, resetsAt: null, status: null, via: "usage",
  });
  expect((await run("subscription")).noted.find((n) => n.rateLimitType === "extra_usage")).not.toHaveProperty("overageEnabled");
});
