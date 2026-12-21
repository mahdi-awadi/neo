import { expect, test } from "bun:test";
import { consoleTimingArgs, consoleVisits, summarizeVisits } from "../tools/console-demo/timing";

test("the console probe warms each measured script once and excludes those visits", () => {
  expect(consoleVisits(1)).toEqual({ warmup: ["en"], measured: ["en"] });
  expect(consoleVisits(5)).toEqual({ warmup: ["en", "ar"], measured: ["en", "ar", "en", "ar", "en"] });
});

test("the console probe takes only a local profile and bounded sample count", () => {
  expect(consoleTimingArgs([])).toEqual({ profile: "fresh", count: 7 });
  expect(consoleTimingArgs(["slow", "30"])).toEqual({ profile: "slow", count: 30 });
  expect(consoleTimingArgs(["busy", "2"])).toEqual({ profile: "busy", count: 2 });
  expect(consoleTimingArgs(["return", "1"])).toEqual({ profile: "return", count: 1 });
  for (const bad of [["http://127.0.0.1"], ["fresh", "-1"], ["fresh", "0"], ["slow", "2.5"],
    ["return", "31"], ["fresh", "2x"], ["fresh", "2", "/kill"]]) {
    expect(() => consoleTimingArgs(bad)).toThrow(/usage/);
  }
});

const good = {
  ready: 100, acknowledged: 190, reply: 180, dashboard: 215, posts: 1, successes: 1,
  echoes: 1, replies: 1, starts: 0, errors: 0, controlled: false, scriptBytes: 1234,
};

test("browser timings use nearest rank, accept an early stream response and omit page data", () => {
  const rows = [100, 25, 50, 90].map(ready => ({ ...good, ready, privateValue: "must not appear" }));
  const report = summarizeVisits("fresh", rows);
  expect(report.samples).toBe(4);
  expect(report.readyMs).toEqual({ p50: 50, p90: 100, p99: 100 });
  expect(report.replyMs.p50).toBe(180);
  expect(report.acknowledgedMs.p50).toBe(190);
  expect(JSON.stringify(report)).not.toContain("must not appear");
  expect(summarizeVisits("return", [{ ...good, controlled: true, scriptBytes: 0 }]).samples).toBe(1);
});

test("the busy profile rejects an incomplete feed and records the last visible row separately", () => {
  expect(() => summarizeVisits("busy", [good])).toThrow();
  for (const filled of [0, NaN, 110]) expect(() => summarizeVisits("busy", [{ ...good, filled }])).toThrow();
  const report = summarizeVisits("busy", [{ ...good, filled: 450 }]);
  expect(report.fullFeedMs?.p50).toBe(450);
  expect(report.replyMs.p50).toBe(180);
  expect(report.link).toEqual({ kbps: 512, latencyMs: 120 });
  expect(summarizeVisits("slow", [good])).not.toHaveProperty("fullFeedMs");
});

test("invalid or duplicate submissions and cold cache misses cannot count as fast returns", () => {
  expect(() => summarizeVisits("slow", [])).toThrow();
  for (const change of [{ posts: 2 }, { successes: 0 }, { starts: 1 }, { echoes: 0 }, { replies: 2 },
    { errors: 1 }, { ready: -1 }, { acknowledged: 99 }, { reply: 99 }, { dashboard: NaN },
    { controlled: true }, { scriptBytes: 0 }, { scriptBytes: Infinity }]) {
    expect(() => summarizeVisits("slow", [good, { ...good, ...change }])).toThrow();
  }
  expect(() => summarizeVisits("return", [{ ...good, controlled: true }])).toThrow();
  expect(() => summarizeVisits("return", [{ ...good, scriptBytes: 0 }])).toThrow();
});
