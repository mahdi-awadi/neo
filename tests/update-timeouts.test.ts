// #1194 review: the updater's bounds are engine guards read from config `updates.timeouts`, not literals.
import { afterEach, expect, test } from "bun:test";
import { DEFAULT_UPDATE_TIMEOUTS, readUpdateTimeoutsCfg, setUpdateTimeouts } from "../src/engine/limits";
import { exec } from "../src/engine/update-sys";
import { sdkSource } from "../src/engine/update-sdk";
import { loadConfig } from "../src/config";
import type { UpdateSys } from "../src/engine/updater";

afterEach(() => setUpdateTimeouts(DEFAULT_UPDATE_TIMEOUTS));

test("defaults keep the old values; a value is kept, a bad value is the default, 0 is allowed (no bound)", () => {
  expect(DEFAULT_UPDATE_TIMEOUTS).toMatchObject({ gitMs: 120_000, installMs: 300_000, tscMs: 600_000, testMs: 1_200_000, execMs: 60_000, fetchMs: 30_000, downloadMs: 600_000 });
  const c = readUpdateTimeoutsCfg({ gitMs: 5, testMs: 0, tscMs: -1, installMs: "x" });
  expect(c.gitMs).toBe(5);
  expect(c.testMs).toBe(0);
  expect(c.tscMs).toBe(600_000);
  expect(c.installMs).toBe(300_000);
  expect(readUpdateTimeoutsCfg(undefined)).toEqual(DEFAULT_UPDATE_TIMEOUTS);
});

test("loadConfig carries updates.timeouts", () => {
  expect(loadConfig("/nonexistent-dir").updates.timeouts).toEqual(DEFAULT_UPDATE_TIMEOUTS);
});

test("exec without its own timeout uses updates.timeouts.execMs", async () => {
  setUpdateTimeouts({ ...DEFAULT_UPDATE_TIMEOUTS, execMs: 60 });
  const r = await exec(["sleep", "2"]);
  expect(r.code).toBe(124);
});

test("the sdk source reads its git bound from the config", async () => {
  setUpdateTimeouts({ ...DEFAULT_UPDATE_TIMEOUTS, gitMs: 1234 });
  const seen: Array<number | undefined> = [];
  const sys = {
    exec: async (_c: string[], o?: { timeoutMs?: number }) => (seen.push(o?.timeoutMs), { code: 1, out: "", err: "" }),
    fetchText: async () => '{"version":"9.9.9"}',
  } as unknown as UpdateSys;
  await sdkSource({ sys, repo: "/r", baseBranch: "master" }).run({ now: () => 0 } as never).catch(() => {});
  expect(seen.length).toBeGreaterThan(0);
  expect(seen[0]).toBe(1234);
});
