// Plan v2 R.3 (2026-11-19): in one week four different stall causes held queues for hours, each found by the
// operator. Liveness is now a test: every reason a queued todo can wait is listed with what ends it, and every
// wait that is not the queue working as designed raises exactly one alert after the limit, which closes when
// the todo starts. A queued head todo with no recorded reason alerts too.
import { expect, test } from "bun:test";
import { addLegacySibling } from "./helpers/legacy-session";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createCommitFinish, DEFAULT_COMMIT_FINISH_CFG } from "../src/engine/commit-finish";
import { createTodoQueue } from "../src/engine/todo-queue";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { noteTodoWait, WAIT_REASONS, waitAlertExempt } from "../src/engine/todo-wait";
import { applyAttentionAction, attentionActions } from "../src/engine/attention-actions";
import { attentionStamp, createCardActions } from "../src/engine/card-actions";
import { createEscalationDesk } from "../src/engine/escalation";
import { projectDeps, projectSummaries, summaryLine } from "../src/engine/project-view";
import { sessionsReport } from "../src/engine/session-status";
import { holderDeps, type HolderRef } from "../src/engine/queue-holder";
import { DEFAULT_TOOL_CONTROL_CFG } from "../src/engine/tool-control";
import type { RunStop } from "../src/engine/run-stop";

const src = (p: string) => readFileSync(new URL(`../src/engine/${p}`, import.meta.url), "utf8");
const all = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m[1]!);

/** Every wait reason the source can produce. */
function reasonsInSource(): string[] {
  const slots = src("main-slots.ts");
  const union = /export type MainPlacementReason =([\s\S]*?);/.exec(slots)?.[1] ?? "";
  const queue = src("todo-queue.ts");
  const hold = /function holdReason[\s\S]*?\n}/.exec(queue)?.[0] ?? "";
  return [...new Set([
    ...all(union, /"([^"]+)"/g),
    ...all(src("queue-main-workspace.ts"), /wait:'([a-z_]+)'/g),
    ...all(src("dispatch.ts"), /onRefused\?\.\("([^"]+)"\)/g),
    ...all(queue, /waits: "([^"]+)"/g),
    ...all(queue, /reason: "([a-z_]+)"/g),
    ...all(hold, /return "([^"]+)"/g),
  ])].sort();
}

test("every wait reason in the source says what ends it (a new reason without a guide fails here)", () => {
  const found = reasonsInSource();
  expect(found.length).toBeGreaterThan(40); // the scan itself still works
  expect(found.filter((r) => !WAIT_REASONS[r])).toEqual([]);
});

function rig(limitMs: number) {
  const ledger = openLedger(":memory:");
  const clock = { t: 1_000_000 };
  const registry = createRegistry();
  const queue = createTodoQueue({ ledger, registry, now: () => clock.t, waitAlertMs: () => limitMs, onFailure: () => "continue" });
  return { ledger, queue, clock, registry };
}
const openAlerts = (ledger: ReturnType<typeof openLedger>, id: number) =>
  ledger.attentionRows("p", "verify").filter((r) => r.kind === "todo_wait" && r.key === `todo:${id}` && r.resolvedAt === undefined);

test("every non-expected wait raises one alert after the limit, with what ends it and what you can do", async () => {
  for (const reason of Object.keys(WAIT_REASONS)) {
    const { ledger, queue, clock } = rig(60_000);
    const t = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "x", workClass: "interactive", createdBy: "operator" }, clock.t);
    noteTodoWait(ledger, t.id, reason, `Waiting: ${reason}.`, clock.t);
    await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(0); // not before the limit
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    const rows = openAlerts(ledger, t.id);
    if (waitAlertExempt(reason)) { expect(rows).toHaveLength(0); continue; }
    expect(rows).toHaveLength(1); // once, not once per pass
    expect(rows[0]!.detail).toContain(WAIT_REASONS[reason]!.you);
  }
}, 60_000); // one ledger per reason

test("a queued todo with no recorded reason still alerts after the limit (the silent wait)", async () => {
  const { ledger, queue, clock } = rig(60_000);
  const t = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "x", workClass: "interactive", createdBy: "operator" }, clock.t);
  clock.t += 61_000;
  await queue.pump();
  const rows = openAlerts(ledger, t.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.facts).toMatchObject({ reason: "no_reason" });
});

