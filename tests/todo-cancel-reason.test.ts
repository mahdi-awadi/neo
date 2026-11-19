// Plan v2 R.5 (2026-11-19): 28 todos were cancelled in a week and the ledger could not say who or why.
import { expect, test } from "bun:test";
import { createTodoQueue } from "../src/engine/todo-queue";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";

test("a cancel records who and why, on the event and in the result", () => {
  const ledger = openLedger(":memory:");
  const queue = createTodoQueue({ ledger, registry: createRegistry(), now: () => 1000, onFailure: () => "continue" });
  const t = ledger.addTodo({ project: "p", folder: "/tmp/p", brief: "x", workClass: "interactive", createdBy: "operator" }, 1);
  expect(queue.cancel(t.id, { by: "operator", reason: "duplicate of #12" })).toContain(`cancelled #${t.id}`);
  expect(ledger.todoById(t.id)?.result).toBe("cancelled: duplicate of #12");
  const ev = ledger.listEvents({ kind: "todo_cancelled" });
  expect(ev[0]?.data).toMatchObject({ id: t.id, by: "operator", reason: "duplicate of #12" });
});
