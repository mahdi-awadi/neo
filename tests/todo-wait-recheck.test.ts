// Bug (2026-11-12): a queued todo that waited on a worker transition (a dirty tree blocks the
// 1M -> 200k handoff) was never started once the tree was clean, and nobody was told why it waited.
// Since 2026-11-18 a dirty but readable tree no longer holds the handoff (ADR-0021 amendment), so these tests
// block the transition with an unreadable git folder instead; the wait machinery they check is the same.
import { expect, spyOn, test } from "bun:test";
import * as baselineReader from "../src/engine/commit-finish";
import { waitForObservation } from "./helpers/observe";
import { mkdtempSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config";
import { runHandoff, recordSessionContextLaunch, HANDOFF_SECTIONS } from "../src/engine/context-policy";
import { profileDeps } from "../src/engine/worker-profile";
import { createTodoQueue } from "../src/engine/todo-queue";
import { readTodoWait } from "../src/engine/todo-wait";
import { sessionsReport } from "../src/engine/session-status";
import { projectSummaries, summaryLine, projectDeps } from "../src/engine/project-view";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { SessionControl } from "../src/types";
import { SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { createQueueMainWorkspace } from "../src/engine/queue-main-workspace";
import { readParallelCfg } from "../src/engine/parallel-cfg";
import type { RunDeps, RunHandlers, RunResult, SessionRun } from "../src/engine/session-runner";
import { handleMessage } from "../src/engine/pipeline";

const note = HANDOFF_SECTIONS.map((section) => `## ${section}\nowned progress and next step`).join("\n\n");
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

function setup(withAdmission = false, onHandoffStart?: () => void, scheduleParked?: (delayMs: number, wake: () => void) => void) {
  const root = mkdtempSync(join(tmpdir(), "neo-wait-recheck-"));
  const folder = join(root, "project"); mkdirSync(folder);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q"); writeFileSync(join(folder, "base.txt"), "clean"); git("add", "."); git("commit", "-qm", "fixture");
  const cfg = loadConfig(root);
  const ledger = openLedger(":memory:"); const registry = createRegistry();
  const replies: string[] = [];
  const deps: DispatchDeps = { models: cfg.models, workers: cfg.workers, providers: cfg.providers, workerContext: cfg.workerContext, workerEnv: cfg.workerEnv, workerShell: cfg.workerShell, contextPolicy: cfg.contextPolicy, sizes: cfg.sizes, governor: cfg.governor, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: .2 }), trust: openTrustStore(":memory:"), workRoot: root, reply: (_c: number, text: string) => { replies.push(text); }, askApproval: async () => "deny" };
  // The todo is a repeat of a known 1M Claude task, so it needs a handoff before running at 200k.
  const prior = { id: "old-big", source: "neo" as const, folder, task: "earlier big order", chatId: SUB_CHAT, createdAt: 1 };
  const s = registry.add(prior, 1); registry.setStatus(s.id, "idle"); registry.setSdkSessionId(s.id, "big-original", "subscription");
  ledger.recordOrder(prior); ledger.recordSession(prior.id, "big-original", "subscription");
  recordSessionContextLaunch(ledger, { sdkSessionId: "big-original", claudeBilling: "subscription", ...profileDeps(cfg, "dispatch", { orderSize: "big" }) });
  const todo = ledger.addTodo({ project: "project", folder, brief: "next request", workClass: "interactive", createdBy: "operator", size: "standard" }, 2);
  ledger.setOrderStart(prior.id, { todoId: todo.id });
  const state = { started: 0, handoffs: 0, now: 10_000 };
  const admission = withAdmission ? createQueueMainWorkspace({ ledger, registry, cfg: readParallelCfg(undefined, () => {}), now: () => state.now, facts: (t: import("../src/engine/ledger").TodoRow) => ({ project: t.project, projectFolder: t.folder, configuredSlots: 1, hostCap: 4, provider: "subscription" as const, gitAvailable: false, sealedProfileAvailable: false, localExecutorAvailable: false, checkImageLocal: false, dockerAvailable: false, frozenChecksAvailable: false }) } as never) : undefined;
  const makeQueue = () => { const q = createTodoQueue({ ledger, registry, now: () => state.now, scheduleParked, ...(admission ? { mainWorkspace: admission } : {}), waitAlertMs: () => 10 * 60_000, onFailure: () => "continue", dispatchOpts: {
    root,
    signals: (_folder, id) => ({ occupancy: id === "big-original" ? .25 : 0, contextTokens: id === "big-original" ? 250000 : 0, turns: 1, ageMs: 0, idleMs: 0 }),
    start: (_order, _handlers, _selected: RunDeps = {}) => {
      state.started++;
      return { followUp() {}, queued: () => 0, active: () => true, closed: () => false, close() {}, interrupt: async () => {}, done: new Promise(() => {}) } as SessionRun;
    },
    handoff: async (session, policy, handoffDeps) => {
      state.handoffs++;
      onHandoffStart?.();
      await runHandoff(session, policy, { ...handoffDeps, run: async () => ({ ok: true, sessionId: "big-original", summary: note, costUsd: 0 }) });
    },
  } });
  q.setLauncher(() => ({ deps, replyChat: 1 })); return q; };
  const queue = makeQueue();
  const block = () => renameSync(join(folder, ".git"), join(folder, ".git-paused"));
  const unblock = () => renameSync(join(folder, ".git-paused"), join(folder, ".git"));
  return { root, folder, ledger, registry, deps, queue, makeQueue, todo, state, replies, admission, block, unblock };
}