// Plan v2 R.4: the card names what holds the folder and acts on the todo.
test("a stuck todo's card names a leftover holder, and its taps retry or cancel the todo", async () => {
  const { ledger, queue, clock } = rig(60_000);
  const ghost = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "cut short", workClass: "interactive", createdBy: "operator" }, clock.t);
  ledger.recordOrder({ id: "ghost-order", folder: "/nonexistent/p", task: "cut short", source: "neo", chatId: 1, createdAt: clock.t });
  ledger.updateTodo(ghost.id, { orderId: "ghost-order" });
  ledger.requireTodoFinalization({ todoId: ghost.id, orderId: "ghost-order" }, clock.t);
  const t = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, "exclusive_run", "Waiting: exclusive run.", clock.t);
  clock.t += 61_000;
  await queue.pump();
  const row = openAlerts(ledger, t.id)[0]!;
  expect(row.detail).toContain(`held by #${ghost.id}`);
  expect(row.detail).toContain("a leftover, waiting will not clear it");
  expect(attentionActions(row)).toEqual(["todo_retry", "todo_stop_holder", "todo_cancel", "snooze"]);
  const deps = { ledger, todo: queue, snoozeMs: 3_600_000 };
  const r = await applyAttentionAction(deps, row.id, "todo_cancel", clock.t, "operator");
  expect(r.ok).toBe(true);
  expect(ledger.todoById(t.id)?.status).toBe("cancelled");
  expect(ledger.attentionById(row.id)?.resolvedAt).toBeDefined(); // the card closes with the todo
});

// A wait behind a healthy running todo in the same folder is the strict FIFO lane working, not a stall.
const HOLDER_REASONS = ["exclusive_run", "exclusive_drain", "canonical_session", "canonical_pool_active", "project_capacity"];
function waitBehindRunning(reason: string, runOrder: "unset" | "dead") {
  const { ledger, queue, clock } = rig(60_000);
  const run = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "running", workClass: "interactive", createdBy: "operator" }, clock.t);
  if (runOrder === "dead") {
    ledger.recordOrder({ id: "dead-order", folder: "/nonexistent/p", task: "running", source: "neo", chatId: 1, createdAt: clock.t });
    ledger.updateTodo(run.id, { orderId: "dead-order" });
  }
  ledger.updateTodo(run.id, { status: "running", startedAt: clock.t });
  const t = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, reason, `Waiting: ${reason}.`, clock.t);
  return { ledger, queue, clock, t };
}

test("a wait behind a live running todo never alerts, for each holder-type reason", async () => {
  for (const reason of HOLDER_REASONS) {
    const { ledger, queue, clock, t } = waitBehindRunning(reason, "unset");
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(0);
  }
});

test("a holder-type wait whose running todo has no live session is a leftover and alerts once", async () => {
  for (const reason of HOLDER_REASONS) {
    const { ledger, queue, clock, t } = waitBehindRunning(reason, "dead");
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(1);
  }
});

test("a non-holder wait still alerts while a todo runs in the folder", async () => {
  const { ledger, queue, clock, t } = waitBehindRunning("host_capacity", "unset");
  clock.t += 61_000;
  await queue.pump(); await queue.pump();
  expect(openAlerts(ledger, t.id)).toHaveLength(1);
});

