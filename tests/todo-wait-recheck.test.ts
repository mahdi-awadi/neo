// Bug (2026-11-12): a queued todo that waited on a worker transition (a dirty tree blocks the
// 1M -> 200k handoff) was never started once the tree was clean, and nobody was told why it waited.
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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
import { SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { createQueueMainWorkspace } from "../src/engine/queue-main-workspace";
import { readParallelCfg } from "../src/engine/parallel-cfg";
import type { RunDeps, SessionRun } from "../src/engine/session-runner";

const note = HANDOFF_SECTIONS.map((section) => `## ${section}\nowned progress and next step`).join("\n\n");
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

function setup(withAdmission = false) {
  const root = mkdtempSync(join(tmpdir(), "neo-wait-recheck-"));
  const folder = join(root, "project"); mkdirSync(folder);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q"); writeFileSync(join(folder, "base.txt"), "clean"); git("add", "."); git("commit", "-qm", "fixture");
  const cfg = loadConfig(root);
  const ledger = openLedger(":memory:"); const registry = createRegistry();
  const replies: string[] = [];
  const deps: DispatchDeps = { models: cfg.models, workers: cfg.workers, providers: cfg.providers, workerContext: cfg.workerContext, workerEnv: cfg.workerEnv, workerShell: cfg.workerShell, contextPolicy: cfg.contextPolicy, sizes: cfg.sizes, governor: cfg.governor, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: .2 }), trust: openTrustStore(":memory:"), workRoot: root, reply: (_c: number, text: string) => { replies.push(text); }, askApproval: async () => "deny" };
  // A finished 1M "big" Claude session; the next ordinary todo runs at 200k, so a handoff is needed first.
  const prior = { id: "old-big", source: "neo" as const, folder, task: "earlier big order", chatId: SUB_CHAT, createdAt: 1 };
  const s = registry.add(prior, 1); registry.setStatus(s.id, "idle"); registry.setSdkSessionId(s.id, "big-original", "subscription");
  ledger.recordOrder(prior); ledger.recordSession(prior.id, "big-original", "subscription");
  recordSessionContextLaunch(ledger, { sdkSessionId: "big-original", ...profileDeps(cfg, "dispatch", { orderSize: "big" }) });
  const todo = ledger.addTodo({ project: "project", folder, brief: "next request", workClass: "interactive", createdBy: "operator", size: "standard" }, 2);
  const state = { started: 0, handoffs: 0, now: 10_000 };
  const admission = withAdmission ? createQueueMainWorkspace({ ledger, registry, cfg: readParallelCfg(undefined, () => {}), now: () => state.now, facts: (t: import("../src/engine/ledger").TodoRow) => ({ project: t.project, projectFolder: t.folder, configuredSlots: 1, hostCap: 4, provider: "subscription" as const, gitAvailable: false, sealedProfileAvailable: false, localExecutorAvailable: false, checkImageLocal: false, dockerAvailable: false, frozenChecksAvailable: false }) } as never) : undefined;
  const makeQueue = () => { const q = createTodoQueue({ ledger, registry, now: () => state.now, ...(admission ? { mainWorkspace: admission } : {}), waitAlertMs: () => 10 * 60_000, onFailure: () => "continue", dispatchOpts: {
    root,
    signals: (_folder, id) => ({ occupancy: id === "big-original" ? .25 : 0, contextTokens: id === "big-original" ? 250000 : 0, turns: 1, ageMs: 0, idleMs: 0 }),
    start: (_order, _handlers, _selected: RunDeps = {}) => {
      state.started++;
      return { followUp() {}, queued: () => 0, active: () => true, closed: () => false, close() {}, interrupt: async () => {}, done: new Promise(() => {}) } as SessionRun;
    },
    handoff: async (session, policy, handoffDeps) => {
      state.handoffs++;
      await runHandoff(session, policy, { ...handoffDeps, run: async () => ({ ok: true, sessionId: "big-original", summary: note, costUsd: 0 }) });
    },
  } });
  q.setLauncher(() => ({ deps, replyChat: 1 })); return q; };
  const queue = makeQueue();
  return { root, folder, ledger, registry, deps, queue, makeQueue, todo, state, replies, admission };
}

test("a todo that waited on a dirty tree starts from the pump alone once the tree is clean", async () => {
  const { folder, ledger, queue, todo, state } = setup();
  writeFileSync(join(folder, "owned-wip.txt"), "unfinished edits");
  await queue.pump(); await tick();
  expect(state.started).toBe(0);
  expect(ledger.todoById(todo.id)?.status).toBe("queued");
  rmSync(join(folder, "owned-wip.txt")); // the operator commits or cleans the tree
  await queue.pump(); await tick();
  expect(state.started).toBe(1);
  expect(ledger.todoById(todo.id)?.status).toBe("running");
});

test("the same, with the production main-workspace admission", async () => {
  const { folder, ledger, queue, todo, state } = setup(true);
  writeFileSync(join(folder, "owned-wip.txt"), "unfinished edits");
  await queue.pump(); await tick();
  expect(state.started).toBe(0);
  expect(ledger.todoById(todo.id)?.status).toBe("queued");
  rmSync(join(folder, "owned-wip.txt"));
  await queue.pump(); await tick();
  expect(state.started).toBe(1);
  expect(ledger.todoById(todo.id)?.status).toBe("running");
});


const ADMITTED = true;