test("a resumed order takes exactly one host slot and preserves the cap for another project", async () => {
  const { queue, ledger, registry, todo, state, admission, root } = setup(true);
  await queue.pump();
  await waitForObservation("resumed worker", () => state.started === 1);
  const orderId = ledger.todoById(todo.id)!.orderId!;
  expect(orderId).not.toBe("old-big");
  expect(registry.get("old-big")?.status).toBe("running");
  expect(ledger.mainAdmissionOwners().map(o => o.key)).toEqual([`order:${orderId}`]);
  expect(admission!.hostRuns()).toBe(1);
  const next = admission!.claimHost(join(root, "other"), { lane: "side", hostCap: 2, projectCap: 1 });
  if ("wait" in next) throw new Error(next.wait);
  expect(admission!.hostRuns()).toBe(2);
  expect(admission!.claimHost(join(root, "third"), { lane: "side", hostCap: 2, projectCap: 1 })).toEqual({
    wait: "host_capacity", slots: { used: 2, cap: 2 },
    holder: [expect.objectContaining({ orderId }), expect.objectContaining({ kind: "claim" })],
  });
  expect(admission!.releaseHost(next)).toBe(true);
  expect(admission!.hostRuns()).toBe(1);
});

test("a claim that cannot bind its exact session fails before SDK startup and releases its slot", async () => {
  const { queue, ledger, todo, state, admission } = setup(true);
  let rejected = 0;
  admission!.adopt = () => { rejected++; return false; };
  await queue.pump();
  expect(rejected).toBe(1);
  await waitForObservation("failed session binding finalized", () => ledger.todoById(todo.id)?.status !== "running" && admission!.hostRuns() === 0);
  expect(state.started).toBe(0);
  expect(ledger.todoById(todo.id)).toMatchObject({ status: "retry", failure: "launch" });
  expect(admission!.preparing(todo.id)).toBe(false);
});

test("the queue explains a large-session handoff before the worker writes the note, without another pump", async () => {
  for (const withAdmission of [false, true]) {
    let wait: ReturnType<typeof readTodoWait>;
    const { ledger, queue, todo, state } = setup(withAdmission, () => { wait = readTodoWait(ledger, todo.id); });
    await queue.pump();
    expect(wait).toMatchObject({ reason: "handing off", since: state.now });
    expect(ledger.listEvents({ kind: "todo_wait" }).map(e => e.data?.reason)).toEqual(["handing off"]);
    expect(readTodoWait(ledger, todo.id)).toBeUndefined();
    expect(state.handoffs).toBe(1);
    expect(ledger.todoById(todo.id)?.status).toBe("running");
  }
});

