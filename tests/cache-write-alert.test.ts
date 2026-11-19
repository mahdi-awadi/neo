// Plan P2 2.12: an alert when a worker session's cache-write share rises above `usage.alerts.cacheWriteShare`.
// Off by default (0), one item per run, never on a small sample.
import { expect, test } from "bun:test";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { listOpen } from "../src/engine/attention";
import { runEngineProducer, readAttentionCfg, usageAlertLines, type EngineProducerDeps } from "../src/engine/producers/engine";
import { explainAttention, whyEn } from "../src/engine/attention-explain";
import { readUsageCfg } from "../src/engine/usage-cfg";

const H = 3_600_000;
const T0 = Date.parse("2026-11-19T12:00:00Z");

function book(l: Ledger, o: { run: string; at: number; input?: number; read: number; write: number; project?: string }): void {
  const spent = { input: o.input ?? 0, output: 100, cacheRead: o.read, cacheCreation: o.write, write1h: 0, write5m: o.write, costUsd: 0, byModel: {} };
  l.bookSpend({
    at: o.at, provider: "claude", sdkSessionId: o.run, runKey: o.run, seq: 1, rule: "turn", source: "dispatch", workClass: "background",
    project: o.project ?? "eticket-v3", streamed: false, apiCalls: 1, subagentCalls: 0, spent, booked: spent,
  });
}

function rig(alerts: Record<string, unknown>) {
  const ledger = openLedger(":memory:");
  const cfg = readUsageCfg({ alerts: { enabled: true, ...alerts } });
  const deps: EngineProducerDeps = {
    ledger, registry: createRegistry(), neoFolder: "/home/neo",
    cfg: { ...readAttentionCfg(undefined), approvalRemindMs: 30 * 60_000, companyFolder: "/home/neo/agent" },
    usage: { cfg: () => cfg, pace: () => [], findings: () => [] },
  };
  return { ledger, deps };
}
const items = (l: Ledger, now = T0) => listOpen(l, { now }).filter((r) => r.kind === "usage_cache_write");

test("the knobs default off and read key by key", () => {
  const d = readUsageCfg({});
  expect(d.alerts.cacheWriteShare).toBe(0);
  expect(d.alerts.cacheWriteMinTokens).toBe(2_000_000);
  const c = readUsageCfg({ alerts: { cacheWriteShare: 0.3, cacheWriteMinTokens: 500_000 } });
  expect([c.alerts.cacheWriteShare, c.alerts.cacheWriteMinTokens]).toEqual([0.3, 500_000]);
  expect(readUsageCfg({ alerts: { cacheWriteShare: 2, cacheWriteMinTokens: -1 } }).alerts).toMatchObject({ cacheWriteShare: 0, cacheWriteMinTokens: 2_000_000 });
});

test("a run whose writes pass the share opens one item and one alert line; the same run next tick opens nothing", () => {
  const r = rig({ cacheWriteShare: 0.3, cacheWriteMinTokens: 1_000_000 });
  book(r.ledger, { run: "s1", at: T0 - H, read: 600_000, write: 500_000 });
  book(r.ledger, { run: "s1", at: T0 - H / 2, read: 100_000, write: 200_000 });
  book(r.ledger, { run: "s2", at: T0 - H, read: 2_000_000, write: 100_000 });
  const res = runEngineProducer(r.deps, T0);
  expect(items(r.ledger).map((x) => [x.key, (x.facts as { project?: string } | undefined)?.project])).toEqual([["s1", "eticket-v3"]]);
  const lines = usageAlertLines(r.ledger, res.opened);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("50%");
  expect(runEngineProducer(r.deps, T0 + 60_000).opened).toEqual([]);
  const e = explainAttention(items(r.ledger)[0]!);
  expect(e.badge).toBe("usage_cache_write");
  expect(whyEn(e, T0)).not.toContain("?");
});

test("a small sample, a share of 0 and alerts off raise nothing", () => {
  const small = rig({ cacheWriteShare: 0.3, cacheWriteMinTokens: 1_000_000 });
  book(small.ledger, { run: "s1", at: T0 - H, read: 10_000, write: 90_000 });
  expect(runEngineProducer(small.deps, T0).opened).toEqual([]);
  const zero = rig({ cacheWriteShare: 0 });
  book(zero.ledger, { run: "s1", at: T0 - H, read: 1_000_000, write: 9_000_000 });
  expect(runEngineProducer(zero.deps, T0).opened).toEqual([]);
  const off = rig({ enabled: false, cacheWriteShare: 0.3, cacheWriteMinTokens: 1 });
  book(off.ledger, { run: "s1", at: T0 - H, read: 1, write: 9_000_000 });
  expect(runEngineProducer(off.deps, T0).opened).toEqual([]);
});

test("rows older than findingHours do not count", () => {
  const r = rig({ cacheWriteShare: 0.3, cacheWriteMinTokens: 1_000_000, findingHours: 2 });
  book(r.ledger, { run: "s1", at: T0 - 3 * H, read: 0, write: 5_000_000 });
  expect(runEngineProducer(r.deps, T0).opened).toEqual([]);
});
