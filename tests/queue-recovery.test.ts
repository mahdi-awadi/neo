import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOpen } from "../src/engine/attention";
import { loadConfig } from "../src/config";
import { recoverInterruptedDispatches } from "../src/engine/dispatch-report";
import { createMeter } from "../src/engine/budget";
import type { DispatchDeps } from "../src/engine/dispatch";
import { DEFAULT_LANES_CFG } from "../src/engine/lanes";
import { openLedger } from "../src/engine/ledger";
import { readQueueTimeline } from "../src/engine/queue-timing";
import { createRegistry } from "../src/engine/registry";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import { createTodoQueue, MANUAL_PAUSE_REASON, type TodoQueueDeps } from "../src/engine/todo-queue";
import { openTrustStore } from "../src/engine/trust";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(overrides: Partial<TodoQueueDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "neo-recovery-"));
  dirs.push(root);
  const project = "test-project";
  const folder = join(root, project);
  mkdirSync(folder);
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  let clock = 100;
  const now = () => clock;
  const runs: Array<{ handlers: RunHandlers; interrupted: number; finish: (r: RunResult) => void }> = [];
  const start = (_: unknown, handlers: RunHandlers) => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((resolve) => { finish = resolve; });
    const run = { handlers, finish, interrupted: 0 };
    runs.push(run);
    return { done, active: () => true, closed: () => false, close() {}, queued: () => 0, followUp() {},
      interrupt: async () => { run.interrupted++; } }; // A hung worker never resolves done.
  };
  const deps: DispatchDeps = {
    ledger, registry, workRoot: root, toolLoopLimit: 3, dispatchProgressMs: 0, dispatchGraceMs: 1,
    trust: openTrustStore(":memory:"), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    reply() {}, askApproval: async () => { clock += 25; return "deny"; },
  };
  const lanes = () => ({ ...DEFAULT_LANES_CFG, worktreeRoot: join(root, "lanes") });
  const queue = createTodoQueue({
    ledger, registry, onFailure: () => "continue", retryBackoffMs: () => [50],
    uncommitted: () => [],
    lanes, ...overrides,
    dispatchOpts: { ...overrides.dispatchOpts, start: start as never, now },
  });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  const brief = { project, brief: "sensitive prompt", workClass: "interactive" as const };
  const submit = () => queue.submit(brief, deps, 1);
  const add = () => ledger.addTodo({ ...brief, folder, createdBy: "operator" }, now());
  const recover = () => queue.recover({ now: now(), lastCommit: () => undefined });
  return { lanes, now, at: (ms: number) => { clock = ms; }, ledger, queue, runs, folder, submit, add, recover };
}

test("queue timing covers live approval, provider backoff and independent completion", async () => {
  const f = fixture();
  await f.submit();
  f.at(105);
  await f.runs[0]!.handlers.onEscalation("sensitive reason");
  f.at(140);
  const first = f.ledger.todoById(1)!.orderId!;
  await f.queue._finishForTest({ orderId: first, ok: false, failure: "api:rate_limit", summary: "limited" });
  expect(f.ledger.todoById(1)).toMatchObject({ status: "retry", retryAt: 190, attempts: 1 });
  f.at(189);
  await f.queue.pump();
  expect(f.runs).toHaveLength(1);
  f.at(200);
  // Release the session the fake _finishForTest left open.
  for (const s of f.queue.launcher()!.deps.registry.list()) f.queue.launcher()!.deps.registry.remove(s.id);
  await f.queue.pump();
  expect(f.runs).toHaveLength(2);
  f.at(220);
  await f.queue._finishForTest({ orderId: f.ledger.todoById(1)!.orderId!, ok: true, summary: "done", verdict: { verdict: "ready", reason: "passed" } });
  const trace = f.ledger.listEvents({ kind: "queue_timing" }).reverse();
  expect(trace.map((e) => e.data?.phase)).toEqual([
    "queued", "eligible", "claimed", "started", "held", "resumed", "retry", "queued", "eligible", "claimed", "started", "verified",
  ]);
  expect(JSON.stringify(trace)).not.toContain("sensitive");
  expect(readQueueTimeline(f.ledger, 1, 999)).toMatchObject({ starts: 2, elapsedMs: 120, engineMs: 10, providerMs: 35, operatorMs: 25, retryMs: 50 });
});