test("a todo submitted while the tree is dirty is kept, the reply names the dirty file, and the pump starts it once clean", async () => {
  const { folder, ledger, queue, deps, state, todo } = setup(ADMITTED);
  ledger.updateTodo(todo.id, { status: "cancelled" });
  writeFileSync(join(folder, "owned-wip.txt"), "unfinished edits");
  const out = await queue.submit({ project: "project", brief: "second request", workClass: "interactive", engineSize: "standard" }, deps, 1);
  expect(out).toContain("owned-wip.txt");
  expect(out).toContain("uncommitted");
  expect(out).toContain("starts by itself");
  const row = ledger.listTodos({ folder, statuses: ["queued"] })[0]!;
  expect(state.started).toBe(0);
  rmSync(join(folder, "owned-wip.txt"));
  await queue.pump(); await tick();
  expect(state.started).toBe(1);
  expect(ledger.todoById(row.id)?.status).toBe("running");
  expect(readTodoWait(ledger, row.id)).toBeUndefined();
});

test("a waiting todo shows its reason, with the dirty files, in `todo list` and in the sessions project line", async () => {
  const { folder, ledger, registry, queue, todo, state } = setup(ADMITTED);
  writeFileSync(join(folder, "owned-wip.txt"), "unfinished edits");
  await queue.pump(); await tick();
  const wait = readTodoWait(ledger, todo.id)!;
  expect(wait.reason).toBe("worker_transition");
  expect(wait.text).toContain("owned-wip.txt");
  expect(queue.list("project")).toContain("owned-wip.txt");
  const d = projectDeps({ ledger, registry, cfg: {}, neoFolder: folder });
  const line = projectSummaries(d, state.now, 10).rows.map(summaryLine).join("\n");
  expect(line).toContain("owned-wip.txt");
  expect(sessionsReport(registry, state.now, undefined, { lines: [line], total: 1 })).toContain("owned-wip.txt");
});

test("the dirty files are re-read at each check: the reason follows the tree, and a clean tree clears it", async () => {
  const { folder, ledger, queue, todo } = setup(ADMITTED);
  writeFileSync(join(folder, "a.txt"), "x");
  await queue.pump(); await tick();
  expect(readTodoWait(ledger, todo.id)?.text).toContain("a.txt");
  rmSync(join(folder, "a.txt")); writeFileSync(join(folder, "b.txt"), "y");
  await queue.pump(); await tick();
  const text = readTodoWait(ledger, todo.id)?.text ?? "";
  expect(text).toContain("b.txt");
  expect(text).not.toContain("a.txt");
});

test("a wait longer than the configured time raises ONE attention item; starting resolves it", async () => {
  const { folder, ledger, queue, todo, state } = setup(ADMITTED);
  writeFileSync(join(folder, "owned-wip.txt"), "unfinished edits");
  await queue.pump(); await tick();
  const open = () => ledger.attentionRows("project", "verify").filter((r) => r.kind === "todo_wait" && r.resolvedAt === undefined);
  state.now += 9 * 60_000; await queue.pump(); await tick();
  expect(open()).toHaveLength(0);
  state.now += 2 * 60_000; await queue.pump(); await tick();
  expect(open()).toHaveLength(1);
  expect(open()[0]!.detail ?? open()[0]!.title).toContain("owned-wip.txt");
  await queue.pump(); await queue.pump(); await tick();
  expect(open()).toHaveLength(1);
  rmSync(join(folder, "owned-wip.txt"));
  await queue.pump(); await tick();
  expect(ledger.todoById(todo.id)?.status).toBe("running");
  expect(open()).toHaveLength(0);
});

test("todo retry on a queued waiting todo re-checks it now, never starts it on a dirty tree, and starts it once clean", async () => {
  const { folder, ledger, queue, todo, state } = setup(ADMITTED);
  writeFileSync(join(folder, "owned-wip.txt"), "unfinished edits");
  await queue.pump(); await tick();
  const first = queue.retry(todo.id);
  expect(first).not.toContain("only a failed");
  expect(first).toContain("owned-wip.txt");
  await tick();
  expect(state.started).toBe(0);
  expect(ledger.todoById(todo.id)?.status).toBe("queued");
  rmSync(join(folder, "owned-wip.txt"));
  const second = queue.retry(todo.id);
  expect(second).toContain("re-check");
  await tick(); await tick();
  expect(state.started).toBe(1);
});

test("operator messages held by a transition keep their order across a restart and start without a new send", async () => {
  const { folder, ledger, deps, makeQueue, state } = setup();
  writeFileSync(join(folder, "owned-wip.txt"), "unfinished edits"); // the transition is blocked
  const first = makeQueue();
  await first.submit({ project: "project", brief: "message one", workClass: "interactive", lane: "queue" }, deps, 1);
  await first.submit({ project: "project", brief: "message two", workClass: "interactive", lane: "queue" }, deps, 1);
  await first.pump(); await tick();
  expect(state.started).toBe(0); // nothing was dropped and nothing ran: still saved
  const saved = () => ledger.listTodos({}).filter((t) => t.status === "queued" && t.brief.startsWith("message")).map((t) => t.brief);
  expect(saved()).toEqual(["message one", "message two"]);
  const restarted = makeQueue(); // a daemon restart: the queue is rebuilt from the ledger alone
  rmSync(join(folder, "owned-wip.txt")); // the transition can now finish
  await restarted.pump(); await tick();
  expect(state.started).toBe(1);
  const running = ledger.listTodos({}).filter((t) => t.status === "running").map((t) => t.brief);
  expect(running).toEqual(["next request"]); // the older queued request goes first, then each message in order
  expect(saved()).toEqual(["message one", "message two"]);
});
