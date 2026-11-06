import { test, expect } from "bun:test";
import { DEFAULT_LOOPS_CFG, readLoopsCfg } from "../src/engine/loop-cfg";

test("loops: defaults, with observeNewLoops true as the one behaviour default", () => {
  expect(readLoopsCfg(undefined)).toEqual({
    gateTimeoutMs: 60_000, goalTimeoutMs: 0, gateMaxOutputChars: 4000, silentToken: "", quietAlertAfter: 0,
    reportDenials: false, observeNewLoops: true, askOperator: false, runsKeepDays: 90,
  });
  expect(DEFAULT_LOOPS_CFG.observeNewLoops).toBe(true);
});

test("loops: bad values keep their defaults", () => {
  const c = readLoopsCfg({
    gateTimeoutMs: -1, gateMaxOutputChars: "x", silentToken: "two words", quietAlertAfter: -3,
    reportDenials: "yes", observeNewLoops: 1, askOperator: null, runsKeepDays: 0,
  });
  expect(c).toEqual(DEFAULT_LOOPS_CFG);
  expect(readLoopsCfg("junk")).toEqual(DEFAULT_LOOPS_CFG);
});

test("loops: good values are read; silentToken is empty or an upper-case word of 3-40", () => {
  const c = readLoopsCfg({ gateTimeoutMs: 5000, quietAlertAfter: 4, observeNewLoops: false, silentToken: "NEO_SILENT", runsKeepDays: 7 });
  expect([c.gateTimeoutMs, c.quietAlertAfter, c.observeNewLoops, c.silentToken, c.runsKeepDays]).toEqual([5000, 4, false, "NEO_SILENT", 7]);
  expect(readLoopsCfg({ silentToken: "" }).silentToken).toBe("");
  for (const t of ["ab", "lower", "A".repeat(41), "1ABC", "A B"]) expect(readLoopsCfg({ silentToken: t }).silentToken).toBe("");
});