test("timing can be disabled without changing the existing ledger or result", async () => {
  const f = fixture({ queueTiming: false });
  await f.submit();
  await f.queue._finishForTest({ orderId: f.ledger.todoById(1)!.orderId!, ok: true, summary: "done" });
  expect(f.ledger.todoById(1)?.status).toBe("done");
  expect(readQueueTimeline(f.ledger, 1, 999)).toBeUndefined();
});

test("operators can disable instrumentation and boot recovery separately", () => {
  const f = fixture();
  const switches = () => {
    const { todoTiming, todoAutoReclaim } = loadConfig(f.folder);
    return { todoTiming, todoAutoReclaim };
  };
  expect(switches()).toEqual({ todoTiming: true, todoAutoReclaim: true });
  writeFileSync(join(f.folder, "config.json"), JSON.stringify({ todoTiming: false, todoAutoReclaim: false }));
  expect(switches()).toEqual({ todoTiming: false, todoAutoReclaim: false });
  writeFileSync(join(f.folder, "config.json"), JSON.stringify({ todoTiming: false }));
  expect(switches()).toEqual({ todoTiming: false, todoAutoReclaim: true });
});

test("a synthetic dispatch end written by boot does not hide an interrupted verification", async () => {
  const f = fixture();
  await f.submit();
  const orderId = f.ledger.todoById(1)!.orderId!;
  f.ledger.setOrderStart(orderId, { verifyMode: "enforce" });
  f.ledger.recordEvent("verify_started", { orderId, at: 115 });
  expect(recoverInterruptedDispatches(f.ledger, { now: 120, windowMs: 100, lastCommit: () => undefined })).toBe(1);
  const boot = createTodoQueue({ ledger: f.ledger, lanes: f.lanes, registry: createRegistry(), onFailure: () => "continue" });
  expect(boot.recover({ now: 120, lastCommit: () => undefined })).toBe(1);
  expect(f.ledger.todoById(1)?.failure).toBe("verify_unavailable");
});

test("a permitted external effect is held across a lost claim instead of replaying the brief", async () => {
  const f = fixture();
  f.queue.launcher()!.deps.askApproval = async () => "allow";
  await f.submit();
  expect(await f.runs[0]!.handlers.onEscalation("approved external action")).toBe("allow");
  const boot = createTodoQueue({ ledger: f.ledger, lanes: f.lanes, registry: createRegistry(), onFailure: () => "continue" });
  expect(boot.recover({ now: 120, lastCommit: () => undefined })).toBe(1);
  expect(f.ledger.todoById(1)).toMatchObject({ status: "failed", failure: "effect_unknown", attempts: 0 });
  expect(listOpen(f.ledger, { now: 120 })).toHaveLength(1);
});

test("a rate limit after an approved action cannot trigger a warm or queued retry", async () => {
  const f = fixture({ dispatchOpts: { sleep: async () => {} } });
  f.queue.launcher()!.deps.askApproval = async () => "allow";
  await f.submit();
  const r = f.runs[0]!;
  expect(await r.handlers.onEscalation("approved external action")).toBe("allow");
  const result: RunResult = { ok: false, apiError: "rate_limit", sessionId: "s", summary: "limited", costUsd: 0 };
  r.handlers.onTurnComplete?.(result);
  r.finish(result);
  for (let i = 0; i < 50 && f.ledger.todoById(1)?.status === "running"; i++) await Bun.sleep(5);
  expect(f.ledger.listEvents({ kind: "api_retry" })).toHaveLength(0);
  expect(f.ledger.todoById(1)).toMatchObject({ status: "failed", failure: "effect_unknown", attempts: 0 });
  expect(listOpen(f.ledger, { now: 120 })).toHaveLength(1);
});

test("a manual pause counts as operator time for both queued and subsequently added work", async () => {
  const f = fixture();
  await f.submit();
  await f.submit();
  f.at(130);
  f.queue.pause("test-project");
  f.at(150);
  await f.submit();
  f.at(190);
  f.queue.resume("test-project");
  f.at(210);
  expect(readQueueTimeline(f.ledger, 2, f.now())).toMatchObject({ engineMs: 50, operatorMs: 60 });
  expect(readQueueTimeline(f.ledger, 3, f.now())).toMatchObject({ engineMs: 20, operatorMs: 40 });
});