for (const withAdmission of [false, true]) {
  test(`a commit hold acquired during Git inventory delays the handoff and releases once (placement=${withAdmission})`, async () => {
    const { folder, ledger, queue, todo, state } = setup(withAdmission);
    const finish = baselineReader.createCommitFinish(folder, baselineReader.DEFAULT_COMMIT_FINISH_CFG);
    const read = spyOn(baselineReader, "readRunBaselineAsync").mockImplementationOnce(async folder => {
      writeFileSync(join(folder, "other.txt"), "a sibling is committing");
      finish.atSettle();
      return baselineReader.readRunBaseline(folder);
    });
    try {
      await queue.pump();
      expect(finish.nudged()).toBe(true);
      expect(state.handoffs).toBe(0);
      expect(state.started).toBe(0);
      expect(ledger.todoById(todo.id)?.status).toBe("queued");
    } finally {
      read.mockRestore();
      finish.end();
    }
    await waitForObservation("automatic release after the sibling committed", () => state.started > 0);
    expect(state.handoffs).toBe(1);
    expect(state.started).toBe(1);
  });

  for (const action of ["cancel", "pause", "reload", "resume", "replace", "clear", "finished"] as const) {
    test(`recheck ${action} during Git inventory before spending a handoff (placement=${withAdmission})`, async () => {
      const { deps, ledger, registry, queue, todo, state } = setup(withAdmission);
      const read = spyOn(baselineReader, "readRunBaselineAsync").mockImplementationOnce(async (folder) => {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (action === "cancel") queue.cancel(todo.id);
        if (action === "pause") queue.pause(todo.project);
        if (action === "reload") deps.lifecycle = { draining: () => true };
        if (action === "resume" || action === "finished") registry.setStatus("old-big", "running");
        if (action === "finished") registry.setStatus("old-big", "idle");
        if (action === "clear") registry.setSdkSessionId("old-big", "");
        if (action === "replace") registry.setSdkSessionId("old-big", "different-session", "subscription");
        return baselineReader.readRunBaseline(folder);
      });
      try {
        await queue.pump();
        expect(read).toHaveBeenCalledTimes(1);
        expect(state.handoffs).toBe(0);
        expect(state.started).toBe(0);
        expect(ledger.todoById(todo.id)?.status).toBe(action === "cancel" ? "cancelled" : "queued");
        expect(ledger.historyFolderOrders(todo.folder, 0, Number.MAX_SAFE_INTEGER, 10)).toEqual(["old-big"]);
        expect(ledger.listEvents({ kind: "dispatch_start" })).toHaveLength(0);
        if (action === "pause") {
          expect(readTodoWait(ledger, todo.id)?.reason).toBe("paused");
          ledger.setTodoPaused(todo.folder, null);
          await queue.pump();
          expect(state.handoffs).toBe(1);
          expect(state.started).toBe(1);
        }
      } finally {
        read.mockRestore();
      }
    });
  }

  for (const action of ["cancel", "pause"] as const) {
    test(`recheck ${action} during handoff before creating a worker order (placement=${withAdmission})`, async () => {
      const { ledger, queue, todo, state } = setup(withAdmission, () => {
        if (action === "cancel") queue.cancel(todo.id);
        else queue.pause(todo.project);
      });
      await queue.pump();
      await tick();
      expect(state.handoffs).toBe(1);
      expect(state.started).toBe(0);
      expect(ledger.todoById(todo.id)?.status).toBe(action === "cancel" ? "cancelled" : "queued");
      expect(ledger.todoById(todo.id)?.orderId).toBeUndefined();
      expect(ledger.historyFolderOrders(todo.folder, 0, Number.MAX_SAFE_INTEGER, 10)).toEqual(["old-big"]);
      expect(ledger.listEvents({ kind: "dispatch_start" })).toHaveLength(0);
      if (action === "pause") {
        expect(readTodoWait(ledger, todo.id)?.reason).toBe("paused");
        expect(ledger.todoPaused(todo.folder)).toBeTruthy();
        ledger.setTodoPaused(todo.folder, null);
        await queue.pump();
        await tick();
        expect(state.started).toBe(1);
        expect(state.handoffs).toBe(1);
      }
    });
  }
}

test("a todo that waited on a blocked transition starts from the pump alone once it clears", async () => {
  const { folder, ledger, queue, todo, state, block, unblock } = setup();
  block();
  await queue.pump(); await tick();
  expect(state.started).toBe(0);
  expect(ledger.todoById(todo.id)?.status).toBe("queued");
  unblock(); // git can be read again
  await queue.pump(); await tick();
  expect(state.started).toBe(1);
  expect(ledger.todoById(todo.id)?.status).toBe("running");
});

test("the same, with the production main-workspace admission", async () => {
  const { folder, ledger, queue, todo, state, block, unblock } = setup(true);
  block();
  await queue.pump(); await tick();
  expect(state.started).toBe(0);
  expect(ledger.todoById(todo.id)?.status).toBe("queued");
  unblock();
  await queue.pump(); await tick();
  expect(state.started).toBe(1);
  expect(ledger.todoById(todo.id)?.status).toBe("running");
});


const ADMITTED = true;

test("submission behind a blocked same-task transition stays queued and the pump releases the head once clear", async () => {
  const { folder, ledger, queue, deps, state, todo, block, unblock } = setup(ADMITTED);
  block();
  await queue.pump();
  const wait = readTodoWait(ledger, todo.id)!;
  expect(wait.text).toContain("git could not be read");
  expect(wait.text).toContain("starts by itself");
  const out = await queue.submit({ project: "project", brief: "second request", workClass: "interactive", engineSize: "standard" }, deps, 1);
  const rows = ledger.listTodos({ folder, statuses: ["queued"] });
  expect(rows.map(row => row.brief)).toEqual(["next request", "second request"]);
  expect(out).toContain(`queued as #${rows[1]!.id}`);
  expect(state.started).toBe(0);
  unblock();
  await queue.pump(); await tick();
  expect(state.started).toBe(1);
  expect(ledger.todoById(todo.id)?.status).toBe("running");
  expect(readTodoWait(ledger, todo.id)).toBeUndefined();
  expect(ledger.todoById(rows[1]!.id)?.status).toBe("queued");
});

