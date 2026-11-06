import { test, expect } from "bun:test";
import { deriveThreadState } from "../src/engine/thread-state";

const base = { openDecisions: 0, pendingApprovals: 0, activeWork: 0, closedByOperator: false };

test("deriveThreadState follows the spec §5 table", () => {
  const rows: Array<[string, Partial<Parameters<typeof deriveThreadState>[0]>, string]> = [
    ["operator closed it", { closedByOperator: true }, "done"],
    ["an open decision", { openDecisions: 1 }, "waiting"],
    ["a pending approval", { pendingApprovals: 1 }, "waiting"],
    ["active work", { activeWork: 2 }, "open"],
    ["no work, newest end failed", { lastEnd: "failed" }, "failed"],
    ["no work, newest end ok", { lastEnd: "ok" }, "done"],
    ["no work ever (a pure chat answer)", {}, "done"],
  ];
  for (const [name, over, want] of rows) expect(deriveThreadState({ ...base, ...over }), name).toBe(want as never);
});

test("waiting on the operator beats open work, and closed by operator beats everything", () => {
  expect(deriveThreadState({ ...base, openDecisions: 1, activeWork: 3 })).toBe("waiting");
  expect(deriveThreadState({ ...base, pendingApprovals: 1, activeWork: 1, lastEnd: "failed" })).toBe("waiting");
  expect(deriveThreadState({ ...base, closedByOperator: true, openDecisions: 1, activeWork: 1, lastEnd: "failed" })).toBe("done");
});

test("active work beats an old failure", () => {
  expect(deriveThreadState({ ...base, activeWork: 1, lastEnd: "failed" })).toBe("open");
});

// ── WCCA W1 T23 (ADR-0085, AC 1.9.6): a todo waiting for the operator's check makes its thread waiting ──
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createTrace } from "../src/engine/trace";

test("awaitingAcceptance beats open work and an old failure, like an open decision; closed by operator still wins", () => {
  expect(deriveThreadState({ ...base, awaitingAcceptance: 1 })).toBe("waiting");
  expect(deriveThreadState({ ...base, awaitingAcceptance: 1, activeWork: 2, lastEnd: "failed" })).toBe("waiting");
  expect(deriveThreadState({ ...base, awaitingAcceptance: 1, closedByOperator: true })).toBe("done");
  expect(deriveThreadState({ ...base, awaitingAcceptance: 0, lastEnd: "ok" })).toBe("done");
});

test("trace derives waiting for a thread whose todo awaits acceptance, and leaves it once accepted", () => {
  const led = openLedger(":memory:");
  const trace = createTrace({ ledger: led, registry: createRegistry(), now: () => 1000 });
  const root = trace.inbound({ chatId: 7, text: "build the wallet", surface: "telegram" });
  const t = led.addTodo({ project: "gold", folder: "/home/gold", brief: "build", workClass: "interactive", createdBy: "operator", cause: root }, 1000);
  led.updateTodo(t.id, { status: "awaiting-acceptance", endedAt: 1100 });
  trace.refreshThread(root.threadId);
  expect(led.threadById(root.threadId)?.state).toBe("waiting");
  led.updateTodo(t.id, { status: "done", endedAt: 1200 });
  trace.refreshThread(root.threadId);
  expect(led.threadById(root.threadId)?.state).toBe("done");
});
