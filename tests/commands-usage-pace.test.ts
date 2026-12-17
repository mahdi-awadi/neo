// P0 T8 (ADR-0113 §5 0.3): the /usage pace and split lines, numbers as LTR isolates.
import { expect, test } from "bun:test";
import { handleCommand } from "../src/engine/commands";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { openTrustStore } from "../src/engine/trust";
import { readUsageCfg } from "../src/engine/usage-cfg";
import { demoUsage } from "../tools/console-demo/demo-usage";

const NOW = Date.parse("2026-11-17T12:00:00Z");
const R = NOW / 1000 + 2.4 * 86_400;
const iso = (s: string): string => `⁦${s}⁩`;

function rig(opts: { sample?: boolean }) {
  const ledger = openLedger(":memory:");
  if (opts.sample !== false) {
    ledger.recordEvent("rate_limit_sample", { at: NOW - 24 * 3_600_000, data: { type: "seven_day", utilization: 0.4, resetsAt: R } });
    ledger.recordEvent("rate_limit_sample", { at: NOW - 1000, data: { type: "seven_day", utilization: 0.58, resetsAt: R } });
  }
  const w = (consumedTokens: number) => ({ consumedTokens, consumedInput: 0, consumedOutput: 0, capTokens: null, remaining: null });
  const usage = { snapshot: () => ({ perWindow: { hourly: w(1), daily: w(1), weekly: w(1) }, contextOccupancy: 1, rateLimits: [{ status: "allowed", rateLimitType: "seven_day", resetsAt: R }], turnCount: 1, computedAt: 0 }) };
  const cfg = { providers: { ownWork: "claude", customerWork: "gemini" }, usage: readUsageCfg({}) } as never;
  const spendBook = { inLimitWindow: () => ({ total: 1, entries: 1, byClass: { interactive: 0, background: 1 }, bySource: { dispatch: 1 }, cacheRead: 0, inputSide: 0, freshStarts: 0, freshCacheRead: 0, freshInputSide: 0 }), window: () => ({ total: 0, entries: 0, byClass: { interactive: 0, background: 0 }, bySource: {}, cacheRead: 0, inputSide: 0, freshStarts: 0, freshCacheRead: 0, freshInputSide: 0 }) } as never;
  return { ledger, deps: { registry: createRegistry(), ledger, trust: openTrustStore(":memory:" as never), usage, cfg, spendBook, now: () => NOW } as never };
}

test("/usage shows the pace line with LTR numbers", () => {
  const r = rig({});
  const out = handleCommand("/usage", 1, r.deps)!.text;
  expect(out).toContain(`week ${iso("58%")} used (${iso("2.4")} days left) · ${iso("+18%")} in 24 h · ${iso("101%")} at reset if the last 24 h repeat`);
});

test("/usage shows no pace line without a share", () => {
  const r = rig({ sample: false });
  expect(handleCommand("/usage", 1, r.deps)!.text).not.toContain("days left");
});

test("/usage reads one snapshot and labels direct, helper, stale and unknown observations", () => {
  const ledger = openLedger(":memory:");
  const { usage, efficiency } = demoUsage(ledger, NOW);
  const snapshot = usage.snapshot;
  let reads = 0;
  usage.snapshot = () => {
    reads++;
    return { ...snapshot(), rateLimits: [{ rateLimitType: "seven_day", utilization: 0.75, sampledAt: NOW - 4 * 3_600_000, resetsAt: R }] };
  };
  const out = handleCommand("/usage", 1, {
    ledger, registry: createRegistry(), trust: openTrustStore(":memory:"), usage, ...efficiency, now: () => NOW,
  })!.text;
  expect(reads).toBe(1);
  expect(out).toMatch(/75% used.*Stale/);
  expect(out).toContain("Claude · Direct helpers");
  expect(out).toMatch(/Codex · Direct.*Unknown/);
  expect(out).toMatch(/Codex · Neo.*Stale/);
  expect(out).not.toMatch(/% left|\$|usage\./);
});
