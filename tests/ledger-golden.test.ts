import { test, expect } from "bun:test";
import { openLedger, type Ledger, type ReplayEntry, type SpendInput } from "../src/engine/ledger";
import type { Usage } from "../src/engine/spend";

const mem = (): Ledger => openLedger(":memory:");
const usage = (input: number): Usage => ({ input, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0 });
const entry = (o: Partial<ReplayEntry> = {}): ReplayEntry => ({
  cohort: "c", todoId: 1, label: "l", project: "p", folder: "/f", workKind: "code", size: "standard", brief: "b",
  baseSha: "b".repeat(40), policyHash: "ph", verifyMode: "tests", recorded: { orderIds: ["o1"] }, addedAt: 5, ...o,
});
const spend = (at: number, input: number, seq: number, replayRunId?: number): SpendInput => ({
  at, provider: "claude", sdkSessionId: "s", runKey: "r", seq, rule: "turn", source: "neo", workClass: "background",
  streamed: false, apiCalls: 1, subagentCalls: 0, spent: { ...usage(input), byModel: {} }, booked: { ...usage(input), byModel: {} },
  ...(replayRunId !== undefined ? { replayRunId } : {}),
});

test("putGoldenEntry round-trips kind, head and overlay", () => {
  const led = mem();
  led.putGoldenEntry({ ...entry(), kind: "golden", headSha: "h".repeat(40), overlay: '{"files":["a"]}' });
  const [g] = led.goldenEntries("c");
  expect(g).toMatchObject({ kind: "golden", headSha: "h".repeat(40), overlay: '{"files":["a"]}', todoId: 1, policyHash: "ph" });
  led.putGoldenEntry({ ...entry(), kind: "golden", headSha: "i".repeat(40), overlay: "{}" });
  expect(led.goldenEntries("c")).toHaveLength(1);
  expect(led.goldenEntries("c")[0]!.headSha).toBe("i".repeat(40));
});

test("replayEntries leaves golden rows out", () => {
  const led = mem();
  led.putReplayEntry(entry({ todoId: 1 }));
  led.putGoldenEntry({ ...entry({ todoId: 2 }), kind: "golden", headSha: "h", overlay: "{}" });
  expect(led.replayEntries("c").map((e) => e.todoId)).toEqual([1]);
  expect(led.goldenEntries("c").map((e) => e.todoId)).toEqual([2]);
});

test("gradeReplayRun writes grade and grade_json", () => {
  const led = mem();
  const id = led.startReplayRun({ batch: "b", cohort: "c", todoId: 1, harnessSha: "h1", harnessCfg: "x", startedAt: 1 });
  expect(led.replayRuns("c")[0]!.grade).toBeUndefined();
  led.gradeReplayRun(id, "pass", '{"ok":true}');
  expect(led.replayRuns("c")[0]).toMatchObject({ grade: "pass", gradeJson: '{"ok":true}' });
  const id2 = led.startReplayRun({ batch: "b", cohort: "c", todoId: 2, harnessSha: "h1", harnessCfg: "x", startedAt: 2 });
  led.startReplayRun({ batch: "b", cohort: "other", todoId: 3, harnessSha: "h1", harnessCfg: "x", startedAt: 3 });
  expect(led.replayRunsByHarness("c").map((r) => r.id)).toEqual([1, id2]);
});

test("replaySpendSince sums only replay rows at or after since", () => {
  const led = mem();
  const id = led.startReplayRun({ batch: "b", cohort: "c", todoId: 1, harnessSha: "h", harnessCfg: "x", startedAt: 1 });
  led.bookSpend(spend(100, 7, 1, id));
  led.bookSpend(spend(200, 11, 2, id));
  led.bookSpend(spend(300, 1000, 3));
  expect(led.replaySpendSince(100)).toBe(18);
  expect(led.replaySpendSince(101)).toBe(11);
  expect(led.replaySpendSince(500)).toBe(0);
});

test("cutRunningReplays leaves grade empty", () => {
  const led = mem();
  led.startReplayRun({ batch: "b", cohort: "c", todoId: 1, harnessSha: "h", harnessCfg: "x", startedAt: 1 });
  expect(led.cutRunningReplays(9)).toBe(1);
  const r = led.replayRuns("c")[0]!;
  expect(r.state).toBe("unavailable");
  expect(r.grade).toBeUndefined();
  expect(r.gradeJson).toBeUndefined();
});

test("todoOrderSpans lists each order of a todo with base, start, head and end, oldest first", () => {
  const led = mem();
  const order = (id: string, at: number, source = "operator") =>
    led.recordOrder({ id, source: source as never, folder: "/f", task: "composed", chatId: 1, createdAt: at });
  order("o2", 200);
  order("o1", 100, "customer");
  order("x", 150);
  led.setOrderStart("o1", { todoId: 9, baseSha: "a".repeat(40) });
  led.setOrderStart("o2", { todoId: 9 });
  led.setOrderStart("x", { todoId: 8, baseSha: "c".repeat(40) });
  led.recordOutcome("o1", "done", "s", 180);
  led.setOrderEnd("o1", { headSha: "b".repeat(40) });
  expect(led.todoOrderSpans(9)).toEqual([
    { orderId: "o1", source: "customer", createdAt: 100, baseSha: "a".repeat(40), headSha: "b".repeat(40), endedAt: 180 },
    { orderId: "o2", source: "operator", createdAt: 200 },
  ]);
  expect(led.todoOrderSpans(7)).toEqual([]);
});