test("a waiting todo shows its reason in `todo list` and in the sessions project line", async () => {
  const { folder, ledger, registry, queue, todo, state, block, unblock } = setup(ADMITTED);
  block();
  await queue.pump(); await tick();
  const wait = readTodoWait(ledger, todo.id)!;
  expect(wait.reason).toBe("worker_transition");
  expect(wait.text).toContain("git could not be read");
  expect(queue.list("project")).toContain("git could not be read");
  const d = projectDeps({ ledger, registry, cfg: {}, neoFolder: folder });
  const line = projectSummaries(d, state.now, 10).rows.map(summaryLine).join("\n");
  expect(line).toContain("git could not be read");
  expect(sessionsReport(registry, state.now, undefined, { lines: [line], total: 1 })).toContain("git could not be read");
});

test("a dirty but readable tree no longer holds the todo: the idle session hands off and the todo starts (2026-11-18)", async () => {
  const { folder, ledger, queue, todo, state } = setup(ADMITTED);
  writeFileSync(join(folder, "owned-wip.txt"), "unfinished edits");
  await queue.pump(); await tick();
  expect(state.handoffs).toBe(1);
  expect(state.started).toBe(1);
  expect(ledger.todoById(todo.id)?.status).toBe("running");
  expect(readTodoWait(ledger, todo.id)).toBeUndefined();
});

test("a wait longer than the configured time raises ONE attention item; starting resolves it", async () => {
  const { folder, ledger, queue, todo, state, block, unblock } = setup(ADMITTED);
  block();
  await queue.pump(); await tick();
  const open = () => ledger.attentionRows("project", "verify").filter((r) => r.kind === "todo_wait" && r.resolvedAt === undefined);
  state.now += 9 * 60_000; await queue.pump(); await tick();
  expect(open()).toHaveLength(0);
  state.now += 2 * 60_000; await queue.pump(); await tick();
  expect(open()).toHaveLength(1);
  expect(open()[0]!.detail ?? open()[0]!.title).toContain("git could not be read");
  await queue.pump(); await queue.pump(); await tick();
  expect(open()).toHaveLength(1);
  unblock();
  await queue.pump(); await tick();
  expect(ledger.todoById(todo.id)?.status).toBe("running");
  expect(open()).toHaveLength(0);
});

test("todo retry on a queued waiting todo re-checks it now, never starts it while blocked, and starts it once clear", async () => {
  const { ledger, queue, todo, state, block, unblock } = setup(ADMITTED);
  block();
  await queue.pump();
  // retry returns its receipt before the Git check. Keep the fixture blocked through the actual check.
  const pump = queue.pump.bind(queue);
  let recheck: Promise<void> | undefined;
  queue.pump = () => recheck = pump();
  const first = queue.retry(todo.id, { by: "operator" });
  expect(first).not.toContain("only a failed");
  expect(first).toContain("git could not be read");
  expect(recheck).toBeDefined();
  await recheck;
  expect(state.started).toBe(0);
  expect(ledger.todoById(todo.id)?.status).toBe("queued");
  unblock();
  recheck = undefined;
  const second = queue.retry(todo.id, { by: "operator" });
  expect(second).toContain("re-check");
  expect(recheck).toBeDefined();
  await recheck;
  await waitForObservation("worker started after explicit retry", () => state.started > 0);
  expect(state.started).toBe(1);
});

test("operator messages held by a transition keep their order across a restart and start without a new send", async () => {
  const { folder, ledger, deps, makeQueue, state, block, unblock } = setup();
  block(); // the transition is blocked
  const first = makeQueue();
  await first.submit({ project: "project", brief: "message one", workClass: "interactive", lane: "queue" }, deps, 1);
  await first.submit({ project: "project", brief: "message two", workClass: "interactive", lane: "queue" }, deps, 1);
  await first.pump(); await tick();
  expect(state.started).toBe(0); // nothing was dropped and nothing ran: still saved
  const saved = () => ledger.listTodos({}).filter((t) => t.status === "queued" && t.brief.startsWith("message")).map((t) => t.brief);
  expect(saved()).toEqual(["message one", "message two"]);
  const restarted = makeQueue(); // a daemon restart: the queue is rebuilt from the ledger alone
  unblock(); // the transition can now finish
  await restarted.pump(); await tick();
  expect(state.started).toBe(1);
  const running = ledger.listTodos({}).filter((t) => t.status === "running").map((t) => t.brief);
  expect(running).toEqual(["next request"]); // the older queued request goes first, then each message in order
  expect(saved()).toEqual(["message one", "message two"]);
});

