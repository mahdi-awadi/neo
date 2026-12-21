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

const membership = (...tasks: unknown[]) => ({ type: "system", subtype: "background_tasks_changed", tasks, session_id: "s" });

test("background membership holds a missing start and releases a missing completion at the next idle", async () => {
  const job = { task_id: "t1", task_type: "local_bash" };
  const onlyLevel = await run([state("running"), membership(job), state("idle")]);
  expect(onlyLevel.settled()).toBe(0);
  const noEnd = await run([state("running"), ...start, membership(job), state("idle"),
    membership(), state("running"), state("idle")]);
  expect(noEnd.settled()).toBe(1);
  const ambient = await run([state("running"), membership({ ...job, ambient: true }), state("idle")]);
  expect(ambient.settled()).toBe(1);
});

test("a missing tool id on completion cannot keep a background worker busy forever", async () => {
  const r = await run([...start, state("idle"), { type: "system", subtype: "task_notification", task_id: "t1",
    status: "completed", session_id: "s" }, state("running"), state("idle")]);
  expect(r.settled()).toBe(1);
});

test("a cold retry forgets background membership and tool handles from a failed resume", async () => {
  let opens = 0, settled = 0;
  const query = () => (async function* () {
    if (++opens === 1) {
      yield* start;
      yield membership({ task_id: "t1" });
      yield { type: "result", subtype: "error_during_execution", is_error: true,
        errors: ["No conversation found with session ID: abc"], session_id: "s" };
    } else {
      yield state("running");
      yield state("idle");
    }
  })();
  const worker = startOrder(order(), { onMessage() {}, onEscalation: async () => "deny", onSettled: () => { settled++; } },
    { query: query as never, resume: "abc" });
  await worker.done;
  expect(opens).toBe(2);
  expect(worker.tools?.liveTasks?.()).toBe(0);
  expect(worker.tools?.liveBackground?.()).toEqual([]);
  expect(settled).toBe(1);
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

// 3 Dec 2026 (eticket-v3 #1850): the worker ended its turn (`result`) with nothing running, but the CLI's
// `idle` never came; the session stayed "in turn" for 16 hours. After `turnIdleGraceMs` with no live tool
// call, no live task and no queued input, the engine treats the turn boundary as idle.
const assistantText = { type: "assistant", message: { content: [{ type: "text", text: "done" }] } };
const result = { type: "result", subtype: "success", result: "done", session_id: "s", total_cost_usd: 0 };
function openAfter(msgs: unknown[], holdMs: number) {
  return ((args: { prompt: AsyncIterable<unknown> }) => (async function* () {
    await args.prompt[Symbol.asyncIterator]().next(); // a real SDK pulls the brief at once
    for (const m of msgs) yield m;
    await new Promise((r) => setTimeout(r, holdMs)); // the stream stays open: no idle, no end
  })()) as never;
}
const shell = (grace: number) => ({ defaultTimeoutMs: 0, maxTimeoutMs: 0, bgWaitCeilingMs: 0, turnIdleGraceMs: grace });

for (const gotIdle of [true, false]) {
  test(`after the last background task finishes a missing wake cannot strand the settled callback (idle=${gotIdle})`, async () => {
    let settles = 0, ends = 0;
    const observations: number[] = [];
    const events: string[] = [];
    const msgs = [state("running"), ...start, membership({ task_id: "t1" }), assistantText, result,
      ...(gotIdle ? [state("idle")] : []), membership()];
    const query = ({ prompt }: { prompt: AsyncIterable<unknown> }) => (async function* () {
      await prompt[Symbol.asyncIterator]().next();
      yield* msgs;
      observations.push(settles);
      await Bun.sleep(100);
      observations.push(settles);
      yield state("idle"); // a late confirmation cannot settle the same turn again
    })();
    await startOrder(order(), { onMessage() {}, onEscalation: async () => "deny",
      onEvent: kind => { events.push(kind); }, onSettled: () => { settles++; }, onTurnEnd: () => { ends++; } },
      { query: query as never, workerShell: shell(30) }).done;
    expect(observations).toEqual([0, 1]);
    expect(events).toContain(gotIdle ? "session_background_settled" : "session_idle_inferred");
    expect(settles).toBe(1);
    expect(ends).toBe(2); // the turn and the final close, no duplicate idle edge
  });
}

test("background completion never cuts off a waking turn or another task and respects disabled inference", async () => {
  for (const block of ["wake", "busy", "disabled"] as const) {
    const msgs = [state("running"), ...start, membership({ task_id: "t1" }), assistantText, result, state("idle"), membership()];
    if (block === "wake") msgs.push(state("running"));
    if (block === "busy") msgs.push(membership({ task_id: "t2" }));
    const r = await run([], { query: openAfter(msgs, 100), workerShell: shell(block === "disabled" ? 0 : 30) });
    expect(r.settled()).toBe(0);
  }
});

test("background completion cannot settle while an input is still queued", async () => {
  const query = () => (async function* () {
    yield* [state("running"), ...start, membership({ task_id: "t1" }), assistantText, result, state("idle"), membership()];
    await Bun.sleep(100);
  })();
  const r = await run([], { query: query as never, workerShell: shell(30) });
  expect(r.settled()).toBe(0);
});

test("a real wake inside the grace settles once at the new turn's idle", async () => {
  const msgs = [state("running"), ...start, state("idle"),
    { type: "system", subtype: "task_notification", task_id: "t1", session_id: "s" },
    state("running"), assistantText, result, state("idle")];
  const r = await run([], { query: openAfter(msgs, 100), workerShell: shell(30) });
  expect(r.settled()).toBe(1);
});

test("a result with nothing running and no idle settles after the idle grace", async () => {
  let settled = 0;
  const events: string[] = [];
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++, onEvent: (k) => void events.push(k) };
  const run = startOrder(order(), h, { query: openAfter([state("running"), assistantText, result], 150), workerShell: shell(40) });
  await new Promise((r) => setTimeout(r, 100));
  expect(settled).toBe(1);
  expect(run.active()).toBe(false);
  expect(events).toContain("session_idle_inferred");
  await run.done;
  expect(settled).toBe(1);
});

test("a result while a background task is live never infers idle", async () => {
  let settled = 0;
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++ };
  const run = startOrder(order(), h, { query: openAfter([state("running"), ...start, assistantText, result], 150), workerShell: shell(40) });
  await new Promise((r) => setTimeout(r, 100));
  expect(settled).toBe(0);
  expect(run.active()).toBe(true);
  await run.done;
});

