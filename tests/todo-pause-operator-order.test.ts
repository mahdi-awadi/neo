// ADR-0125: an operator's own order resumes a queue the operator paused (`/todo pause`), and nothing else does.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { operatorTurnMessage, type DispatchDeps } from "../src/engine/dispatch";
import type { RunResult } from "../src/engine/session-runner";
import { createTodoQueue, MANUAL_PAUSE_REASON } from "../src/engine/todo-queue";

const settle = () => new Promise((r) => setTimeout(r, 25));
const bad = (summary = "boom"): RunResult => ({ ok: false, sessionId: "", summary, costUsd: 0 });
const writerConflict = () => ({ ...bad("thread writer-thread already has an active writer"), sessionId: "writer-thread", sessionConflict: true });
const waitFailed = async (ledger: ReturnType<typeof openLedger>, id: number) => {
  for (let i = 0; i < 100 && ledger.todoById(id)?.status === "running"; i++) await settle();
};

function setup(opts: { onFailure?: "continue" | "pause" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "neo-pause-order-"));
  mkdirSync(join(root, "adminli"));
  const replies: string[] = [];
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const deps: DispatchDeps = {
    ledger,
    registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text) => void replies.push(text),
    askApproval: async () => "deny",
    workRoot: root,
  };
  const runs: Array<{ task: string; finish: (r: RunResult) => void }> = [];
  const start = (order: { task: string }) => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    runs.push({ task: order.task, finish });
    return { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  const queue = createTodoQueue({
    ledger,
    registry,
    onFailure: () => opts.onFailure ?? "continue",
    dispatchOpts: { start: start as never, now: () => 1_000, signals: () => ({ occupancy: 0.1, contextTokens: 50_000, turns: 1, ageMs: 0, idleMs: 0 }) },
  });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  const folder = join(root, "adminli");
  const operatorMsg = ledger.insertMessage({ chatId: 1, role: "user", content: "check the issues", at: 1, surface: "telegram" });
  const resumedEvents = () => ledger.eventsInWindow({ kinds: ["todo_queue_resumed"], folder, since: 0, until: 10_000_000_000_000, limit: 50 });
  return { folder, replies, ledger, deps, queue, runs, operatorMsg, resumedEvents };
}
const order = (brief: string, extra: Record<string, unknown> = {}) => ({ project: "adminli", brief, workClass: "interactive" as const, ...extra });

test("AC1/AC2: an operator order lifts a manual pause, older todos run first, the reply says so", async () => {
  const { queue, ledger, deps, runs, folder, replies, operatorMsg, resumedEvents } = setup();
  queue.pause("adminli");
  await queue.submit(order("older one"), deps, 1);
  await queue.submit(order("older two"), deps, 1);
  expect(runs).toHaveLength(0);
  const out = await queue.submit(order("the order", { operatorMessageId: operatorMsg }), deps, 1);
  await settle();
  expect(ledger.todoPaused(folder)).toBeUndefined();
  expect(runs.map((r) => r.task.includes("older one"))[0]).toBe(true); // FIFO: the oldest starts first
  expect(runs).toHaveLength(1);
  expect(ledger.todoById(3)?.status).toBe("queued");
  expect(out).toContain("the queue was paused by request; resumed because this order came from you — 2 older todo(s) run first");
  expect(replies.join("\n")).toContain("resumed because this order came from you — 2 older todo(s) run first");
  const ev = resumedEvents();
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data).toMatchObject({ project: "adminli", by: "order", todoId: 3, ahead: 2, msgId: operatorMsg });
});

test("AC1: a free, empty paused queue starts the order exactly once, in the same call", async () => {
  const { queue, ledger, deps, runs, folder, operatorMsg } = setup();
  queue.pause("adminli");
  const out = await queue.submit(order("the order", { operatorMessageId: operatorMsg }), deps, 1);
  await settle();
  expect(runs).toHaveLength(1);
  expect(ledger.todoPaused(folder)).toBeUndefined();
  expect(ledger.todoById(1)?.status).toBe("running");
  expect(out).toContain("resumed because this order came from you");
  expect(out).not.toContain("older todo");
});

test("AC3: no operator message id (company, loop, plan, engine turn) leaves the pause and asks the operator", async () => {
  const { queue, ledger, deps, runs, folder, resumedEvents } = setup();
  queue.pause("adminli");
  const out = await queue.submit(order("follow-up"), deps, 1);
  await settle();
  expect(ledger.todoPaused(folder)?.reason).toBe(MANUAL_PAUSE_REASON);
  expect(runs).toHaveLength(0);
  expect(out).toContain("PAUSED");
  expect(out).toContain("Ask the operator whether to resume it now (/todo resume adminli); until then it waits.");
  expect(resumedEvents()).toHaveLength(0);
});