// waselni #1510 (26 Nov): the project's session sat parked at a big plan the operator had not answered. The slot it
// holds read as "exclusive run", whose guide says to commit files; the wait must name the plan instead.
test("a waiting queue follows an approval and its background task without exposing either command", async () => {
  const { ledger, registry, queue, todo, state } = setup(true);
  registry.setStatus("old-big", "running", state.now);
  let active = true, background = false, closes = 0;
  registry.attachControl("old-big", {
    followUp() {}, close() { closes++; }, interrupt: async () => { throw new Error("never interrupt"); },
    queued: () => 0, active: () => active, closed: () => false,
    tools: {
      provider: "claude", running: () => [],
      liveBackground: () => background ? [{ toolUseId: "private-id", taskId: "private-task", log: "private-file" }] : [],
      stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
    },
  });
  const pass = async () => { await queue.pump(); await tick(); };
  await pass();
  const initial = readTodoWait(ledger, todo.id)!;
  expect(initial.reason).toBe("exclusive_run");
  registry.noteBlocked("old-big", { kind: "approval", label: "private-command", since: state.now });
  state.now += 610_000;
  await pass();
  await pass();
  expect(readTodoWait(ledger, todo.id)).toMatchObject({ reason: "tool_approval", since: initial.since });
  expect(queue.list("project")).toContain("Allow or Deny");
  expect(queue.list("project")).not.toMatch(/private-|retry|kill/i);
  expect(ledger.attentionRows("project", "verify").filter(a => a.kind === "todo_wait")).toHaveLength(0);
  registry.noteBlocked("old-big", undefined, state.now);
  active = false;
  background = true;
  state.now += 50_000;
  await pass();
  await pass();
  const w = readTodoWait(ledger, todo.id)!;
  expect(w).toMatchObject({ reason: "background_task", since: initial.since });
  expect(w.text).toContain("background task");
  const notices = ledger.attentionRows("project", "verify").filter(a => a.kind === "todo_wait");
  // A retry card tells the operator to act even though the earlier work is still tracked.
  expect(notices).toHaveLength(0);
  expect([queue.list("project"), JSON.stringify(notices), JSON.stringify(ledger.listEvents({ kind: "todo_wait" }))].join("")).not.toMatch(/private-|tap retry|leftover|\/kill/i);
  expect(ledger.listEvents({ kind: "todo_wait" })).toHaveLength(3);
  expect(closes).toBe(0);
  expect(state.started).toBe(0);
  background = false;
  await pass();
  expect(closes).toBe(1);
  expect(readTodoWait(ledger, todo.id)?.reason).toBe("exclusive_run");
});

test("a live background hold clears a misleading retry card and never hides an abandoned wait", async () => {
  const { ledger, registry, queue, todo, state } = setup(true);
  registry.setStatus("old-big", "running", state.now);
  const open = () => ledger.attentionRows("project", "verify").filter(a => a.kind === "todo_wait" && a.resolvedAt === undefined);
  // An entry without a worker has no evidence of activity.
  await queue.pump();
  state.now += 610_000;
  await queue.pump();
  expect(open()).toHaveLength(1);
  let background = false;
  registry.attachControl("old-big", {
    followUp() {}, queued: () => 0, active: () => !background, interrupt: async () => {},
    tools: {
      provider: "claude", running: () => [],
      liveBackground: () => background ? [{ toolUseId: "t", taskId: "background" }] : [],
      stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
    },
  });
  // The worker is at work again: a silent one alerts by its state (ADR-0167).
  registry.noteProgress("old-big", state.now);
  const scan = spyOn(ledger, "attentionRows");
  try {
    await queue.pump();
    expect(scan).not.toHaveBeenCalled();
  } finally { scan.mockRestore(); }
  expect(open()).toHaveLength(0);
  background = true;
  await queue.pump();
  expect(open()).toHaveLength(0);
  expect(readTodoWait(ledger, todo.id)?.reason).toBe("background_task");
  registry.detachControl("old-big");
  await queue.pump();
  expect(open()).toHaveLength(1);
});

test("a project held at an unanswered big plan says plan_held, not exclusive_run", async () => {
  const { ledger, registry, queue, todo, state } = setup(true);
  registry.setStatus("old-big", "running", state.now);
  let held: string | undefined = "docs/plans/p.md";
  registry.attachControl("old-big", { followUp() {}, interrupt: async () => {}, queued: () => 0, active: () => false, closed: () => false, held: () => held } as never);
  await queue.pump(); await tick();
  expect(state.started).toBe(0);
  const w = readTodoWait(ledger, todo.id);
  expect(w?.reason).toBe("plan_held");
  expect(w?.text).toContain("docs/plans/p.md");
  held = undefined;
});