test("the CLI's own idle inside the grace settles once, never twice", async () => {
  let settled = 0;
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++ };
  await startOrder(order(), h, { query: openAfter([state("running"), assistantText, result, state("idle")], 100), workerShell: shell(40) }).done;
  expect(settled).toBe(1);
});

test("a new running state inside the grace cancels the inferred idle", async () => {
  let settled = 0;
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++ };
  const run = startOrder(order(), h, { query: openAfter([state("running"), assistantText, result, state("running")], 120), workerShell: shell(40) });
  await new Promise((r) => setTimeout(r, 90));
  expect(settled).toBe(0);
  expect(run.active()).toBe(true);
  await run.done;
});

test("turnIdleGraceMs 0 turns the inference off", async () => {
  let settled = 0;
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++ };
  const run = startOrder(order(), h, { query: openAfter([state("running"), assistantText, result], 120), workerShell: shell(0) });
  await new Promise((r) => setTimeout(r, 90));
  expect(settled).toBe(0);
  await run.done;
});

test("every CLI session state change is recorded", async () => {
  const states: unknown[] = [];
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onEvent: (k, d) => void (k === "session_state" && states.push((d as { state: string }).state)) };
  await startOrder(order(), h, { query: q(state("running"), state("idle")) }).done;
  expect(states).toEqual(["running", "idle"]);
});

// Review (3 Dec): `task_started` comes for FOREGROUND Bash too (docs/sdk-notes.md, is_backgrounded false) and such a
// task gets no `task_notification`. Its tool result ends it, or the live-task count never reaches 0 and the
// idle grace never fires in a real session.
test("a foreground call's task ends with its tool result, so the idle grace still fires", async () => {
  let settled = 0;
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++ };
  const fg = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "f1", name: "Bash", input: { command: "git log -1" } }] } },
    { type: "system", subtype: "task_started", task_id: "tf1", tool_use_id: "f1", is_backgrounded: false, task_type: "local_bash", session_id: "s" },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "f1", content: "abc123 fix" }] } },
  ];
  const run = startOrder(order(), h, { query: openAfter([state("running"), ...fg, assistantText, result], 150), workerShell: shell(40) });
  await new Promise((r) => setTimeout(r, 100));
  expect(settled).toBe(1);
  await run.done;
});

test("an async subagent launch stays live after its launch result until its notification", async () => {
  let settled = 0;
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++ };
  const agent = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a1", name: "Agent", input: { prompt: "x" } }] } },
    { type: "system", subtype: "task_started", task_id: "ta1", tool_use_id: "a1", is_backgrounded: true, task_type: "local_agent", session_id: "s" },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a1", content: "Async agent launched successfully." }] } },
  ];
  const run = startOrder(order(), h, { query: openAfter([state("running"), ...agent, assistantText, result], 150), workerShell: shell(40) });
  await new Promise((r) => setTimeout(r, 100));
  expect(settled).toBe(0);
  expect(run.active()).toBe(true);
  await run.done;
});

test("new turn content after the result (a queued message the CLI ran) cancels the idle grace", async () => {
  let settled = 0;
  const h: RunHandlers = { onMessage() {}, onEscalation: async () => "deny", onSettled: () => void settled++ };
  const more = { type: "assistant", message: { content: [{ type: "text", text: "on it — next step" }] } };
  const run = startOrder(order(), h, { query: openAfter([state("running"), assistantText, result, more], 150), workerShell: shell(40) });
  await new Promise((r) => setTimeout(r, 100));
  expect(settled).toBe(0);
  expect(run.active()).toBe(true);
  await run.done;
});