// ADR-0128: the folder's session was created by an earlier order (A); a later todo (order B) reuses it. The
// registry has no entry for B, so the old lookup by B's order missed and a live run looked dead.
test("a wait behind a live run whose session belongs to an earlier order never alerts (exclusive_run and a commit wait)", async () => {
  for (const reason of ["exclusive_run", "finishing a commit"]) {
    const { ledger, queue, clock, registry } = rig(60_000);
    const folder = "/nonexistent/p";
    const s = registry.add({ id: "order-a", source: "neo", folder, task: "first", chatId: 1, createdAt: clock.t }, clock.t);
    registry.setStatus(s.id, "running");
    const run = ledger.addTodo({ project: "p", folder, brief: "running", workClass: "interactive", createdBy: "operator" }, clock.t);
    ledger.recordOrder({ id: "order-b", folder, task: "running", source: "neo", chatId: 1, createdAt: clock.t });
    ledger.updateTodo(run.id, { orderId: "order-b", status: "running", startedAt: clock.t });
    const t = ledger.addTodo({ project: "p", folder, brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
    noteTodoWait(ledger, t.id, reason, `Waiting: ${reason}.`, clock.t);
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(0);
  }
});

test("a commit wait with no live holder still alerts once", async () => {
  const { ledger, queue, clock, t } = waitBehindRunning("finishing a commit", "dead");
  clock.t += 61_000;
  await queue.pump(); await queue.pump();
  expect(openAlerts(ledger, t.id)).toHaveLength(1);
});

// ADR-0128 defect 2: a commit finish holds every folder of its repo, so a todo in ANOTHER folder of the repo
// waiting on it is not stuck while the commit finish is in flight.
test("a commit wait in another folder of the repo stays quiet while the commit finish is in flight", async () => {
  const sh = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" });
  const repo = mkdtempSync(join(tmpdir(), "neo-ql-"));
  sh(repo, "init", "-q", "-b", "main"); sh(repo, "config", "user.email", "t@t"); sh(repo, "config", "user.name", "t");
  mkdirSync(join(repo, "a")); mkdirSync(join(repo, "b"));
  writeFileSync(join(repo, "a", "x.ts"), "x\n"); sh(repo, "add", "."); sh(repo, "commit", "-qm", "init");
  const { ledger, queue, clock } = rig(60_000);
  const t = ledger.addTodo({ project: "p", folder: join(repo, "b"), brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, "finishing a commit", "Waiting: finishing a commit.", clock.t);
  const cf = createCommitFinish(join(repo, "a"), DEFAULT_COMMIT_FINISH_CFG);
  writeFileSync(join(repo, "a", "y.ts"), "y\n");
  cf.atSettle();
  try {
    clock.t += 61_000;
    await queue.pump(); await queue.pump();
    expect(openAlerts(ledger, t.id)).toHaveLength(0);
  } finally { cf.end(); }
});

// ADR-0128 defect 3: the card line and the alert share one liveness decision.
test("a holder order running in the registry without a running todo: the card never says running now and the alert fires", async () => {
  const { ledger, queue, clock, registry } = rig(60_000);
  const folder = "/nonexistent/p";
  const ghost = ledger.addTodo({ project: "p", folder, brief: "cut short", workClass: "interactive", createdBy: "operator" }, clock.t);
  ledger.recordOrder({ id: "ghost-order", folder, task: "cut short", source: "neo", chatId: 1, createdAt: clock.t });
  ledger.updateTodo(ghost.id, { orderId: "ghost-order" });
  ledger.requireTodoFinalization({ todoId: ghost.id, orderId: "ghost-order" }, clock.t);
  registry.setStatus(registry.add({ id: "ghost-order", source: "neo", folder, task: "cut short", chatId: 1, createdAt: clock.t }, clock.t).id, "running");
  const t = ledger.addTodo({ project: "p", folder, brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, "exclusive_run", "Waiting: exclusive run.", clock.t);
  clock.t += 61_000;
  await queue.pump(); await queue.pump();
  const rows = openAlerts(ledger, t.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.detail).not.toContain("running now");
});

// ADR-0128 defect 4: findByFolder returns only the newest open session; an older running one must still count.
test("an older running session hidden by a newer idle session in the same folder keeps the wait quiet", async () => {
  const { ledger, queue, clock, registry } = rig(60_000);
  const folder = "/nonexistent/p";
  registry.setStatus(registry.add({ id: "old", source: "neo", folder, task: "old", chatId: 1, createdAt: clock.t }, clock.t).id, "running");
  const idle = addLegacySibling(registry, { id: "new", source: "neo", folder, task: "new", chatId: 1, createdAt: clock.t + 10 });
  registry.setStatus(idle.id, "idle");
  expect(registry.findByFolder(folder)?.id).toBe("new"); // the newer idle one hides the running one
  const run = ledger.addTodo({ project: "p", folder, brief: "running", workClass: "interactive", createdBy: "operator" }, clock.t);
  ledger.recordOrder({ id: "order-c", folder, task: "running", source: "neo", chatId: 1, createdAt: clock.t });
  ledger.updateTodo(run.id, { orderId: "order-c", status: "running", startedAt: clock.t });
  const t = ledger.addTodo({ project: "p", folder, brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  noteTodoWait(ledger, t.id, "exclusive_run", "Waiting: exclusive run.", clock.t);
  clock.t += 61_000;
  await queue.pump(); await queue.pump();
  expect(openAlerts(ledger, t.id)).toHaveLength(0);
});

// ADR-0167 (AC6, AC7): the alert follows the holder's state, and its card can stop what holds the queue.
const MIN = 60_000;
type Shape = { command?: string; background?: string[]; turning?: boolean; blocked?: boolean; usingCpu?: boolean; output?: boolean; unconfirmed?: boolean };
function held(shape: Shape, reason = "busy") {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const clock = { t: 1_000_000_000 };
  const start = clock.t;
  const stops: string[] = [];
  const interrupts: RunStop[] = [];
  const state = { command: shape.command, background: [...(shape.background ?? [])], turning: shape.turning ?? true };
  const queue = createTodoQueue({
    ledger, registry, now: () => clock.t, waitAlertMs: () => 10 * MIN, onFailure: () => "continue",
    holder: { longTurnAlertMs: 20 * MIN, queueHungHolderMs: 60 * MIN, cpuIdleSince: () => (shape.usingCpu ? clock.t : start) },
    toolControl: { cfg: DEFAULT_TOOL_CONTROL_CFG, sleep: async () => {}, signal: () => true, alive: () => false,
      // `unconfirmed`: each call has one live process to kill, and the SDK never answers for it.
      proc: {
        list: () => (shape.unconfirmed ? [31, 32] : []), cmdline: () => undefined, cwd: () => undefined, ppid: () => 5,
        environ: (p) => (p === 31 ? "NEO_TOOL_USE_ID=toolu_A" : p === 32 ? "NEO_TOOL_USE_ID=toolu_B" : undefined),
      },
    },
  });
  const run = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "running", workClass: "interactive", createdBy: "operator" }, clock.t);
  ledger.updateTodo(run.id, { orderId: "o1", status: "running", startedAt: clock.t });
  const session = registry.add({ id: "o1", source: "neo", folder: "/nonexistent/p", task: "running", chatId: 1, createdAt: clock.t }, clock.t);
  registry.setStatus(session.id, "running", clock.t);
  registry.noteRun(session.id, { orderId: "o1", todoId: run.id });
  registry.noteProgress(session.id, clock.t);
  if (shape.blocked) session.blockedOn = { kind: "approval" } as never;
  registry.attachControl(session.id, {
    followUp: () => {}, queued: () => 0, active: () => state.turning, closed: () => false,
    interrupt: async (stop?: RunStop) => void (stop && interrupts.push(stop)),
    tools: {
      provider: "claude",
      running: () => (state.command ? [{ toolUseId: state.command, tool: "Bash", summary: "make build", since: start }] : []),
      liveBackground: () => state.background.map((id) => ({ toolUseId: id, taskId: `task-${id}`, since: start })),
      stop: async (id: string) => (stops.push(id), shape.unconfirmed ? { ok: false, reason: "timeout" } : { ok: true }),
      background: async () => ({ ok: false }),
    },
  } as never);
  const t = ledger.addTodo({ project: "p", folder: "/nonexistent/p", brief: "next", workClass: "interactive", createdBy: "operator" }, clock.t);
  const ref: HolderRef = { kind: "todo", key: "order:o1", todoId: run.id, orderId: "o1", sessionId: session.id, since: clock.t };
  noteTodoWait(ledger, t.id, reason, `Waiting: ${reason}.`, clock.t, [ref]);
  const at = async (minutes: number) => {
    clock.t = start + minutes * MIN + 1_000;
    if (shape.output) registry.noteProgress(session.id, clock.t);
    await queue.pump();
    return openAlerts(ledger, t.id);
  };
  const tap = async (minutes = 10) => {
    const row = (await at(minutes))[0]!;
    return { row, run_: () => applyAttentionAction({ ledger, todo: queue, snoozeMs: MIN }, row.id, "todo_stop_holder", clock.t, "operator (console)") };
  };
  return { ledger, registry, queue, clock, state, stops, interrupts, t, run, session, at, tap };
}

test("#2149: a silent command in front of a queued todo alerts at 10 min, names it and offers Stop", async () => {
  const h = held({ command: "toolu_A" });
  expect(await h.at(9)).toHaveLength(0);
  const rows = await h.at(10);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.detail).toContain(`held by #${h.run.id}: its command has been silent`);
  expect(JSON.stringify(rows[0])).not.toContain("make build");
  expect(attentionActions(rows[0]!)).toContain("todo_stop_holder");
});

test("#2232: a background task that holds the queue alerts at 20 min", async () => {
  const h = held({ background: ["toolu_B"], turning: false }, "background_task");
  expect(await h.at(19)).toHaveLength(0);
  const rows = await h.at(20);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.detail).toContain("a background task is still running");
});

test("a silent command that uses CPU alerts only at longTurnAlertMs; a working or approving holder never", async () => {
  const cpu = held({ command: "toolu_A", usingCpu: true });
  expect(await cpu.at(19)).toHaveLength(0);
  expect(await cpu.at(20)).toHaveLength(1);
  for (const shape of [{ output: true }, { blocked: true, command: "toolu_A" }]) {
    for (const reason of ["busy", "exclusive_run", "host_capacity"]) expect(await held(shape, reason).at(90)).toHaveLength(0);
  }
});

test("the queue says whether a todo waits behind a session; a paused queue does not count", () => {
  const h = held({ command: "toolu_A" });
  expect(h.queue.holdsWaiting(h.session)).toBe(true);
  expect(h.queue.holdsWaiting({ ...h.session, id: "other", currentRun: { orderId: "o2" } })).toBe(false);
  h.ledger.setTodoPaused("/nonexistent/p", "operator", h.clock.t);
  expect(h.queue.holdsWaiting(h.session)).toBe(false);
});

test("Stop what holds it: a silent command is stopped and its todo goes on", async () => {
  const h = held({ command: "toolu_A" });
  const r = await (await h.tap()).run_();
  expect(r).toMatchObject({ ok: true });
  expect(r.text).toContain(`Stopped the command of #${h.run.id}`);
  expect(r.text).not.toContain("make build");
  expect(h.stops).toEqual(["toolu_A"]);
  expect(h.interrupts).toEqual([]);
  expect(h.ledger.todoById(h.run.id)?.status).toBe("running");
  expect(JSON.stringify(h.ledger.listEvents({ kind: "tool_control" }))).not.toContain("make build");
});

test("Stop what holds it: a background task is stopped", async () => {
  const h = held({ background: ["toolu_B"], turning: false }, "background_task");
  const r = await (await h.tap(20)).run_();
  expect(r.text).toContain("background task");
  expect(h.stops).toEqual(["toolu_B"]);
  expect(h.interrupts).toEqual([]);
});

test("Stop what holds it: an idle holder gets an operator stop of the run", async () => {
  const h = held({ turning: false });
  const r = await (await h.tap()).run_();
  expect(r.text).toContain(`Stopping the run of #${h.run.id}`);
  expect(h.interrupts).toHaveLength(1);
  expect(h.interrupts[0]).toMatchObject({ code: "operator_stop", by: { kind: "operator", surface: "web" } });
});

test("Stop what holds it: a command that ended, or a holder that changed, stops nothing", async () => {
  for (const change of [
    (h: ReturnType<typeof held>) => void (h.state.command = "toolu_NEXT"),
    (h: ReturnType<typeof held>) => void h.registry.noteRun(h.session.id, { orderId: "o9", todoId: 999 }),
    (h: ReturnType<typeof held>) => noteTodoWait(h.ledger, h.t.id, "busy", "Waiting: busy.", h.clock.t, [{ kind: "claim", key: "claim:x", since: h.clock.t }]),
  ]) {
    const h = held({ command: "toolu_A" });
    const tap = await h.tap();
    change(h);
    const r = await tap.run_();
    expect(r.text).toContain("Nothing was stopped");
    expect(h.stops).toEqual([]);
    expect(h.interrupts).toEqual([]);
  }
});

test("a card drawn for an earlier holder is stale once the holder changes", async () => {
  const h = held({ command: "toolu_A" });
  const before = attentionStamp((await h.at(10))[0]!, 0, h.clock.t);
  h.state.command = "toolu_NEXT";
  expect(attentionStamp((await h.at(11))[0]!, 0, h.clock.t)).not.toBe(before);
});

test("the queue's holder settings are the ones every surface of the same engine reads", () => {
  const h = held({});
  expect(holderDeps({ ledger: h.ledger, registry: h.registry }).queueHungHolderMs).toBe(60 * MIN);
});

test("a claim that nothing backs any more alerts once it is as old as the alert time", async () => {
  const h = held({});
  noteTodoWait(h.ledger, h.t.id, "busy", "Waiting: busy.", h.clock.t, [{ kind: "claim", key: "claim:x", folder: "/nonexistent/p", since: h.clock.t }]);
  h.ledger.updateTodo(h.run.id, { status: "done" });
  h.registry.setStatus(h.session.id, "idle", h.clock.t);
  const rows = await h.at(10);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.detail).toContain("a launch being prepared in p");
});

test("a full host: a working holder keeps the alert quiet, but never a hung one", async () => {
  const h = held({ command: "toolu_A" }, "host_capacity");
  const other = h.registry.add({ id: "o2", source: "neo", folder: "/nonexistent/q", task: "busy", chatId: 1, createdAt: h.clock.t }, h.clock.t);
  h.registry.setStatus(other.id, "running", h.clock.t);
  h.registry.noteRun(other.id, { orderId: "o2" });
  h.registry.attachControl(other.id, { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, interrupt: async () => {} } as never);
  noteTodoWait(h.ledger, h.t.id, "host_capacity", "Waiting: host_capacity.", h.clock.t, [
    { kind: "todo", key: "order:o1", todoId: h.run.id, orderId: "o1", sessionId: h.session.id, since: h.clock.t },
    { kind: "session", key: "order:o2", orderId: "o2", sessionId: other.id, since: h.clock.t },
  ]);
  const start = h.clock.t;
  h.clock.t = start + 10 * MIN + 1_000;
  h.registry.noteProgress(other.id, h.clock.t);
  await h.queue.pump();
  const rows = openAlerts(h.ledger, h.t.id);
  expect(rows).toHaveLength(1);
  expect(JSON.parse(String(rows[0]!.facts!.stop))).toMatchObject({ key: `t:${h.run.id}`, toolUseId: "toolu_A" });
});

test("the Stop button through the card entry point: a fresh stamp applies, a changed holder is refused", async () => {
  for (const changed of [false, true]) {
    const h = held({ command: "toolu_A" });
    const cards = createCardActions({
      ledger: h.ledger, registry: h.registry, now: () => h.clock.t, answers: { worker: "subscription" },
      desk: createEscalationDesk({ ledger: h.ledger, consoleLive: () => true, announce: () => {} }),
      attention: () => ({ ledger: h.ledger, todo: h.queue, snoozeMs: MIN }),
    });
    const row = (await h.at(10))[0]!;
    const stamp = attentionStamp(row, 0, h.clock.t);
    expect(Buffer.byteLength(`att:999999:todo_stop_holder:${stamp.replace(/t\d+/, "t999999").replace(/\.\d+$/, ".999999")}`)).toBeLessThanOrEqual(64);
    expect(stamp).toMatch(/^ot\d*h?[a-z0-9]{0,8}\.0$|^oh[a-z0-9]{1,8}\.0$/);
    if (changed) {
      h.state.command = "toolu_NEXT";
      await h.at(11);
    }
    const r = await cards.apply({ kind: "attention", id: row.id, action: "todo_stop_holder", stamp }, { surface: "web", operatorId: 7 });
    expect(r).toMatchObject(changed ? { outcome: "changed" } : { outcome: "applied" });
    expect(h.stops).toEqual(changed ? [] : ["toolu_A"]);
  }
});

test("the sessions report names the same holder as the todo list, without the command", async () => {
  const h = held({ command: "toolu_A", usingCpu: true });
  await h.at(10);
  const listed = h.queue.list("p").split("\n").find((l) => l.includes("held by"))!;
  const holder = listed.slice(listed.indexOf("held by"), listed.indexOf("It ends when"));
  expect(holder).toContain(`held by #${h.run.id}: its command is silent`);
  const d = projectDeps({ ledger: h.ledger, registry: h.registry, cfg: {}, neoFolder: "/nonexistent/neo" });
  const lines = projectSummaries(d, h.clock.t, 10).rows.map(summaryLine);
  const report = sessionsReport(h.registry, h.clock.t, undefined, { lines, total: lines.length });
  expect(report).toContain(holder);
  expect(report).not.toContain("make build");
});

test("Stop what holds it: killed but not confirmed by the SDK is said as such, for a command and a background task", async () => {
  const cases: Array<[Shape, string, number]> = [
    [{ command: "toolu_A", unconfirmed: true }, "busy", 10],
    [{ background: ["toolu_B"], turning: false, unconfirmed: true }, "background_task", 20],
  ];
  for (const [shape, reason, minutes] of cases) {
    const h = held(shape, reason);
    const r = await (await h.tap(minutes)).run_();
    expect(r).toMatchObject({ ok: true });
    expect(r.text).toContain("processes were killed");
    expect(r.text).toContain("not confirmed");
    expect(r.text).toContain("may still be waiting");
    expect(r.text).not.toContain("goes on");
    expect(r.text).not.toContain("make build");
  }
});
