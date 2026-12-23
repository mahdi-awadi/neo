import { test, expect } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { plainRunError, requestStop, stopLine, strongerStop, STOPPED_BY_OPERATOR, type RunStop } from "../src/engine/run-stop";
import type { Order, SessionControl } from "../src/types";

const AT = Date.UTC(2026, 11, 23, 17, 34);
const order: Order = { id: "o1", source: "neo", folder: "/nonexistent/p", task: "x", chatId: 1, createdAt: 1 };
const engine: RunStop = { by: { kind: "engine", reason: "reload" }, code: "engine_reload", at: 1 };
const operator: RunStop = { by: { kind: "operator", surface: "web" }, code: "operator_stop", at: 2 };

function setup() {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  registry.add(order, 1);
  return { ledger, registry, now: () => AT };
}
function fakeControl(seen: (stop?: RunStop) => void): SessionControl {
  return { followUp: () => {}, interrupt: async (stop) => seen(stop) };
}

test("operator stop outranks an earlier engine stop", () => {
  expect(strongerStop(engine, operator)).toBe(operator);
  expect(strongerStop(operator, engine)).toBe(operator);
  expect(strongerStop(undefined, engine)).toBe(engine);
  expect(strongerStop(engine, undefined)).toBe(engine);
  expect(STOPPED_BY_OPERATOR).toBe("stopped_by_operator");
});

test("the first operator stop wins", () => {
  const later: RunStop = { ...operator, by: { kind: "operator", surface: "telegram" }, at: 3 };
  expect(strongerStop(operator, later)).toBe(operator);
  expect(strongerStop(engine, { ...engine, code: "stall" })).toBe(engine);
});

test("requestStop records before it interrupts", async () => {
  const deps = setup();
  const todo = deps.ledger.addTodo({ project: "p", folder: order.folder, brief: "x", workClass: "interactive", createdBy: "operator" }, 1);
  deps.ledger.updateTodo(todo.id, { orderId: "o1", status: "running" });
  let atInterrupt: unknown;
  let got: RunStop | undefined;
  deps.registry.attachControl("o1", fakeControl((stop) => {
    got = stop;
    atInterrupt = deps.ledger.listEvents({ kind: "run_stop_requested" });
  }));
  const kept = await requestStop(deps, "o1", { by: operator.by, code: "operator_stop", note: "secret command text" });
  expect(atInterrupt).toHaveLength(1);
  const [event] = deps.ledger.listEvents({ kind: "run_stop_requested" });
  expect(event).toMatchObject({ at: AT, orderId: "o1", sessionId: "o1", data: { todo: todo.id, by: "operator", surface: "web", code: "operator_stop" } });
  expect(JSON.stringify(event)).not.toContain("secret command text");
  expect(got).toEqual({ by: operator.by, code: "operator_stop", at: AT, todoId: todo.id, note: "secret command text" });
  expect(kept).toEqual(got!);
});

test("requestStop records the todo's current order, not the session's first one", async () => {
  const deps = setup();
  const todo = deps.ledger.addTodo({ project: "p", folder: order.folder, brief: "x", workClass: "interactive", createdBy: "operator" }, 1);
  deps.ledger.updateTodo(todo.id, { orderId: "o2", status: "running" });
  await requestStop(deps, "o1", { by: { kind: "engine", reason: "idle" }, code: "idle", todoId: todo.id });
  const [event] = deps.ledger.listEvents({ kind: "run_stop_requested" });
  expect(event).toMatchObject({ orderId: "o2", sessionId: "o1", data: { by: "engine", reason: "idle", code: "idle" } });
});

test("requestStop does nothing for an unknown session", async () => {
  const deps = setup();
  expect(await requestStop(deps, "nope", { by: operator.by, code: "operator_stop" })).toBeUndefined();
  expect(deps.ledger.listEvents({ kind: "run_stop_requested" })).toHaveLength(0);
});

test("a stop before the control is attached reaches it", async () => {
  const deps = setup();
  const kept = await requestStop(deps, "o1", { by: operator.by, code: "operator_stop" });
  deps.registry.remove("o1");
  let got: RunStop | undefined;
  deps.registry.attachControl("o1", fakeControl((stop) => void (got = stop)));
  expect(got).toBe(kept!);
  expect(deps.registry.getControl("o1")).toBeUndefined();
});

test("a stop on a starting session reaches the control when it attaches", async () => {
  const deps = setup();
  const kept = await requestStop(deps, "o1", { by: operator.by, code: "operator_stop" });
  const got: Array<RunStop | undefined> = [];
  const control = fakeControl((stop) => void got.push(stop));
  deps.registry.attachControl("o1", control);
  expect(got).toEqual([kept]);
  expect(deps.registry.getControl("o1")).toBe(control);
  deps.registry.attachControl("o1", control);
  expect(got).toHaveLength(1); // delivered once
});

test("a stop on an idle session does not cut its next run", async () => {
  const deps = setup();
  deps.registry.setStatus("o1", "idle");
  await requestStop(deps, "o1", { by: operator.by, code: "operator_stop" });
  let calls = 0;
  deps.registry.attachControl("o1", fakeControl(() => void calls++));
  expect(calls).toBe(0);
});

test("stopLine names who stopped the run and how", () => {
  const stop = (by: RunStop["by"]): RunStop => ({ by, code: "operator_stop", at: AT });
  expect(stopLine(stop({ kind: "operator", surface: "web" }), AT)).toBe("stopped by you from the console at 17:34 UTC");
  expect(stopLine(stop({ kind: "operator", surface: "telegram" }), AT)).toBe("stopped by you from Telegram at 17:34 UTC");
  expect(stopLine(stop({ kind: "operator", surface: "command" }), AT)).toBe("stopped by you with /kill at 17:34 UTC");
  expect(stopLine(stop({ kind: "company" }), AT)).toBe("stopped by the chief of staff at 17:34 UTC");
  expect(stopLine(stop({ kind: "engine", reason: "engine reload" }), AT)).toBe("stopped by Neo: engine reload");
});

test("plainRunError replaces only the raw SDK diagnostic", () => {
  expect(plainRunError("[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"))
    .toBe("The worker's run ended in the middle of a step, and the SDK gave no reason.");
  expect(plainRunError("tests failed: [ede_diagnostic] was in the log")).toBe("tests failed: [ede_diagnostic] was in the log");
  expect(plainRunError("interrupted")).toBe("interrupted");
});

test("a stop on a reused session is recorded on the order of its current run, not its first", async () => {
  const deps = setup(); // the session's own order is o1
  const todo = deps.ledger.addTodo({ project: "p", folder: order.folder, brief: "x", workClass: "interactive", createdBy: "operator" }, 1);
  deps.ledger.updateTodo(todo.id, { orderId: "o2", status: "running" });
  deps.registry.noteRun("o1", { orderId: "o2", todoId: todo.id });
  deps.registry.attachControl("o1", fakeControl(() => {}));
  await requestStop(deps, "o1", { by: operator.by, code: "operator_stop" });
  expect(deps.ledger.listEvents({ kind: "run_stop_requested" })[0]).toMatchObject({ orderId: "o2", data: { todo: todo.id } });
});
