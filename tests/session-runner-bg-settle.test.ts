import { test, expect } from "bun:test";
import { startOrder, type RunHandlers } from "../src/engine/session-runner";
import type { Order } from "../src/types";

const order = (): Order => ({ id: "o1", source: "neo", folder: "/tmp", task: "do it", chatId: 1, createdAt: 1 });
const state = (s: string) => ({ type: "system", subtype: "session_state_changed", state: s, session_id: "s" });
const start = [
  { type: "assistant", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "sleep 20" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "Output is being written to: /tmp/t1.output" }] } },
  { type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "b1", session_id: "s" },
];
const q = (...msgs: unknown[]) => (() => (async function* () { for (const m of msgs) yield m; })()) as never;
function run(msgs: unknown[], extra = {}) {
  let settled = 0, ends = 0;
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++, onTurnEnd: () => void ends++ };
  return startOrder(order(), h, { query: q(...msgs), ...extra }).done.then(() => ({ settled: () => settled, ends: () => ends }));
}

test("K.3 idle with a live background task ends the turn but does not settle", async () => {
  const r = await run([...start, state("running"), state("idle")]);
  expect(r.settled()).toBe(0);
});

test("K.3 the woken turn's idle settles the run once", async () => {
  const r = await run([...start, state("idle"), { type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "b1", session_id: "s" }, state("running"), state("idle")]);
  expect(r.settled()).toBe(1);
});

test("K.3 idle with no background task settles at once", async () => {
  const r = await run([state("running"), state("idle")]);
  expect(r.settled()).toBe(1);
});

test("K.3 a task that never ends is bounded by the background wait ceiling", async () => {
  let settled = 0;
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++ };
  const gen = (async function* () {
    for (const m of [...start, state("idle")]) yield m;
    await new Promise((r) => setTimeout(r, 120)); // the stream stays open past the ceiling
  })();
  await startOrder(order(), h, { query: (() => gen) as never, workerShell: { defaultTimeoutMs: 0, maxTimeoutMs: 0, bgWaitCeilingMs: 40 } }).done;
  expect(settled).toBe(1);
});
