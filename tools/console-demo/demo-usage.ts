// Synthetic journal for the offline multi-project demo. No home directory reads or account calls.
import type { Ledger } from "../../src/engine/ledger";
import { emptyReading } from "../../src/engine/spend";
import { createSpendBook } from "../../src/engine/spend-book";
import { computeUsageSnapshot, type UsageMeter } from "../../src/engine/usage";

export function demoUsage(ledger: Ledger, now: number) {
  const usage: UsageMeter = {
    snapshot: (at = now) => computeUsageSnapshot([], at),
    rateLimits: () => [],
    noteRateLimit() {},
    seed() {},
  };
  for (const [provider, source, agentKind, minutesAgo, input] of [
    ["claude", "dispatch", undefined, 5, 12_000],
    ["claude", "direct", "main", 30, 6_000],
    ["claude", "direct", "helper", 25, 1_500],
    ["codex", "dispatch", undefined, 240, 4_500],
  ] as const) {
    const reading = { ...emptyReading(), input };
    const runKey = `demo-${provider}-${source}`;
    ledger.bookSpend({
      at: now - minutesAgo * 60_000, provider, source, agentKind, sdkSessionId: `${runKey}-${agentKind ?? "worker"}`,
      runKey, seq: 1, rule: agentKind ? "metered" : provider === "codex" ? "turn" : "fresh",
      workClass: agentKind ? "interactive" : "background", spent: reading, booked: reading,
      streamed: false, apiCalls: 1, subagentCalls: 0,
    });
  }
  return { usage, efficiency: { spendBook: createSpendBook({ ledger, now: () => now, limits: usage.rateLimits }) } };
}
