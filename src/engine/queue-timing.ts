import type { Ledger } from "./ledger";

// Each event closes exactly one interval. The fixed-size checkpoint survives event retention.
export type QueuePhase = "queued" | "eligible" | "claimed" | "started" | "held" | "resumed" | "retry" | "verifying" | "verified" | "closed";
export interface QueueTimeline {
  todoId: number;
  queuedAt: number;
  at: number;
  phase: QueuePhase;
  attempt: number;
  starts: number;
  engineMs: number;
  providerMs: number;
  operatorMs: number;
  retryMs: number;
  verifyMs: number;
  elapsedMs: number;
}

const key = (id: number) => `queue-timing:v1:${id}`;

function through(t: QueueTimeline, now: number): QueueTimeline {
  if (t.phase === "closed" || t.phase === "verified" || now <= t.at) return t;
  const bucket = t.phase === "held" ? "operatorMs"
    : t.phase === "retry" ? "retryMs"
    : t.phase === "verifying" ? "verifyMs"
    : t.phase === "started" || t.phase === "resumed" ? "providerMs"
    : "engineMs";
  return { ...t, at: now, [bucket]: t[bucket] + now - t.at, elapsedMs: now - t.queuedAt };
}

export function readQueueTimeline(ledger: Ledger, todoId: number, now: number): QueueTimeline | undefined {
  const t = ledger.getMeta(key(todoId))?.value as QueueTimeline | undefined;
  return t && through(t, now);
}

/** No briefs, result text, tools, decision labels or paths in this stream. Attempts are scoped to the todo. */
export function recordQueuePhase(ledger: Ledger, todoId: number, input: QueuePhase | readonly QueuePhase[], at: number, orderId?: string): void {
  const phases = typeof input === "string" ? [input] : input;
  ledger.transaction(() => {
    let t = readQueueTimeline(ledger, todoId, at);
    if (t?.phase === "verified" || (phases.length === 1 && t?.phase === phases[0])) return;
    // Both admission paths can reclaim a slot on every heartbeat while the
    // same worker transition is pending. Until a new phase, these are one
    // uninterrupted engine wait. Keep rechecking readiness on every pump.
    if (t?.phase === "claimed" && phases.every(phase => phase === "eligible" || phase === "claimed")) return;
    if (!t) {
      const queuedAt = phases[0] === "queued" ? at : ledger.todoById(todoId)?.createdAt;
      if (queuedAt === undefined) return;
      t = through({ todoId, phase: "queued", queuedAt, at: queuedAt, attempt: 0, starts: 0,
        engineMs: 0, providerMs: 0, operatorMs: 0, retryMs: 0, verifyMs: 0, elapsedMs: 0 }, at);
    }
    // A manual retry or re-verification reopens a failed attempt. The time awaiting intervention
    // belongs to the operator. A worker self-report by itself never becomes a verified sample.
    if (t.phase === "closed") t = through({ ...t, phase: "held" }, at);
    // Synchronous transitions at one instant share a checkpoint and one SQLite transaction.
    for (const phase of phases) {
      if (phase === "verified" && !t.starts) return;
      if (phase === "claimed") t.attempt++;
      if (phase === "started") t.starts++;
      t.phase = phase;
      ledger.recordEvent("queue_timing", { orderId, at: t.at, data: { v: 1, todoId, attempt: t.attempt, phase } });
    }
    ledger.setMeta(key(todoId), t, t.at);
  });
}

/** Nearest rank. An empty set has no measured times, which is different from zero delay. */
export function timingDistribution(values: readonly number[]) {
  const times = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(p * times.length) - 1];
  return { count: times.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99), maxMs: times.at(-1) };
}

/** Nearest rank over the entire verified cohort, including retried and delayed completions. */
export function queueTimingSummary(timelines: readonly QueueTimeline[]) {
  const started = timelines.filter((t) => t.starts > 0).length;
  const { count, p50Ms, p95Ms, p99Ms } = timingDistribution(timelines.filter(t => t.phase === "verified" && t.starts > 0).map(t => t.elapsedMs));
  return { total: timelines.length, started, unstarted: timelines.length - started, verified: count, p50Ms, p95Ms, p99Ms };
}
