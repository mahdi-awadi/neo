// ADR-0166: the wait-loop guard — the pure judge, and the sweep that stops a judged loop once.
import { test, expect } from "bun:test";
import { judgeWaitLoop, createWaitLoopGuard } from "../src/engine/wait-loop-guard";
import { DEFAULT_TOOL_CONTROL_CFG, readToolControlCfg } from "../src/engine/tool-control";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import type { ToolCalls } from "../src/types";
import { createToolCalls } from "../src/engine/tool-calls";

const cfg = { waitLoopEndedGraceMs: 60_000, waitLoopMaxMs: 7_200_000 };

test("judge: ended task only after the grace from the later of loop start and task end", () => {
  const loop = { since: 1000, names: ["a.output"] };
  expect(judgeWaitLoop(loop, new Map([["a.output", { endedAt: 500 }]]), 1000 + 59_999, cfg)).toBeUndefined();
  expect(judgeWaitLoop(loop, new Map([["a.output", { endedAt: 500 }]]), 1000 + 60_000, cfg)).toBe("ended-task");
  expect(judgeWaitLoop(loop, new Map([["a.output", { endedAt: 5000 }]]), 5000 + 59_999, cfg)).toBeUndefined();
  expect(judgeWaitLoop(loop, new Map([["a.output", { endedAt: 5000 }]]), 5000 + 60_000, cfg)).toBe("ended-task");
});

test("judge: a live log, a mixed live+ended loop, or unknown names are not ended-task", () => {
  const now = 10_000_000;
  expect(judgeWaitLoop({ since: 0, names: ["a.output"] }, new Map([["a.output", {}]]), now, { ...cfg, waitLoopMaxMs: 0 })).toBeUndefined();
  expect(judgeWaitLoop({ since: 0, names: ["a.output", "b.output"] }, new Map([["a.output", {}], ["b.output", { endedAt: 1 }]]), now, { ...cfg, waitLoopMaxMs: 0 })).toBeUndefined();
  expect(judgeWaitLoop({ since: 0, names: ["x.output"] }, new Map(), now, { ...cfg, waitLoopMaxMs: 0 })).toBeUndefined();
  // unknown names are ignored when another named file is known and ended
  expect(judgeWaitLoop({ since: 0, names: ["x.output", "b.output"] }, new Map([["b.output", { endedAt: 1 }]]), now, { ...cfg, waitLoopMaxMs: 0 })).toBe("ended-task");
});

test("judge: too-long after maxMs; 0 turns each limit off; ended-task wins", () => {
  const loop = { since: 0, names: [] };
  expect(judgeWaitLoop(loop, new Map(), 7_199_999, cfg)).toBeUndefined();
  expect(judgeWaitLoop(loop, new Map(), 7_200_000, cfg)).toBe("too-long");
  expect(judgeWaitLoop(loop, new Map(), 9e9, { ...cfg, waitLoopMaxMs: 0 })).toBeUndefined();
  const l2 = { since: 0, names: ["a.output"] };
  const logs = new Map([["a.output", { endedAt: 1 }]]);
  expect(judgeWaitLoop(l2, logs, 9e9, cfg)).toBe("ended-task");
  expect(judgeWaitLoop(l2, logs, 9e9, { ...cfg, waitLoopEndedGraceMs: 0 })).toBe("too-long");
});

test("config: defaults, 0 is valid, bad values fall back", () => {
  expect(DEFAULT_TOOL_CONTROL_CFG).toMatchObject(cfg);
  expect(readToolControlCfg({ waitLoopEndedGraceMs: 0, waitLoopMaxMs: 0 })).toMatchObject({ waitLoopEndedGraceMs: 0, waitLoopMaxMs: 0 });
  expect(readToolControlCfg({ waitLoopEndedGraceMs: 5000, waitLoopMaxMs: 9000 })).toMatchObject({ waitLoopEndedGraceMs: 5000, waitLoopMaxMs: 9000 });
  for (const bad of [-1, 1.5, "60", null]) expect(readToolControlCfg({ waitLoopEndedGraceMs: bad, waitLoopMaxMs: bad })).toMatchObject(cfg);
});

