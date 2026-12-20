import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createUsageMeter, computeUsageSnapshot, type UsageSnapshot } from "../src/engine/usage";
import { createUsageReader, createDaemonUsageMeter } from "../src/engine/usage-reader";
import { dashboardSnapshot } from "../src/engine/dashboard";
import { handleCommand } from "../src/engine/commands";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { openTrustStore } from "../src/engine/trust";

const time = Date.parse("2026-06-19T12:00:00Z");
const stats = computeUsageSnapshot([{ ts: time, input: 199, output: 101, cacheCreation: 0, cacheRead: 0 }], time);
const limits = { rateLimitType: "five_hour", utilization: 0.3, resetsAt: time / 1000 + 300 };

test("a cold dashboard reads live limits immediately and shares one scan with /usage", async () => {
  const meter = createUsageMeter({ projectsDir: "/nonexistent" });
  meter.snapshot = () => { throw Error("the engine thread must not walk transcripts"); };
  let release!: (v: UsageSnapshot) => void;
  let scans = 0;
  const scan = new Promise<UsageSnapshot>(resolve => { release = resolve; });
  const reader = createUsageReader(() => { scans++; return scan; }, meter.rateLimits);
  const usage = { ...meter, reader };
  meter.noteRateLimit(limits);
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const view = () => dashboardSnapshot({ registry, ledger, usage, chatId: 1, now: time, reposRoot: "/nonexistent" });
  const cold = view().usage;
  expect(cold?.rateLimits).toEqual([limits]);
  expect(cold?.turnCount).toBeNull();
  expect(cold?.perWindow).toBeNull();
  view();
  const request = handleCommand("/usage", 1, { registry, ledger, usage, trust: openTrustStore(":memory:"), now: () => time });
  expect(request?.later).toBeDefined();
  expect(scans).toBe(1);
  meter.noteRateLimit({ ...limits, utilization: 0.45 });
  release(stats);
  const result = await request!.later!;
  expect(result.text).toContain("45%");
  expect(result.text).toContain("300");
  const warm = view().usage;
  expect(warm?.turnCount).toBe(1);
  expect(warm?.rateLimits[0]?.utilization).toBe(0.45);
});

test("failed usage refresh releases its single flight and cannot erase the last complete readings", async () => {
  let n = 0;
  const reader = createUsageReader(async () => {
    n++;
    if (n === 1 || n === 3) throw Error("private input");
    return { ...stats, turnCount: n };
  }, () => [limits]);
  expect(await reader.read(time)).toBeUndefined();
  expect((await reader.read(time))?.turnCount).toBe(2);
  expect(await reader.read(time)).toBeUndefined();
  expect(reader.peek(time)?.turnCount).toBe(2);
  expect((await reader.read(time))?.turnCount).toBe(4);
});

test("the daemon usage reader reports totals from a worker, includes appends, and closes cleanly", async () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-usage-worker-"));
  const file = join(projectsDir, "local", "sample.jsonl");
  mkdirSync(join(projectsDir, "local"));
  const line = (n: number) => JSON.stringify({
    type: "assistant", message: { id: "number-" + n, usage: { input_tokens: n } },
    timestamp: new Date(time).toISOString(),
  }) + "\n";
  writeFileSync(file, line(101));
  const usage = createDaemonUsageMeter({ projectsDir });
  try {
    expect(usage.reader.peek(time)).toBeUndefined();
    const first = await usage.reader.read(time);
    expect(first?.perWindow.weekly.consumedTokens).toBe(101);
    appendFileSync(file, line(21));
    expect((await usage.reader.read(time))?.perWindow.weekly.consumedTokens).toBe(122);
  } finally {
    usage.reader.close();
    rmSync(projectsDir, { recursive: true, force: true });
  }
});
