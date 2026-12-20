import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { queueTimingSummary, readQueueTimeline, recordQueuePhase } from "../src/engine/queue-timing";

// The input contains only times and states. The second process never has the first one's clock.
const replayV1 = [
  ["queued", 10], ["eligible", 14], ["claimed", 17], ["started", 20],
  ["held", 35], ["resumed", 55], ["retry", 60], ["queued", 90],
  ["eligible", 95], ["claimed", 96], ["started", 98], ["verifying", 110], ["verified", 150],
] as const;

test("timing v1 persists through process loss, reconciles intervals, and emits a redacted trace", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-timing-"));
  const db = join(dir, "ledger.sqlite");
  let ledger = openLedger(db);
  try {
    for (const [phase, at] of replayV1.slice(0, 5)) recordQueuePhase(ledger, 1, phase, at);
    ledger = openLedger(db);
    const held = readQueueTimeline(ledger, 1, 45)!;
    expect(held).toMatchObject({ phase: "held", starts: 1, operatorMs: 10, elapsedMs: 35 });
    for (const [phase, at] of replayV1.slice(5)) recordQueuePhase(ledger, 1, phase, at);
    const t = readQueueTimeline(ledger, 1, 600)!;
    expect(t).toMatchObject({ attempt: 2, starts: 2, engineMs: 18, providerMs: 32, operatorMs: 20, retryMs: 30, verifyMs: 40, elapsedMs: 140 });
    expect(t.engineMs + t.providerMs + t.operatorMs + t.retryMs + t.verifyMs).toBe(t.elapsedMs);
    const trace = ledger.listEvents({ kind: "queue_timing" }).reverse();
    expect(trace.map((e) => [e.data?.phase, e.at])).toEqual(replayV1.map(([phase, at]) => [phase, at]));
    expect(trace.at(-1)?.data).toEqual({ v: 1, todoId: 1, phase: "verified", attempt: 2 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing ends, unstarted jobs and self reports cannot improve verified percentiles", () => {
  const ledger = openLedger(":memory:");
  for (let i = 1; i <= 8; i++) {
    recordQueuePhase(ledger, i, "queued", 0);
    if (i === 1) continue;
    recordQueuePhase(ledger, i, "claimed", 1);
    recordQueuePhase(ledger, i, "started", 2);
    if (i === 2) continue;
    recordQueuePhase(ledger, i, i === 3 ? "closed" : i === 4 ? "held" : i === 5 ? "retry" : "verified", i === 8 ? 50_000 : i);
  }
  const rows = Array.from({ length: 8 }, (_, i) => readQueueTimeline(ledger, i + 1, 100_000)!);
  expect(queueTimingSummary(rows)).toEqual({ total: 8, started: 7, unstarted: 1, verified: 3, p50Ms: 7, p95Ms: 50_000, p99Ms: 50_000 });
  expect(queueTimingSummary(rows.slice(0, 5)).p50Ms).toBeUndefined();
  expect(readQueueTimeline(ledger, 100, 1)).toBeUndefined();
});

test("admission rechecks do not count as new attempts or displace other events", () => {
  const ledger = openLedger(":memory:");
  for (const id of [1, 2]) {
    recordQueuePhase(ledger, id, "queued", 10);
    for (let at = 20; at < 100; at++) {
      if (id === 1) recordQueuePhase(ledger, id, ["eligible", "claimed"], at);
      else {
        recordQueuePhase(ledger, id, "eligible", at);
        recordQueuePhase(ledger, id, "claimed", at);
      }
    }
    expect(readQueueTimeline(ledger, id, 100)).toMatchObject({ attempt: 1, starts: 0, engineMs: 90, phase: "claimed" });
    recordQueuePhase(ledger, id, "started", 110);
    recordQueuePhase(ledger, id, "retry", 120);
    recordQueuePhase(ledger, id, ["eligible", "claimed"], 140);
    recordQueuePhase(ledger, id, "started", 150);
    recordQueuePhase(ledger, id, "verified", 160);
    expect(readQueueTimeline(ledger, id, 170)).toMatchObject({
      attempt: 2, starts: 2, engineMs: 110, providerMs: 20, retryMs: 20, elapsedMs: 150,
    });
  }
  expect(ledger.listEvents({ kind: "queue_timing" })).toHaveLength(18);
});