function rig(over: { stop?: ToolCalls["stop"]; logs?: Map<string, { endedAt?: number }>; loop?: { since: number; names: string[] }; notLoop?: boolean } = {}) {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "s1", source: "neo", folder: "/home/aqela", task: "t", chatId: 1, createdAt: 0 }, 0);
  const steers: string[] = [];
  const stops: string[] = [];
  const tools = {
    provider: "claude",
    running: () => [],
    background: async () => ({ ok: true }),
    stop: over.stop ?? (async (id: string) => (stops.push(id), { ok: true, taskId: "t1" })),
    liveBackground: () => [{ toolUseId: "toolu_L", taskId: "t1", ...(over.notLoop ? {} : { waitLoop: over.loop ?? { since: 0, names: ["p.output"] } }) }],
    taskLogs: () => over.logs ?? new Map([["p.output", { endedAt: 10 }]]),
  } as unknown as ToolCalls;
  registry.attachControl(s.id, { followUp: (t: string, timing: string) => void steers.push(`${timing}: ${t}`), interrupt: async () => {}, tools } as never);
  const deps = { registry, ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: { list: () => [], environ: () => undefined, cmdline: () => undefined, ppid: () => undefined, cwd: () => undefined }, sleep: async () => {}, now: () => 1_000_000 };
  return { registry, ledger, s, steers, stops, deps };
}

test("sweep: stops an ended-task loop once, records the event without command text, steers the worker", async () => {
  const r = rig();
  const guard = createWaitLoopGuard(r.deps);
  expect(await guard.sweep()).toBe(1);
  expect(r.steers).toHaveLength(1);
  expect(r.steers[0]).toContain("Neo stopped your wait loop (the task it waits on already ended).");
  expect(r.steers[0]).toContain("already complete");
  const ev = r.ledger.listEvents({ kind: "wait_loop_stopped" });
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data).toEqual({ project: "aqela", session: r.s.name, toolUseId: "toolu_L", verdict: "ended-task", ageMs: 1_000_000 });
  expect(await guard.sweep()).toBe(0);
  expect(r.stops).toEqual(["toolu_L"]);
});

test("sweep: a live task, or a background call that is not a loop, is left alone", async () => {
  const live = rig({ logs: new Map([["p.output", {}]]), loop: { since: 999_000, names: ["p.output"] } });
  expect(await createWaitLoopGuard(live.deps).sweep()).toBe(0);
  const plain = rig({ notLoop: true });
  expect(await createWaitLoopGuard(plain.deps).sweep()).toBe(0);
  expect(plain.stops).toEqual([]);
});

test("sweep: a failing stop is retried up to 3 times, reported once, then given up", async () => {
  let calls = 0;
  const r = rig({ stop: async () => (calls++, { ok: false, reason: "boom" }) });
  const guard = createWaitLoopGuard(r.deps);
  for (let i = 0; i < 5; i++) expect(await guard.sweep()).toBe(0);
  expect(calls).toBe(3);
  expect(r.ledger.listEvents({ kind: "wait_loop_stop_failed" })).toHaveLength(1);
  expect(r.ledger.listEvents({ kind: "wait_loop_stopped" })).toHaveLength(0);
});

test("sweep: a session that throws does not stop the sweep", async () => {
  const r = rig();
  const bad = r.registry.add({ id: "s2", source: "neo", folder: "/home/other", task: "t", chatId: 1, createdAt: 0 }, 0);
  r.registry.attachControl(bad.id, { followUp: () => {}, interrupt: async () => {}, tools: { provider: "claude", running: () => { throw new Error("x"); } } } as never);
  expect(await createWaitLoopGuard(r.deps).sweep()).toBe(1);
});