test("queued starts read one candidate and its size without decoding every task and size event", async () => {
  const f = fixture();
  f.ledger.setTodoPaused(f.folder, MANUAL_PAUSE_REASON, 100);
  for (let i = 0; i < 30; i++) await f.submit();
  f.ledger.setTodoPaused(f.folder, null);
  let decodedSizes = 0;
  let decodedQueued = 0;
  const events = f.ledger.listEvents;
  const todos = f.ledger.listTodos;
  f.ledger.listEvents = (opts) => {
    const rows = events(opts);
    if (opts?.kind === "todo_size_set") decodedSizes += rows.length;
    return rows;
  };
  f.ledger.listTodos = (opts) => {
    const rows = todos(opts);
    if (opts.lane === "main" && opts.statuses?.length === 1 && opts.statuses[0] === "queued") decodedQueued += rows.length;
    return rows;
  };
  await f.queue.pump();
  expect(f.ledger.todoById(1)?.status).toBe("running");
  expect(f.runs).toHaveLength(1);
  expect(decodedSizes).toBeLessThanOrEqual(1);
  expect(decodedQueued).toBeLessThanOrEqual(1);
});

test("recovery respects a healthy live lease and does not duplicate even a late completion", async () => {
  const f = fixture();
  await f.submit();
  f.at(99_999_999);
  f.runs[0]!.handlers.onHeartbeat?.();
  expect(f.recover()).toBe(0);
  expect(f.ledger.todoById(1)?.status).toBe("running");
  const orderId = f.ledger.todoById(1)!.orderId!;
  await f.queue._finishForTest({ orderId, ok: true, summary: "done" });
  await f.queue._finishForTest({ orderId, ok: false, summary: "late", failure: "stall" });
  expect(f.recover()).toBe(0);
  expect(f.ledger.todoById(1)?.status).toBe("done");
  expect(f.runs).toHaveLength(1);
});

test("a lost claim retries only once and a real pause survives exhaustion", async () => {
  const f = fixture({ onFailure: () => "pause" });
  const t = f.add();
  f.ledger.updateTodo(t.id, { status: "running", startedAt: 100, orderId: "lost" });
  f.add();
  f.ledger.setTodoPaused(f.folder, MANUAL_PAUSE_REASON, 100);
  f.at(200);
  expect(f.recover()).toBe(1);
  expect(f.recover()).toBe(0);
  expect(f.ledger.todoById(t.id)).toMatchObject({ status: "retry", attempts: 1, retryAt: 250 });
  f.at(300);
  await f.queue.pump();
  expect(f.runs).toHaveLength(0);
  f.ledger.updateTodo(t.id, { status: "running", startedAt: 300, orderId: "lost-again" });
  expect(f.recover()).toBe(1);
  expect(f.ledger.todoById(t.id)).toMatchObject({ status: "failed", attempts: 1 });
  expect(f.ledger.todoPaused(f.folder)?.reason).toBe(MANUAL_PAUSE_REASON);
});

test("a crash after the durable success but before queue settlement cannot re-run completed work", async () => {
  const f = fixture();
  const t = f.add();
  f.ledger.updateTodo(t.id, { status: "running", startedAt: 100, orderId: "finished" });
  f.ledger.recordEvent("dispatch_end", { orderId: "finished", at: 105, data: { ok: true } });
  f.at(110);
  expect(f.recover()).toBe(1);
  f.at(500);
  await f.queue.pump();
  expect(f.runs).toHaveLength(0);
  expect(f.ledger.todoById(t.id)).toMatchObject({ status: "failed", failure: "verify_unavailable" });
  expect(listOpen(f.ledger, { now: 500 })).toHaveLength(1);
});

test("recovery honors active rate-limit waits and can hold instead of reclaiming", () => {
  const f = fixture();
  const t = f.add();
  f.ledger.updateTodo(t.id, { status: "running", startedAt: 100, orderId: "limited" });
  f.ledger.recordEvent("api_retry", { orderId: "limited", at: 110, data: { kind: "rate_limit", delayMs: 500 } });
  f.at(120);
  expect(f.recover()).toBe(1);
  expect(f.ledger.todoById(t.id)).toMatchObject({ status: "retry", retryAt: 610, attempts: 1, failure: "api:rate_limit" });
  const held = f.add();
  f.ledger.updateTodo(held.id, { status: "running", startedAt: 100, orderId: "lost" });
  expect(f.queue.recover({ now: 200, autoReclaim: false, lastCommit: () => undefined })).toBe(1);
  expect(f.ledger.todoById(held.id)).toMatchObject({ status: "failed", failure: "reclaim_held" });
  expect(f.recover()).toBe(0);
  expect(listOpen(f.ledger, { now: 250 })).toHaveLength(1);
});

