// Operator order 2026-11-06 (plan remove-fixed-task-limits, parts D-F): "0 = no limit" helper and engineTimeouts config.
import { expect, test } from "bun:test";
import * as lim from "../src/engine/limits";

const MAX = 2_147_483_647;

test("timerMs: 0, undefined and junk = the largest delay; a value is kept; an over-max value is clamped", () => {
  expect(lim.timerMs(0)).toBe(MAX);
  expect(lim.timerMs(undefined)).toBe(MAX);
  expect(lim.timerMs(Number.NaN)).toBe(MAX);
  expect(lim.timerMs(-5)).toBe(MAX);
  expect(lim.timerMs(1500)).toBe(1500);
  expect(lim.timerMs(1500.9)).toBe(1500);
  expect(lim.timerMs(9e15)).toBe(MAX);
});

test("limitMs: undefined for no limit, the value otherwise", () => {
  expect(lim.limitMs(0)).toBeUndefined();
  expect(lim.limitMs(undefined)).toBeUndefined();
  expect(lim.limitMs(-1)).toBeUndefined();
  expect(lim.limitMs(250)).toBe(250);
  expect(lim.limitMs(9e15)).toBe(MAX);
});

test("startLimitTimer: no timer for 0, a timer that fires for a value", async () => {
  let n = 0;
  expect(lim.startLimitTimer(0, () => n++)).toBeUndefined();
  const t = lim.startLimitTimer(5, () => n++);
  expect(t).toBeDefined();
  await Bun.sleep(30);
  expect(n).toBe(1);
});

test("nonNegMs: a finite number >= 0 is kept (floored), anything else is the default", () => {
  expect(lim.nonNegMs(0, 7)).toBe(0);
  expect(lim.nonNegMs(12.7, 7)).toBe(12);
  expect(lim.nonNegMs(-1, 7)).toBe(7);
  expect(lim.nonNegMs("3", 7)).toBe(7);
  expect(lim.nonNegMs(Number.NaN, 7)).toBe(7);
  expect(lim.nonNegMs(undefined, 7)).toBe(7);
  expect(lim.nonNegMs(9e15, 7)).toBe(2_147_483_647); // above the largest timer delay: capped, never an instant timer
});

test("readEngineTimeoutsCfg: defaults, values, bad values", () => {
  expect(lim.readEngineTimeoutsCfg(undefined)).toEqual({
    gitReadMs: 5000, revParseMs: 5000, worktreeRemoveMs: 30000, dockerApiMs: 5000,
    codexMcpListMs: 10000, diskKitMs: 15000, stopFrontendsMs: 5000, worktreeGitMs: 60000, contextUsageMs: 5000, archiveHookMs: 60000,
  });
  const c = lim.readEngineTimeoutsCfg({ gitReadMs: 100, worktreeGitMs: 60000, diskKitMs: -1, dockerApiMs: "x" });
  expect(c.gitReadMs).toBe(100);
  expect(c.worktreeGitMs).toBe(60000);
  expect(c.diskKitMs).toBe(15000);
  expect(c.dockerApiMs).toBe(5000);
  // stopFrontendsMs keeps the failsafe from exiting before the drain: 0 or a bad value is the default
  expect(lim.readEngineTimeoutsCfg({ stopFrontendsMs: 0 }).stopFrontendsMs).toBe(5000);
  expect(lim.readEngineTimeoutsCfg({ stopFrontendsMs: "x" }).stopFrontendsMs).toBe(5000);
  expect(lim.readEngineTimeoutsCfg({ stopFrontendsMs: 1200 }).stopFrontendsMs).toBe(1200);
});

// W4 T5 (spec §14): MAX_COUNT, nonNegCount and the two new engine timeouts.
test("MAX_COUNT is the largest 32-bit count", () => {
  expect(lim.MAX_COUNT).toBe(2_147_483_647);
});

test("nonNegCount: a whole number >= 0 is kept (capped), anything else is the default", () => {
  expect(lim.nonNegCount(0, 7)).toBe(0);
  expect(lim.nonNegCount(12, 7)).toBe(12);
  expect(lim.nonNegCount(3e10, 7)).toBe(lim.MAX_COUNT);
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3", null, undefined, {}]) expect(lim.nonNegCount(bad, 7)).toBe(7);
});

test("engineTimeouts gains contextUsageMs 5000 and archiveHookMs 60000 (0 = none)", () => {
  expect(lim.DEFAULT_ENGINE_TIMEOUTS.contextUsageMs).toBe(5000);
  expect(lim.DEFAULT_ENGINE_TIMEOUTS.archiveHookMs).toBe(60_000);
  expect(lim.readEngineTimeoutsCfg(undefined)).toMatchObject({ contextUsageMs: 5000, archiveHookMs: 60_000 });
  expect(lim.readEngineTimeoutsCfg({ contextUsageMs: 0, archiveHookMs: 0 })).toMatchObject({ contextUsageMs: 0, archiveHookMs: 0 });
  expect(lim.readEngineTimeoutsCfg({ contextUsageMs: 900, archiveHookMs: 1500.9 })).toMatchObject({ contextUsageMs: 900, archiveHookMs: 1500 });
  expect(lim.readEngineTimeoutsCfg({ contextUsageMs: -1, archiveHookMs: "x" })).toMatchObject({ contextUsageMs: 5000, archiveHookMs: 60_000 });
});