// waselni #1511/#1513 (26 Nov): an open session that had finished its turn (status running, nothing in flight) held the
// project's one slot for ever. A waiting todo retires it (it stays resumable); a session mid-turn is never touched.
test("a session parked between turns is retired when a todo waits on its slot; one mid-turn is not", async () => {
  for (const active of [false, true]) {
    const { ledger, registry, queue, todo, state } = setup(true);
    // The session has been idle for longer than the grace, but its new turn has just started.
    state.now = 100_000;
    registry.setStatus("old-big", "running", state.now);
    let interrupted = 0;
    registry.attachControl("old-big", { followUp() {}, close() { interrupted++; }, interrupt: async () => { throw new Error("a parked session is closed, not interrupted"); }, queued: () => 0, active: () => active, closed: () => false, held: () => undefined } as never);
    state.now += 29_999;
    await queue.pump();
    expect(interrupted).toBe(0);
    state.now = 200_000; // well past the quiet grace
    await queue.pump(); await tick();
    expect(interrupted).toBe(active ? 0 : 1);
    expect(ledger.listEvents({ kind: "session_retired_for_queue", limit: 5 }).length).toBe(active ? 0 : 1);
    expect(state.started).toBe(0); // the retire only frees the slot; the next pass admits the todo
    expect(ledger.todoById(todo.id)?.status).toBe("queued");
  }
});

test("a direct session wakes its queued task after the grace and actual close without another heartbeat", async () => {
  const timers: { delay: number; wake: () => void }[] = [];
  const { root, folder, deps, ledger, registry, state, queue, todo } =
    setup(true, undefined, (delay, wake) => timers.push({ delay, wake }));
  registry.remove("old-big");
  ledger.recordSession("old-big", "", "subscription");
  let handlers!: RunHandlers, active = true, bg = false, closed = 0;
  const done = Promise.withResolvers<RunResult>();
  const run = await handleMessage(`/open ${folder} original request`, 12, {
    cfg: loadConfig(root), ledger, registry, now: () => state.now, todo: queue,
    trust: deps.trust, meter: deps.meter, reply() {}, askApproval: async () => "deny",
    start: (_, h) => {
      handlers = h;
      return {
        followUp() {}, queued: () => 0, closed: () => closed !== 0, close() { closed++; },
        active: () => active, interrupt: async () => { throw new Error("never interrupt a worker"); }, done: done.promise,
        tools: {
          provider: "claude", running: () => [],
          liveBackground: () => bg ? [{ taskId: "job", toolUseId: "call" }] : [],
          stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
        },
      };
    },
  });
  expect(run).toBeDefined();
  await queue.pump();
  expect(state.started).toBe(0);
  state.now += 60_000;
  active = false;
  bg = true;
  handlers.onHeartbeat!();
  handlers.onSettled!(); // The SDK may reach the background wait ceiling.
  await tick();
  expect(timers).toHaveLength(0);
  expect(closed).toBe(0);
  bg = false;
  state.now += 800_000;
  handlers.onHeartbeat!();
  handlers.onSettled!();
  handlers.onSettled!();
  await tick();
  expect(timers.map(t => t.delay)).toEqual([30_000]);
  // An ordinary pass must share this timer. A new turn wins the race.
  await queue.pump();
  expect(timers).toHaveLength(1);
  expect(ledger.attentionRows("project", "verify").filter(a => a.kind === "todo_wait" && a.resolvedAt === undefined)).toHaveLength(0);
  active = true;
  state.now += 30_000;
  handlers.onTurnActive!();
  timers.shift()!.wake();
  await tick();
  expect(closed).toBe(0);
  active = false;
  handlers.onHeartbeat!();
  handlers.onSettled!();
  await tick();
  expect(timers).toHaveLength(1);
  state.now += 30_000;
  timers.shift()!.wake();
  await tick();
  expect(closed).toBe(1);
  expect(state.started).toBe(0); // close requested, stream has not drained
  expect(ledger.todoById(todo.id)?.status).toBe("queued");
  done.resolve({ ok: true, sessionId: "", summary: "done", costUsd: 0 });
  await waitForObservation("queued worker after direct close", () => state.started === 1);
  await queue.pump();
  expect(state.started).toBe(1);
  expect(ledger.todoById(todo.id)?.status).toBe("running");
  expect(ledger.listEvents({ kind: "session_retired_for_queue" })).toHaveLength(1);
});

test("the grace timer and a heartbeat can only close the same parked control once", async () => {
  for (const timerFirst of [true, false]) {
    let wake!: () => void, closes = 0;
    const { registry, queue, state, ledger } = setup(true, undefined, (_, callback) => { wake = callback; });
    registry.setStatus("old-big", "running", state.now);
    registry.attachControl("old-big", {
      followUp() {}, queued: () => 0, closed: () => false, active: () => false,
      close() { closes++; }, interrupt: async () => { throw new Error("never interrupt"); },
    });
    await queue.pump();
    state.now += 30_000;
    if (timerFirst) { wake(); await tick(); }
    await queue.pump();
    if (!timerFirst) { wake(); await tick(); }
    expect(closes).toBe(1);
    expect(ledger.listEvents({ kind: "session_retired_for_queue" })).toHaveLength(1);
    expect(state.started).toBe(0);
  }
});