test("regression (aqela 22 Dec): a helper's backgrounded `until grep` loop on an ended task's log is stopped and frees the project", async () => {
  let clock = 1_000;
  const tracker = createToolCalls(() => clock);
  const dir = "/tmp/claude-0/-home-aqela/sess/tasks";
  // The producer: a backgrounded test run, later finished.
  tracker.onToolUse("tu_prod", "Bash", { command: "pytest -x" });
  tracker.onTask({ subtype: "task_started", task_id: "prod", tool_use_id: "tu_prod", is_backgrounded: true });
  tracker.onToolResult("tu_prod", `Command running in background with ID: prod. Output is being written to: ${dir}/prod.output. You will be notified.`);
  // The loop: waits on the producer's log, lowercase pattern that never matches "FAILED".
  clock = 2_000;
  tracker.onToolUse("tu_loop", "Bash", { command: `until grep -qE "passed|failed|error" ${dir}/prod.output; do sleep 3; done; tail -12 ${dir}/prod.output` });
  tracker.onTask({ subtype: "task_started", task_id: "loop", tool_use_id: "tu_loop", is_backgrounded: true });
  tracker.onToolResult("tu_loop", `Command running in background with ID: loop. Output is being written to: ${dir}/loop.output. You will be notified.`);
  tracker.onTask({ subtype: "background_tasks_changed", tasks: [{ task_id: "prod" }, { task_id: "loop" }] });
  clock = 5_000;
  tracker.onTask({ subtype: "task_notification", task_id: "prod", tool_use_id: "tu_prod", output_file: `${dir}/prod.output` });
  tracker.onTask({ subtype: "background_tasks_changed", tasks: [{ task_id: "loop" }] });
  expect(tracker.liveBackground().map((b) => b.taskId)).toEqual(["loop"]);

  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "s1", source: "neo", folder: "/home/aqela", task: "t", chatId: 1, createdAt: 0 }, 0);
  const stopped: string[] = [];
  const tools = {
    provider: "claude",
    running: () => tracker.running(),
    background: async () => ({ ok: false }),
    stop: async (id: string) => {
      stopped.push(id);
      tracker.onTask({ subtype: "background_tasks_changed", tasks: [] }); // the SDK drops the stopped task
      return { ok: true, taskId: "loop" };
    },
    liveBackground: () => tracker.liveBackground(),
    taskLogs: () => tracker.taskLogs(),
  } as unknown as ToolCalls;
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, tools } as never);
  let now = 5_000 + 59_999;
  const deps = { registry, ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: { list: () => [], environ: () => undefined, cmdline: () => undefined, ppid: () => undefined, cwd: () => undefined }, sleep: async () => {}, now: () => now };
  const guard = createWaitLoopGuard(deps);
  expect(await guard.sweep()).toBe(0); // inside the grace
  now = 5_000 + 60_000;
  expect(await guard.sweep()).toBe(1);
  expect(stopped).toEqual(["tu_loop"]);
  // Nothing is tracked any more, so the todo queue's `background_task` hold has no reason to stay.
  expect(tracker.liveBackground()).toEqual([]);
  expect(tracker.liveTasks()).toBe(0);
});

test("sweep: concurrent calls share one pass (one stop, one event)", async () => {
  let stops = 0;
  const r = rig({ stop: async () => { stops++; await new Promise((res) => setTimeout(res, 20)); return { ok: true, taskId: "t1" }; } });
  const g = createWaitLoopGuard(r.deps);
  const [a, b] = await Promise.all([g.sweep(), g.sweep()]);
  expect([a, b]).toEqual([1, 1]);
  expect(stops).toBe(1);
  expect(r.ledger.listEvents({ kind: "wait_loop_stopped" })).toHaveLength(1);
});

test("sweep: a FOREGROUND loop older than maxMs is stopped", async () => {
  const r = rig();
  const tools = r.registry.getControl(r.s.id)!.tools as unknown as Record<string, unknown>;
  tools.running = () => [{ toolUseId: "toolu_F", tool: "Bash", summary: "until ...", since: 0, waitLoop: { since: 0, names: [] } }];
  tools.liveBackground = () => [];
  expect(await createWaitLoopGuard({ ...r.deps, cfg: { ...r.deps.cfg, waitLoopMaxMs: 500_000 } }).sweep()).toBe(1);
  expect(r.stops).toEqual(["toolu_F"]);
  expect(r.ledger.listEvents({ kind: "wait_loop_stopped" })[0]!.data).toMatchObject({ toolUseId: "toolu_F", verdict: "too-long" });
});

test("a loop followed by real work is never tracked, so never judged", () => {
  const t = createToolCalls(() => 1);
  t.onToolUse("tu", "Bash", { command: "until grep -q X p.output; do sleep 3; done && bun run migrate" });
  expect(t.running()[0]!.waitLoop).toBeUndefined();
});

test("ended-task never fires for a loop with no names; only the time limit applies", () => {
  const logs = new Map([["a.output", { endedAt: 1 }]]);
  const loop = { since: 0, names: [] };
  expect(judgeWaitLoop(loop, logs, 100_000, cfg)).toBeUndefined();
  expect(judgeWaitLoop(loop, logs, 7_200_000, cfg)).toBe("too-long");
});