test("identical helper results stop the tree at three, changing results and long polls remain healthy", async () => {
  const f = fixture();
  await f.submit();
  const r = f.runs[0]!;
  let calls = 0;
  const result = (name: string, text: string) => {
    if (r.interrupted) return;
    const id = String(++calls);
    r.handlers.onToolUse?.(id, name, { prompt: "sensitive input" });
    r.handlers.onToolResult?.(id, false, text);
  };
  for (const out of ["one", "two", "three", "four"]) result("Agent", out);
  for (let i = 0; i < 4; i++) result("TaskOutput", "still running");
  expect(r.interrupted).toBe(0);
  for (let i = 0; i < 4; i++) result("Agent", "sensitive result");
  expect(calls).toBe(11);
  expect(r.interrupted).toBe(1);
  expect(r.handlers.contextSteer?.("Agent", {})).toContain("no progress");
  for (let i = 0; i < 50 && f.ledger.todoById(1)?.status === "running"; i++) await Bun.sleep(5);
  expect(f.ledger.todoById(1)).toMatchObject({ status: "failed", failure: "no_progress" });
  expect(listOpen(f.ledger, { now: 500 })).toHaveLength(1);
  expect(f.ledger.listEvents({ kind: "todo_no_progress" })).toHaveLength(1);
});

test("automatic retries keep the helper fingerprint, an explicit operator retry clears it", async () => {
  const f = fixture();
  await f.submit();
  const result = (id: string) => {
    const { handlers } = f.runs.at(-1)!;
    handlers.onToolUse?.(id, "Task", { prompt: "sensitive" });
    handlers.onToolResult?.(id, false, "sensitive");
  };
  result("a");
  result("b");
  const state = f.ledger.getMeta("todo-helper:v1:1")?.value;
  expect(state).toMatchObject({ count: 2 });
  expect(JSON.stringify(state)).not.toContain("sensitive");
  const orderId = f.ledger.todoById(1)!.orderId!;
  await f.queue._finishForTest({ orderId, ok: false, summary: "lost", failure: "stall" });
  for (const s of f.queue.launcher()!.deps.registry.list()) f.queue.launcher()!.deps.registry.remove(s.id);
  f.at(200);
  await f.queue.pump();
  expect(f.runs).toHaveLength(2);
  result("c");
  expect(f.runs[1]!.interrupted).toBe(1);
  for (let i = 0; i < 50 && f.ledger.todoById(1)?.status === "running"; i++) await Bun.sleep(5);
  expect(f.ledger.todoById(1)?.status).toBe("failed");
  f.queue.retry(1, { by: "operator" });
  expect(f.ledger.getMeta("todo-helper:v1:1")).toBeUndefined();
});

test("due retries move once per lane in due order and stay retryable if repositioning fails", async () => {
  const f = fixture();
  f.queue.setLauncher(() => undefined); // Inspect both lanes before either can dispatch.
  const waiting = f.add();
  const retries = [90, 75, 75, 101].map(retryAt => {
    const t = f.add();
    f.ledger.updateTodo(t.id, { status: "retry", retryAt });
    return t.id;
  });
  const side = f.ledger.addTodo({ project: "test-project", folder: f.folder, brief: "side",
    workClass: "interactive", createdBy: "operator", lane: "side", laneKind: "read-only" }, f.now());
  f.ledger.updateTodo(side.id, { status: "retry", retryAt: 80 });
  const move = f.ledger.moveTodo;
  f.ledger.moveTodo = () => { throw new Error("simulated failure"); };
  await expect(f.queue.pump()).rejects.toThrow("simulated failure");
  expect(f.ledger.dueTodoRetries(100).length).toBe(4);
  expect(f.ledger.listEvents({ kind: "queue_timing" })).toHaveLength(0);
  let moves = 0;
  f.ledger.moveTodo = (id, position) => { moves++; move(id, position); };
  await f.queue.pump();
  await f.queue.pump();
  expect(moves).toBe(2);
  const queued = (lane: "main" | "side") => f.ledger.listTodos({ folder: f.folder, statuses: ["queued"], lane }).map(t => t.id);
  expect(queued("main")).toEqual([retries[1], retries[2], retries[0], waiting.id]);
  expect(queued("side")).toEqual([side.id]);
  expect(() => move([waiting.id, side.id], 1)).toThrow("one lane");
  expect(() => move([waiting.id, waiting.id], 1)).toThrow("distinct");
  expect(f.ledger.todoById(retries[3]!)?.status).toBe("retry");
  expect(f.ledger.listEvents({ kind: "queue_timing" })).toHaveLength(4);
  expect(f.runs).toHaveLength(0);
});

