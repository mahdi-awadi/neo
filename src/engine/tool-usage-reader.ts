import { createBackgroundReader } from "./background-reader";
import { ledgerUsageSource, type ToolUsageSnapshot, type UsageCard } from "./tools-catalogue";

export interface ToolUsageOptions { path: string; busyTimeoutMs?: number; cards: readonly UsageCard[] }

/** Only matching rules cross into the reader. Relay configuration and card
 * bodies stay in the daemon. Only aggregate counts and medians come back. */
export function createToolUsageReader(o: ToolUsageOptions & Omit<Parameters<typeof ledgerUsageSource>[0], "prefetch">) {
  const options: ToolUsageOptions = {
    path: o.path, busyTimeoutMs: o.busyTimeoutMs,
    cards: o.cards.map(({ id, kind, usage }) => ({ id, kind, usage })),
  };
  const reader = createBackgroundReader<number, ToolUsageSnapshot>(
    new URL("./tool-usage-worker.ts", import.meta.url), options,
  );
  return { ...ledgerUsageSource({ ...o, prefetch: reader.read }), close: reader.close };
}
