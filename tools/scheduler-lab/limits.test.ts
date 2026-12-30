import { expect, test } from "bun:test";
import { exerciseTimeoutMs, summarizePss } from "./limits";

test("the lab uses the rehearsed four-minute bound and rejects disabled or unbounded overrides", () => {
  expect(exerciseTimeoutMs(undefined)).toBe(240000);
  expect(exerciseTimeoutMs("60000")).toBe(60000);
  for (const bad of ["", "0", "1.5", "-1", "60s", " 3000", "600001", "Infinity"]) {
    expect(() => exerciseTimeoutMs(bad)).toThrow();
  }
});

test("incomplete PostgreSQL memory samples never count as a measured working set", () => {
  expect(summarizePss("1400\nmiss\n1200\n")).toEqual({ samples: 2, discardedSamples: 1, maxSampledPssKiB: 1400 });
  expect(summarizePss("miss\n")).toEqual({ samples: 0, discardedSamples: 1, maxSampledPssKiB: null });
  expect(summarizePss("")).toEqual({ samples: 0, discardedSamples: 0, maxSampledPssKiB: null });
  expect(() => summarizePss("12kB")).toThrow();
});