test("a delayed queue check honors a pause, cancellation and replacement control", async () => {
  for (const change of ["paused", "cancelled", "replaced", "approval", "background", "async task", "new input", "plan"]) {
    const timers: { delay: number; wake: () => void }[] = [];
    const { registry, state, queue, todo } = setup(true, undefined, (delay, wake) => timers.push({ delay, wake }));
    registry.setStatus("old-big", "running", state.now);
    let closed = 0, bg = false, tasks = 0, queued = 0, plan: string | undefined;
    const control = {
      followUp() {}, queued: () => queued, held: () => plan, closed: () => false, active: () => false, close() { closed++; },
      interrupt: async () => { throw new Error("no interrupt"); }, tools: {
        provider: "claude" as const, running: () => [], liveTasks: () => tasks, liveBackground: () => bg ? [{ taskId: "job", toolUseId: "call" }] : [],
        stop: async () => ({ ok: false as const }), background: async () => ({ ok: false as const }),
      },
    };
    registry.attachControl("old-big", control);
    state.now += 1_000;
    await queue.pump();
    expect(timers.map(t => t.delay)).toEqual([29_000]);
    if (change === "paused") queue.pause("project");
    if (change === "cancelled") queue.cancel(todo.id);
    if (change === "replaced") registry.attachControl("old-big", { ...control });
    if (change === "approval") registry.noteBlocked("old-big", { kind: "approval", since: state.now, label: "wait" });
    if (change === "background") bg = true;
    if (change === "async task") tasks++;
    if (change === "new input") queued++;
    if (change === "plan") plan = "docs/plan.md";
    state.now += 29_000;
    timers[0]!.wake();
    await tick();
    expect(closed, change).toBe(0);
    expect(state.started, change).toBe(0);
  }
});

// eticket-v3 #1821/#1825 (2 Dec): the project's own session was mid-turn when the todo first waited ("exclusive run"),
// then went quiet. The wait reason did not change, so no pass re-checked the slot holder and the todo waited for ever.
// Every pass must retire a settled holder (level-triggered), not only the pass where the reason changes.
test("a session that finishes its turn after the todo began waiting is retired on a later pass with the same reason", async () => {
  const { ledger, registry, queue, todo, state } = setup(true);
  registry.setStatus("old-big", "running", state.now);
  let active = true, closed = 0, bg = 0;
  registry.attachControl("old-big", { followUp() {}, close() { closed++; }, interrupt: async () => { throw new Error("close, not interrupt"); }, queued: () => 0, active: () => active, closed: () => false, held: () => undefined, tools: { liveBackground: () => new Array(bg).fill({ toolUseId: "t", taskId: "k" }) } } as never);
  state.now = 200_000;
  await queue.pump(); await tick();
  expect(readTodoWait(ledger, todo.id)?.reason).toBe("exclusive_run");
  expect(closed).toBe(0); // mid-turn: never touched
  active = false; state.now = 400_000; // the turn ended, quiet past the grace
  bg = 1; // a backgrounded task is still running: not settled
  await queue.pump(); await tick();
  expect(closed).toBe(0);
  bg = 0;
  await queue.pump(); await tick();
  expect(closed).toBe(1);
  expect(ledger.listEvents({ kind: "session_retired_for_queue", limit: 5 }).length).toBe(1);
  expect(readTodoWait(ledger, todo.id)?.reason).toBe("exclusive_run"); // unchanged: the old guard would have skipped the retire
});

test("an unchanged transition keeps one claim and starts on the first successful recheck", async () => {
  const { ledger, queue, todo, state, block, unblock } = setup(true);
  block();
  for (let i = 0; i < 4; i++) {
    await queue.pump();
    state.now += 60_000;
  }
  const claims = () => ledger.listEvents({ kind: "queue_timing" })
    .filter(e => e.data?.todoId === todo.id && e.data?.phase === "claimed");
  expect(state.started).toBe(0);
  expect(claims()).toHaveLength(1);
  const wait = readTodoWait(ledger, todo.id)!;
  expect(wait.reason).toBe("worker_transition");
  expect(wait.since).toBe(10_000);
  unblock();
  await queue.pump(); await tick();
  expect(state.started).toBe(1);
  expect(claims()).toHaveLength(1);
  expect(readTodoWait(ledger, todo.id)).toBeUndefined();
});

test("a parked session with no close is retired with a queue_retire stop (ADR-0167)", async () => {
  const { registry, ledger, queue, todo, state } = setup(true);
  state.now = 100_000;
  registry.setStatus("old-big", "running", state.now);
  let seen: unknown;
  registry.attachControl("old-big", { followUp() {}, interrupt: async (stop: unknown) => void (seen = stop), queued: () => 0, active: () => false, closed: () => false, held: () => undefined } as never);
  await queue.pump();
  state.now = 200_000;
  await queue.pump(); await tick();
  expect(seen).toMatchObject({ by: { kind: "engine" }, code: "queue_retire" });
  // The waiting todo is not the one that was stopped.
  expect(seen).not.toHaveProperty("todoId");
  expect(ledger.listEvents({ kind: "run_stop_requested" })[0]?.data).not.toHaveProperty("todo");
  expect(ledger.listEvents({ kind: "run_stop_requested" })[0]?.orderId).not.toBe(todo.orderId);
});

