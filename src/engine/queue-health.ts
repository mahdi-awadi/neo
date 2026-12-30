import type { Ledger } from "./ledger";
export type QueueLimits = { now: number; maxQueued: number; maxAgeMs: number };
export function queueReport(ledger: Ledger, limits: QueueLimits) {
  if (![limits.now, limits.maxQueued, limits.maxAgeMs].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error("Invalid limits");
  const { queued, oldest } = ledger.queueCounts();
  const oldestMs = oldest === null ? 0 : Math.max(0, limits.now - oldest);
  const alerts: ("depth" | "wait")[] = [];
  if (queued > limits.maxQueued) alerts.push("depth");
  if (oldestMs > limits.maxAgeMs) alerts.push("wait");
  return { owner: "operator", queued, oldestMs, alerts };
}