test("clearing a stale run or orphaned question stops the queue clock", () => {
  const f = fixture();
  const a = f.add(), b = f.add();
  f.ledger.updateTodo(a.id, { status: "running" });
  f.ledger.updateTodo(b.id, { status: "waiting", waitingOn: "missing" });
  f.at(135);
  f.queue.releaseOrphans();
  f.queue.cancel(a.id);
  for (const id of [a.id, b.id]) {
    expect(f.ledger.todoById(id)?.status).toBe("cancelled");
    expect(readQueueTimeline(f.ledger, id, 1000)).toMatchObject({ phase: "closed", elapsedMs: 35 });
  }
});

test("an answer requeues parked siblings exactly once after a failed move", () => {
  const f = fixture();
  f.queue.setLauncher(() => undefined);
  const backlog = f.add();
  const parked = [f.add(), f.add()];
  for (const t of parked) f.ledger.updateTodo(t.id, { status: "waiting", waitingOn: "question" });
  const move = f.ledger.moveTodo;
  f.ledger.moveTodo = () => { throw new Error("failed move"); };
  const answer = () => f.queue.decisionAnswered("question", "which?", "answer-marker");
  expect(answer).toThrow("failed move");
  expect(f.ledger.todosWaitingOn("question")).toHaveLength(2);
  f.ledger.moveTodo = move;
  expect(answer()?.id).toBe(parked[0]!.id);
  expect(f.ledger.listTodos({ statuses: ["queued"] }).map(t => t.id)).toEqual([...parked.map(t => t.id), backlog.id]);
  for (const t of parked) expect(f.ledger.todoById(t.id)?.brief.match(/answer-marker/g)).toHaveLength(1);
});

test("an orphaned best-of-N attempt closes its timing without starting a worker", async () => {
  const f = fixture();
  const t = f.add();
  f.ledger.updateTodo(t.id, { bestOf: 999 });
  f.at(130);
  await f.queue.pump();
  expect(f.runs).toHaveLength(0);
  expect(f.ledger.todoById(t.id)?.status).toBe("cancelled");
  expect(readQueueTimeline(f.ledger, t.id, 1000)).toMatchObject({ phase: "closed", elapsedMs: 30, starts: 0 });
});

// --- a requested stop (ADR-0167) ---------------------------------------------------------------

const stopEvent = (f: ReturnType<typeof fixture>, orderId: string, by: "operator" | "engine") =>
  f.ledger.recordEvent("run_stop_requested", { orderId, folder: f.folder, at: 150, data: { by, code: by === "operator" ? "operator_stop" : "engine_reload", todo: 1 } });

test("recovery: a todo cut after the operator's stop ends stopped_by_operator, not restart", async () => {
  const f = fixture();
  const t = f.ledger.addTodo({ project: "eticket-v3", folder: f.folder, brief: "work", workClass: "interactive", createdBy: "operator" }, 100);
  f.ledger.updateTodo(t.id, { status: "running", orderId: "o-1", startedAt: 100 });
  stopEvent(f, "o-1", "operator");
  f.queue.recover({ now: 200 });
  expect(f.ledger.todoById(t.id)).toMatchObject({ status: "failed", failure: "stopped_by_operator" });
  expect(f.ledger.todoById(t.id)!.retryAt).toBeUndefined();
});

test("recovery: a stop of an earlier order, or an engine stop, gets the usual restart retry", async () => {
  for (const [orderId, by] of [["o-old", "operator"], ["o-1", "engine"]] as const) {
    const f = fixture();
    const t = f.ledger.addTodo({ project: "eticket-v3", folder: f.folder, brief: "work", workClass: "interactive", createdBy: "operator" }, 100);
    f.ledger.updateTodo(t.id, { status: "running", orderId: "o-1", startedAt: 100 });
    stopEvent(f, orderId, by);
    f.queue.recover({ now: 200 });
    expect(f.ledger.todoById(t.id)).toMatchObject({ status: "retry", failure: "restart" });
  }
});
