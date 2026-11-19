// P0 T4 (ADR-0113, spec §6): every P0 knob with its default, read key by key.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config";
import { readSpendCfg, SPEND_DEFAULTS } from "../src/engine/efficiency-cfg";
import { readUsageCfg, USAGE_DEFAULTS } from "../src/engine/usage-cfg";

test("defaults keep today's behaviour (plan read off, alerts off, guard off, pace guard off)", () => {
  for (const raw of [undefined, null, 42, "x", [], {}]) expect(readUsageCfg(raw)).toEqual(USAGE_DEFAULTS);
  expect(USAGE_DEFAULTS).toEqual({
    meter: { entrypoints: ["cli"], backfillDays: 7, rescanSlackMs: 7_200_000, projectsDir: "" },
    plan: { read: false, everyMs: 3_600_000, timeoutMs: 5000 },
    pace: { windows: ["seven_day"], maxSampleAgeMs: 10_800_000 },
    alerts: { enabled: false, projectedShare: 1.0, modelWeekShare: 0.7, helperStartTokens: 200_000, sessionTokensPerHour: 200_000_000, findingHours: 24, cacheWriteShare: 0, cacheWriteMinTokens: 2_000_000 },
    directGuard: { enabled: false, forkContextTokens: 200_000 },
    statusLine: { path: "" },
  });
  expect(SPEND_DEFAULTS.paceGuard).toBe("off");
  expect(SPEND_DEFAULTS.paceSlack).toBe(0.05);
  expect(readSpendCfg({})).toMatchObject({ paceGuard: "off", paceSlack: 0.05 });
});

test("bad values fall back key by key", () => {
  const c = readUsageCfg({
    meter: { entrypoints: ["cli", "sdk-ts"], backfillDays: -1, rescanSlackMs: "x", projectsDir: "/tmp/p" },
    plan: { read: "yes", everyMs: 60_000, timeoutMs: 0 },
    pace: { windows: ["seven_day", "model:fable"], maxSampleAgeMs: 1.5 },
    alerts: { enabled: true, projectedShare: 0.9, modelWeekShare: "high", helperStartTokens: 100_000, sessionTokensPerHour: -5, findingHours: 0 },
    directGuard: { enabled: 1, forkContextTokens: 150_000 },
  });
  expect(c.meter).toEqual({ entrypoints: ["cli", "sdk-ts"], backfillDays: 7, rescanSlackMs: 7_200_000, projectsDir: "/tmp/p" });
  expect(c.plan).toEqual({ read: false, everyMs: 60_000, timeoutMs: 5000 });
  expect(c.pace).toEqual({ windows: ["seven_day", "model:fable"], maxSampleAgeMs: 10_800_000 });
  expect(c.alerts).toEqual({ enabled: true, projectedShare: 0.9, modelWeekShare: 0.7, helperStartTokens: 100_000, sessionTokensPerHour: 200_000_000, findingHours: 24, cacheWriteShare: 0, cacheWriteMinTokens: 2_000_000 });
  expect(c.directGuard).toEqual({ enabled: false, forkContextTokens: 150_000 });
  expect(readUsageCfg({ statusLine: { path: 7 } }).statusLine).toEqual({ path: "" });
  expect(readUsageCfg({ statusLine: { path: " /tmp/rl.json " } }).statusLine).toEqual({ path: "/tmp/rl.json" });
  expect(readSpendCfg({ paceGuard: "loud", paceSlack: "x" })).toMatchObject({ paceGuard: "off", paceSlack: 0.05 });
  expect(readSpendCfg({ paceGuard: "enforce", paceSlack: 0.1 })).toMatchObject({ paceGuard: "enforce", paceSlack: 0.1 });
});

test("shares outside 0..1 are refused", () => {
  const c = readUsageCfg({ alerts: { projectedShare: 1.5, modelWeekShare: -0.1 } });
  expect(c.alerts.projectedShare).toBe(1.0);
  expect(c.alerts.modelWeekShare).toBe(0.7);
  expect(readUsageCfg({ alerts: { projectedShare: 0, modelWeekShare: 1 } }).alerts).toMatchObject({ projectedShare: 0, modelWeekShare: 1 });
  expect(readSpendCfg({ paceSlack: 2 }).paceSlack).toBe(0.05);
  expect(readSpendCfg({ paceSlack: -0.01 }).paceSlack).toBe(0.05);
  expect(readSpendCfg({ paceSlack: 0 }).paceSlack).toBe(0);
});

test("entrypoints must be non-empty strings", () => {
  expect(readUsageCfg({ meter: { entrypoints: [] } }).meter.entrypoints).toEqual(["cli"]);
  expect(readUsageCfg({ meter: { entrypoints: ["cli", ""] } }).meter.entrypoints).toEqual(["cli"]);
  expect(readUsageCfg({ meter: { entrypoints: ["cli", 3] } }).meter.entrypoints).toEqual(["cli"]);
  expect(readUsageCfg({ meter: { entrypoints: "cli" } }).meter.entrypoints).toEqual(["cli"]);
  expect(readUsageCfg({ pace: { windows: [] } }).pace.windows).toEqual(["seven_day"]);
  expect(readUsageCfg({ pace: { windows: [" "] } }).pace.windows).toEqual(["seven_day"]);
});

test("loadConfig exposes usage and spend.paceGuard", () => {
  const d = mkdtempSync(join(tmpdir(), "neo-usage-cfg-"));
  expect(loadConfig(d).usage).toEqual(USAGE_DEFAULTS);
  expect(loadConfig(d).spend?.paceGuard).toBe("off");
  writeFileSync(join(d, "config.json"), JSON.stringify({ usage: { plan: { read: true } }, spend: { paceGuard: "observe", paceSlack: 0.1 } }));
  const c = loadConfig(d);
  expect(c.usage?.plan.read).toBe(true);
  expect(c.usage?.alerts.enabled).toBe(false);
  expect(c.spend).toMatchObject({ paceGuard: "observe", paceSlack: 0.1 });
});