test("AC3: a protective pause (failed todo, restart cut, any other reason) is never lifted by an order", async () => {
  const { queue, ledger, deps, runs, folder, operatorMsg } = setup({ onFailure: "pause" });
  await queue.submit(order("first"), deps, 1);
  await queue.submit(order("second"), deps, 1);
  runs[0]!.finish(bad());
  await waitFailed(ledger, 1);
  expect(ledger.todoPaused(folder)?.reason).toBe("#1 failed");
  const out = await queue.submit(order("the order", { operatorMessageId: operatorMsg }), deps, 1);
  await settle();
  expect(ledger.todoPaused(folder)?.reason).toBe("#1 failed");
  expect(runs).toHaveLength(1);
  expect(out).toContain("Ask the operator whether to resume it now (/todo resume adminli)");
  ledger.setTodoPaused(folder, "#9 cut short by a restart", 5);
  await queue.submit(order("again", { operatorMessageId: operatorMsg }), deps, 1);
  expect(ledger.todoPaused(folder)?.reason).toBe("#9 cut short by a restart");
});

test("AC4: a failed writer-conflict todo blocks the lift; the reply gives the conflict text and the pause stays", async () => {
  const { queue, ledger, deps, runs, folder, operatorMsg, resumedEvents } = setup();
  await queue.submit(order("original work"), deps, 1);
  queue.pause("adminli");
  runs[0]!.finish(writerConflict());
  await waitFailed(ledger, 1);
  expect(ledger.todoPaused(folder)?.reason).toBe(MANUAL_PAUSE_REASON);
  const out = await queue.submit(order("the order", { operatorMessageId: operatorMsg }), deps, 1);
  await settle();
  expect(ledger.todoPaused(folder)?.reason).toBe(MANUAL_PAUSE_REASON);
  expect(out).toContain("session writer conflict — verify the writer has finished, then /todo retry 1");
  expect(out).not.toContain("Ask the operator whether to resume");
  expect(out.match(/paused/gi)).toHaveLength(1);
  expect(runs).toHaveLength(1);
  expect(resumedEvents()).toHaveLength(0);
});

test("AC5: pause() and the lift share one constant, with no second literal", () => {
  const { queue, ledger, folder } = setup();
  queue.pause("adminli");
  expect(ledger.todoPaused(folder)?.reason).toBe(MANUAL_PAUSE_REASON);
  expect(queue.pause("adminli")).toContain("your own new orders resume it");
  const src = readFileSync(new URL("../src/engine/todo-queue.ts", import.meta.url), "utf8");
  expect(src.split('"paused by request"')).toHaveLength(2); // only the constant's definition
});

test("a side-lane brief never lifts the pause", async () => {
  const { queue, ledger, deps, runs, folder, operatorMsg, resumedEvents } = setup();
  queue.pause("adminli");
  await queue.submit(order("older main", {}), deps, 1);
  await queue.submit(order("side job", { operatorMessageId: operatorMsg, lane: "side", kind: "read-only" }), deps, 1);
  await settle();
  expect(ledger.todoPaused(folder)?.reason).toBe(MANUAL_PAUSE_REASON);
  expect(ledger.todoById(1)?.status).toBe("queued"); // the paused main todo did not start
  expect(resumedEvents()).toHaveLength(0);
  expect(runs.some((r) => r.task.includes("older main"))).toBe(false);
});

test("a manual resume still works and records its own event", async () => {
  const { queue, ledger, folder, resumedEvents } = setup();
  queue.pause("adminli");
  expect(queue.resume("adminli")).toContain("queue resumed");
  expect(ledger.todoPaused(folder)).toBeUndefined();
  expect(resumedEvents()[0]!.data).toMatchObject({ by: "command" });
});

test("AC6: operatorTurnMessage reads only the live operator message, never an engine turn or a non-user line", () => {
  const ledger = openLedger(":memory:");
  const user = ledger.insertMessage({ chatId: 1, role: "user", content: "do it", at: 1, surface: "telegram" });
  const web = ledger.insertMessage({ chatId: 1, role: "user", content: "do it", at: 1, surface: "web" });
  const assistant = ledger.insertMessage({ chatId: 1, role: "assistant", content: "ok", at: 2, surface: "telegram" });
  const engineLine = ledger.insertMessage({ chatId: 1, role: "user", content: "result", at: 3, surface: "engine" });
  expect(operatorTurnMessage(ledger, { msgId: user, threadId: 1 })?.id).toBe(user);
  expect(operatorTurnMessage(ledger, { msgId: web, threadId: 1 })?.id).toBe(web);
  expect(operatorTurnMessage(ledger, { msgId: user, threadId: 1, engine: true })).toBeUndefined();
  expect(operatorTurnMessage(ledger, { msgId: assistant, threadId: 1 })).toBeUndefined();
  expect(operatorTurnMessage(ledger, { msgId: engineLine, threadId: 1 })).toBeUndefined();
  expect(operatorTurnMessage(ledger, undefined)).toBeUndefined();
});