test("a queue_retire stop records the holder's todo id (ADR-0167)", async () => {
  const { registry, ledger, folder, queue, todo, state } = setup(true);
  state.now = 100_000;
  registry.setStatus("old-big", "running", state.now);
  const done = ledger.addTodo({ project: "project", folder, brief: "earlier", workClass: "interactive", createdBy: "operator" }, 1);
  ledger.updateTodo(done.id, { orderId: "old-big", status: "done" });
  registry.noteRun("old-big", { orderId: "old-big", todoId: done.id });
  let seen: unknown;
  registry.attachControl("old-big", { followUp() {}, interrupt: async (stop: unknown) => void (seen = stop), queued: () => 0, active: () => false, closed: () => false, held: () => undefined } as never);
  await queue.pump();
  state.now = 200_000;
  await queue.pump(); await tick();
  expect(done.id).not.toBe(todo.id);
  expect(seen).toMatchObject({ code: "queue_retire", todoId: done.id });
});

test("a session in an API wait is never retired for the queue (ADR-0167)", async () => {
  const { registry, ledger, queue, state } = setup(true);
  state.now = 100_000;
  registry.setStatus("old-big", "running", state.now);
  let closed = 0;
  registry.attachControl("old-big", { followUp() {}, close: () => void closed++, interrupt: async () => {}, queued: () => 0, active: () => false, closed: () => false, held: () => undefined } as never);
  ledger.recordEvent("api_retry", { orderId: "old-big", at: state.now, data: { delayMs: 500_000, kind: "rate_limit" } });
  await queue.pump();
  state.now = 200_000;
  await queue.pump(); await tick();
  expect(closed).toBe(0);
  expect(ledger.listEvents({ kind: "session_retired_for_queue" })).toEqual([]);
  state.now = 601_000; // just reset: the held brief may not be re-sent yet
  await queue.pump(); await tick();
  expect(closed).toBe(0);
  state.now = 700_000; // the limit has reset
  await queue.pump(); await tick();
  expect(closed).toBe(1);
});

test("ADR-0167: a full host names the slot count and every holder", async () => {
  const { queue, ledger, todo, state, admission, root } = setup(true);
  for (const name of ["alpha", "bravo", "charlie", "delta"]) {
    const claim = admission!.claimHost(join(root, name), { lane: "side", hostCap: 4, projectCap: 1 });
    if ("wait" in claim) throw new Error(claim.wait);
  }
  await queue.pump();
  await waitForObservation("wait recorded", () => readTodoWait(ledger, todo.id)?.holder !== undefined);
  const wait = readTodoWait(ledger, todo.id)!;
  expect(state.started).toBe(0);
  expect(wait.text).toContain("4 of 4 slots in use");
  expect(wait.holder).toHaveLength(4);
  for (const name of ["alpha", "bravo", "charlie", "delta"]) expect(queue.list("project")).toContain(`held by a launch being prepared in ${name}`);
});

test("ADR-0167: a reload over a running task changes the reason, keeps the holder, and a state change writes nothing", async () => {
  const { queue, ledger, registry, deps, folder, todo, state } = setup(true);
  await queue.pump();
  await waitForObservation("first worker", () => state.started === 1);
  const next = ledger.addTodo({ project: "project", folder, brief: "after it", workClass: "interactive", createdBy: "operator", size: "standard" }, 3);
  await queue.pump();
  await waitForObservation("holder recorded", () => readTodoWait(ledger, next.id)?.holder !== undefined);
  const held = readTodoWait(ledger, next.id)!.holder!;
  expect(held[0]).toMatchObject({ todoId: todo.id });
  deps.lifecycle = { draining: () => false, reloadPending: () => true } as unknown as DispatchDeps["lifecycle"];
  await queue.pump();
  await waitForObservation("reload wait", () => readTodoWait(ledger, next.id)?.reason === "engine reloading");
  expect(readTodoWait(ledger, next.id)!.holder).toEqual(held);
  expect(queue.list("project")).toContain(`held by #${todo.id}`);
  const events = ledger.listEvents({ kind: "todo_wait" }).length;
  const before = queue.list("project");
  registry.attachControl("old-big", { active: () => false } as unknown as SessionControl);
  await queue.pump(); await tick();
  expect(queue.list("project")).toContain("between turns");
  expect(queue.list("project")).not.toBe(before);
  expect(ledger.listEvents({ kind: "todo_wait" })).toHaveLength(events);
});
